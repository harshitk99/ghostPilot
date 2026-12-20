// Session facade: the only engine entry point the UI calls. Wires Rust audio -> STT -> turns ->
// detector -> copilot -> Zustand stores (tech doc §4, §5). Owned by the root coordinator.
//
// Clock rule (DECISIONS, engine-copilot): every engine clock is "session ms" = ms since start(),
// the same base as AudioFrame.tMs and Deepgram timestamps, so Question.askedAtMs, the copilot's
// 30 s staleness check and the turn manager's 60 s QA window all compare like with like.

import type { Question, Speaker, Turn } from '@/shared/types';
import type { SttStream } from './contracts';
import type { Settings } from '@/shared/schemas';
import type { LlmRouterInstance } from './llm/router';
import type { CopilotInstance } from './copilot';
import type { SpeculationHandle } from './copilot/answer';
import type { TurnManager, QuestionDetector, QuestionWindowEvents } from './contracts';
import type { QuestionWindow } from './turns/questionWindow';
import type { ProblemChain, ResolvedQuestion } from './turns/problemChain';
import type { AudioIn } from './audio/audioIn';

export interface SessionApi {
  start(): Promise<void>;
  stop(): Promise<void>;
  /** pause/resume listening (Ctrl+Shift+M) */
  togglePause(): Promise<void>;
  /** typed question from the overlay input */
  askTyped(text: string): void;
  /** answer the last thing A said (Ctrl+Shift+A) */
  answerLast(): void;
  /** read the monitor under the mouse and answer what it shows (Ctrl+Alt+S); works without a session */
  askScreen(): void;
  /** panic: hide overlay, stop audio, cancel everything (Ctrl+Alt+Q) */
  panic(): Promise<void>;
  setFeature(name: 'answerSuggestions' | 'feedback', on: boolean): void;
}

const uid = (): string => crypto.randomUUID();
/** Metadata only: `next dev` writes the console to disk, so call text goes to the in-memory Activity panel instead. */
const log = (msg: string, data?: Record<string, unknown>) => console.debug(`[session] ${msg}`, data ?? '');

/* ------------------------------------------------------------------ */
/* Per-session engine                                                  */
/* ------------------------------------------------------------------ */

interface Core {
  sessionId: string;
  /** a real call (audio + turns), as opposed to a text core for typed questions */
  live: boolean;
  /** clock base; reset right before audio starts so session ms ≈ audio ms */
  t0: number;
  /** total ms spent paused (frames are dropped while paused, so the audio clock stops) */
  pausedTotal: number;
  pausedAt: number | null;
  stopping: boolean;
  now: () => number;
  settings: Settings;
  router: LlmRouterInstance;
  detector: QuestionDetector;
  turns: TurnManager;
  copilot: CopilotInstance;
  streams: Partial<Record<Speaker, SttStream>>;
  audioIn: AudioIn | null;
  paused: boolean;
  spec: SpeculationHandle | null;
  window: QuestionWindow;
  chain: ProblemChain;
  /** model calls started for the open question window */
  drafts: number;
  unsubs: (() => void)[];
}

let core: Core | null = null;
let starting: Promise<void> | null = null;
/** bumped by stop()/panic(): a start() in flight sees a different generation and tears itself down */
let generation = 0;
let textCoreP: Promise<Core> | null = null;
/** the screen question being read or answered (X8) */
let screenAsk: { id: string; text: string | null; cancelled: boolean } | null = null;

/** stop() and panic(): a screen that is still being read must not bring a card back */
function cancelScreenAsk() {
  if (screenAsk) screenAsk.cancelled = true;
  screenAsk = null;
}

async function stores() {
  const [{ useSession }, { useCards }, { useSettings }, { useActivity }] = await Promise.all([
    import('@/stores/session'),
    import('@/stores/cards'),
    import('@/stores/settings'),
    import('@/stores/activity'),
  ]);
  return { useSession, useCards, useSettings, useActivity };
}

async function buildCore(live: boolean): Promise<Core> {
  const [
    { fetch: tauriFetch },
    { native },
    { createLlmRouter },
    { createCopilot },
    { createTurnManager },
    { createQuestionDetector },
    { createQuestionWindow },
    { createProblemChain },
    s,
  ] = await Promise.all([
    import('@tauri-apps/plugin-http'),
    import('@/lib/native'),
    import('./llm/router'),
    import('./copilot'),
    import('./turns/turnManager'),
    import('./turns/questionDetector'),
    import('./turns/questionWindow'),
    import('./turns/problemChain'),
    stores(),
  ]);
  const settings = s.useSettings.getState().settings;
  const sessionId = uid();
  // Session clock = wall ms since t0 minus paused time. This tracks the audio clock (ms of audio sent to STT),
  // which is what segment/turn timestamps use, so askedAtMs, the 30 s staleness and 60 s QA windows agree.
  const clock = { t0: performance.now(), pausedTotal: 0, pausedAt: null as number | null };
  const now = () => {
    const t = performance.now();
    return t - clock.t0 - clock.pausedTotal - (clock.pausedAt !== null ? t - clock.pausedAt : 0);
  };
  const fetch = tauriFetch as typeof globalThis.fetch;
  const activity = s.useActivity.getState();
  /** console (metadata) + Activity panel, for the steps that explain why there is or isn't an answer */
  const trace = (msg: string, data?: Record<string, unknown>) => {
    log(msg, data);
    const d = data ?? {};
    if (msg === 'llm.first_token') activity.add('model', `${d.model}: first word after ${d.firstTokenMs} ms`);
    else if (msg === 'llm.attempt_failed')
      activity.add(
        'error',
        `${d.model} failed${d.failover ? ', trying the fallback' : ''}`,
        String(d.reason),
      );
    else if (msg === 'llm.no_key') activity.add('error', `No API key for ${d.provider}`);
    else if (msg === 'answer.skipped') activity.add('ignored', 'The model found no question in that');
    else if (msg === 'answer.dropped_stale') activity.add('ignored', 'Dropped a question older than 30 s');
  };

  const router = createLlmRouter({
    live: settings.llm.live,
    fallback: settings.llm.fallback,
    firstTokenTimeoutMs: settings.llm.firstTokenTimeoutMs,
    getKey: (p) => native.secretGet(p),
    fetch,
    log: trace,
  });
  const detector = createQuestionDetector();
  const turns = createTurnManager({ sessionId, now });
  const copilot = createCopilot({
    router,
    turns,
    now,
    features: () => s.useSettings.getState().settings.features,
  });

  const c: Core = {
    sessionId,
    live,
    get t0() {
      return clock.t0;
    },
    set t0(v: number) {
      clock.t0 = v;
    },
    get pausedTotal() {
      return clock.pausedTotal;
    },
    set pausedTotal(v: number) {
      clock.pausedTotal = v;
    },
    get pausedAt() {
      return clock.pausedAt;
    },
    set pausedAt(v: number | null) {
      clock.pausedAt = v;
    },
    stopping: false,
    now,
    settings,
    router,
    detector,
    turns,
    copilot,
    streams: {},
    audioIn: null,
    paused: false,
    spec: null,
    window: createQuestionWindow({ windowMs: settings.stt.questionWindowMs }),
    chain: createProblemChain((t) => detector.classify(t)),
    drafts: 0,
    unsubs: [],
  };

  /* copilot -> cards */
  const cards = s.useCards.getState();
  c.unsubs.push(
    copilot.on('answerStart', ({ question, speculative }) => cards.startSuggestion(question, speculative)),
    copilot.on('questionUpdated', ({ questionId, text }) => cards.setQuestion(questionId, text)),
    copilot.on('prompt', ({ system, prompt }) =>
      activity.add('prompt', `Sent to ${settings.llm.live.model}`, `SYSTEM\n${system}\n\nPROMPT\n${prompt}`),
    ),
    copilot.on('answerToken', ({ questionId, text }) => cards.appendSuggestion(questionId, text)),
    copilot.on('answerDone', ({ questionId, text, timings }) => {
      cards.finishSuggestion(questionId, timings);
      activity.add('answer', `Answer from ${timings.provider ?? 'model'}`, text);
    }),
    copilot.on('answerError', ({ questionId, message }) => {
      cards.failSuggestion(questionId, message);
      activity.add('error', 'No answer', message);
    }),
    copilot.on('answerCancelled', ({ questionId }) => cards.cancelSuggestion(questionId)),
    copilot.on('feedback', ({ pair, feedback }) => {
      cards.addFeedback({
        questionId: pair.question.id,
        question: pair.question.text,
        reply: pair.reply.text,
        feedback,
        createdAtMs: Date.now(),
      });
    }),
    copilot.on('log', ({ msg, data }) => trace(msg, data)),
  );

  /* key changes from the settings window invalidate the router's key cache */
  const { listen } = await import('@tauri-apps/api/event');
  const unlistenKeys = await listen('secrets:changed', () => router.clearKeyCache());
  c.unsubs.push(unlistenKeys);

  void router.warmUp().catch(() => undefined);
  return c;
}

/** Wire STT + turns + detection for a live session. */
function wireTurns(c: Core, s: Awaited<ReturnType<typeof stores>>) {
  const sess = s.useSession.getState();
  const features = () => s.useSettings.getState().settings.features;

  c.unsubs.push(
    c.turns.on('partial', ({ speaker, text }) => sess.setPartial(speaker, text)),

    // A's speech goes into question windows; B starting to reply ends the open one (X6)
    c.turns.on('heard', (seg) => {
      if (c.paused || c.stopping) return;
      if (seg.speaker === 'A') c.window.ingest(seg);
      else if (seg.isFinal && seg.text.trim().split(/\s+/).length >= 3) c.window.replyStarted(seg.startMs);
    }),
    c.window.on('draft', (w) => onDraft(c, w, features)),
    c.window.on('close', (w) => {
      onWindowClose(c, s, w, features);
      // keep the transcript moving even if the provider never reports the end of the utterance
      c.turns.utteranceEnd('A', w.endMs);
    }),

    c.turns.on('turnClosed', (turn) => {
      sess.addTurn(turn);
      sess.setPartial(turn.speaker, '');
      s.useActivity.getState().add('heard', `${turn.speaker}: ${turn.text}`);
    }),

    c.turns.on('qaPair', (pair) => {
      if (features().feedback) void c.copilot.feedback(pair);
    }),
  );
}

/** model calls per window; after that the final text is asked once, when the window closes */
const MAX_DRAFTS = 2;

/** The window is still open: let the model start on what was said so far. */
function onDraft(c: Core, w: QuestionWindowEvents['draft'], features: () => Settings['features']) {
  const f = features();
  if (c.stopping || !f.answerSuggestions || !f.speculativeStart) return;
  // one more when A goes silent: that text is most likely complete
  if (c.drafts >= MAX_DRAFTS + (w.pause ? 1 : 0)) return;
  const r = c.chain.resolve(w);
  if (r.verdict === false) return;
  // more details for a question that already has an answer: wait until A pauses
  if (r.replaces && !w.pause) return;
  const h = c.copilot.speculate(c.sessionId, r.text, askOptions(r));
  if (!h) return;
  if (h.question.id !== c.spec?.question.id) c.drafts++;
  c.spec = h;
}

const askOptions = (r: ResolvedQuestion): Pick<Question, 'maybe' | 'long' | 'replaces'> => ({
  ...(r.verdict === 'unsure' ? { maybe: true } : {}),
  ...(r.long ? { long: true } : {}),
  ...(r.replaces ? { replaces: r.replaces } : {}),
});

/** The window is over: keep the draft if it answers the final text, otherwise ask now. */
function onWindowClose(
  c: Core,
  s: Awaited<ReturnType<typeof stores>>,
  w: QuestionWindowEvents['close'],
  features: () => Settings['features'],
) {
  const { spec, drafts } = c;
  c.spec = null;
  c.drafts = 0;
  if (c.stopping) return;
  const activity = s.useActivity.getState();
  const r = c.chain.resolve(w);
  const { text, verdict } = r;
  log('question window', {
    verdict,
    words: w.text.split(/\s+/).length,
    drafts,
    continues: w.continues,
    cut: w.cut,
    long: r.long,
    extended: r.replaces !== undefined,
  });
  if (verdict === false) {
    spec?.cancel();
    c.chain.commit(w, r);
    activity.add('ignored', `Not a question: ${text}`);
    return;
  }
  if (w.unfinished && !w.cut && features().answerSuggestions) {
    // the rest of this sentence is on its way: ask once, with all of it (the draft's card stays up until then)
    c.spec = spec;
    c.chain.commit(w, r);
    return;
  }
  const label = r.replaces ? 'Question with more details' : verdict === true ? 'Question' : 'Maybe a question';
  activity.add('question', `${label}: ${text}`);
  if (!features().answerSuggestions) {
    // still register questions so feedback can pair B's reply
    c.chain.commit(w, r);
    if (verdict === true) c.turns.registerQuestion(mkQuestion(c, text, 'detected', undefined, w.endMs));
    return;
  }
  if (verdict === 'unsure' && spec?.skipped(text)) {
    c.chain.commit(w, r);
    return;
  }
  if (r.replaces) c.copilot.dismiss(r.replaces);
  if (spec?.confirm(text)) {
    c.chain.commit(w, r, spec.question.id);
    // Register only after a successful confirm (a failed one must not leave a phantom question to pair with).
    // If the answer already finished, confirm() called setSuggestedAnswer before registration, so pass the text
    // from the card; if it is still streaming, the copilot sets it on the registered question when done.
    const card = s.useCards.getState().suggestions[spec.question.id];
    // A 'maybe' without a card can still turn out to be no question: leave it out of the feedback pairs.
    if (verdict === true || card) {
      const askedAtMs = Math.min(spec.question.askedAtMs, w.endMs);
      c.turns.registerQuestion({ ...spec.question, text, askedAtMs }, card?.status === 'done' ? card.text : undefined);
    }
    return;
  }
  const q: Question = { ...mkQuestion(c, text, 'detected', undefined, w.endMs), ...askOptions(r) };
  c.chain.commit(w, r, q.id);
  if (!q.maybe) c.turns.registerQuestion(q);
  c.copilot.answer(q);
}

function mkQuestion(
  c: Core,
  text: string,
  source: Question['source'],
  turnId?: string,
  atMs?: number,
): Question {
  return { id: uid(), sessionId: c.sessionId, text, turnId, source, askedAtMs: atMs ?? c.now() };
}

async function startAudio(c: Core, s: Awaited<ReturnType<typeof stores>>) {
  const [{ native }, { createSttStream }, { createAudioIn }, { fetch: tauriFetch }] = await Promise.all([
    import('@/lib/native'),
    import('./stt'),
    import('./audio/audioIn'),
    import('@tauri-apps/plugin-http'),
  ]);
  const sess = s.useSession.getState();
  const { stt, audio } = c.settings;
  const speakers: Speaker[] = audio.mode === 'dual' ? ['A', 'B'] : audio.mode === 'mic' ? ['B'] : ['A'];

  for (const speaker of speakers) {
    const stream = createSttStream(
      {
        speaker,
        language: stt.language,
        model: stt.model,
        endpointingMs: stt.endpointingMs,
        utteranceEndMs: stt.utteranceEndMs,
        getKey: () => native.secretGet('deepgram'),
      },
      {
        fetch: tauriFetch as typeof globalThis.fetch,
        getGroqKey: () => native.secretGet('groq'),
        sessionNowMs: c.now,
      },
    );
    c.unsubs.push(
      stream.on('segment', (seg) => c.turns.ingest(seg)),
      stream.on('utteranceEnd', ({ speaker: sp, lastWordEndMs }) => {
        c.turns.utteranceEnd(sp, lastWordEndMs);
        if (sp === 'A' && !c.paused) c.window.silence();
      }),
      stream.on('status', ({ speaker: sp, state }) =>
        sess.setSttState(sp, state === 'fallback' ? 'open' : state),
      ),
      stream.on('error', ({ speaker: sp, message }) => {
        log('stt error', { sp, message });
        s.useActivity.getState().add('error', `Speech-to-text (${sp})`, message);
        sess.setSttState(sp, 'error');
      }),
    );
    c.streams[speaker] = stream;
  }
  await Promise.all(Object.values(c.streams).map((st) => st!.connect()));

  const audioIn = createAudioIn({ streams: { A: c.streams.A, B: c.streams.B } });
  c.audioIn = audioIn;
  c.unsubs.push(audioIn.on('level', ({ speaker, rms }) => sess.setLevel(speaker, rms)));

  const unErr = await native.on('audio:error', ({ message }) => {
    log('audio error', { message });
    s.useActivity.getState().add('error', 'Audio', message);
  });
  const unStop = await native.on('audio:stopped', ({ reason }) => {
    if (reason === 'error' || reason === 'device-lost') sess.setStatus('error', `Audio stopped: ${reason}`);
  });
  const unDev = await native.on('audio:device-changed', ({ kind }) => log('audio device changed', { kind }));
  c.unsubs.push(unErr, unStop, unDev);

  c.t0 = performance.now(); // session ms ≈ audio ms from here on
  await native.audioStart({ mode: audio.mode, micDeviceId: audio.micDeviceId }, (frame) => {
    if (!c.paused) audioIn.onFrame(frame);
  });
}

async function teardown(c: Core) {
  c.stopping = true;
  c.window.reset();
  c.chain.reset();
  const { native } = await import('@/lib/native');
  await native.audioStop().catch(() => undefined);
  c.audioIn?.flush();
  c.audioIn?.dispose();
  c.spec?.cancel();
  // close STT first so words still in flight arrive, then close open turns so the last utterance reaches
  // the transcript ticker (no answers are started: stopping=true)
  await Promise.all(Object.values(c.streams).map((st) => st!.close().catch(() => undefined)));
  c.turns.utteranceEnd('A', Number.MAX_SAFE_INTEGER);
  c.turns.utteranceEnd('B', Number.MAX_SAFE_INTEGER);
  c.copilot.cancelAll();

  for (const u of c.unsubs) {
    try {
      u();
    } catch {
      /* ignore */
    }
  }
  c.unsubs = [];
  c.router.clearKeyCache();
}

/* ------------------------------------------------------------------ */
/* Public facade                                                        */
/* ------------------------------------------------------------------ */

const SCREEN_TIMEOUT_MS = 10_000;

async function readAndAskScreen(): Promise<void> {
  // pressed again while the screen is being read: that answer is already coming
  if (screenAsk?.text === null) return;
  const before = screenAsk;
  const ask: NonNullable<typeof screenAsk> = { id: uid(), text: null, cancelled: false };
  screenAsk = ask;
  // capture now, before the user moves on; everything else can wait
  const capture = Promise.race([
    import('@/lib/native').then(({ native }) => native.screenReadText()),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('reading the screen took too long. Try again.')), SCREEN_TIMEOUT_MS),
    ),
  ]);
  capture.catch(() => undefined);
  const [s, { EXAM_REFUSAL, hasScreenContent, looksLikeExam, SCREEN_QUESTION }] = await Promise.all([
    stores(),
    import('./copilot/screen'),
  ]);
  const cards = s.useCards.getState();
  if (ask.cancelled) return;
  cards.startSuggestion({ id: ask.id, text: SCREEN_QUESTION });
  const fail = (message: string) => {
    if (screenAsk === ask) screenAsk = null;
    if (ask.cancelled) return cards.cancelSuggestion(ask.id);
    // start() may have cleared the cards in the meantime
    if (!s.useCards.getState().suggestions[ask.id]) cards.startSuggestion({ id: ask.id, text: SCREEN_QUESTION });
    cards.failSuggestion(ask.id, message);
    s.useActivity.getState().add('error', 'Screen question', message);
  };
  try {
    const { text, lineCount } = await capture;
    if (ask.cancelled) return cards.cancelSuggestion(ask.id);
    log('screen read', { lines: lineCount, chars: text.length });
    if (!hasScreenContent(text)) return fail('no readable text on this screen. Charts and pictures can’t be read.');
    if (looksLikeExam(text)) return fail(EXAM_REFUSAL);
    const status = before ? s.useCards.getState().suggestions[before.id]?.status : undefined;
    const running = status === 'pending' || status === 'streaming';
    if (before && running && before.text === text) {
      // same screen, answer still on its way
      cards.cancelSuggestion(ask.id);
      screenAsk = before;
      return;
    }
    ask.text = text;
    s.useActivity.getState().add('question', 'Question from your screen', text);
    if (starting) await starting;
    const c = await ensureTextCore();
    if (ask.cancelled) return cards.cancelSuggestion(ask.id);
    // a newer screen makes the unfinished answer about the old one useless
    if (before && running) c.copilot.dismiss(before.id);
    c.copilot.answer({ ...mkQuestion(c, SCREEN_QUESTION, 'screen'), id: ask.id, screen: text });
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

/** Core for typed questions outside a live session (no audio). One at a time. */
function ensureTextCore(): Promise<Core> {
  if (core) return Promise.resolve(core);
  textCoreP ??= buildCore(false).then(
    async (c) => {
      textCoreP = null;
      if (core) {
        // a live session won the race: drop this text core and use the live one
        await teardown(c);
        return core;
      }
      core = c;
      return c;
    },
    (err) => {
      textCoreP = null;
      throw err;
    },
  );
  return textCoreP;
}

/** Cancel an in-flight start() and wait for it to unwind. */
async function cancelStarting(): Promise<void> {
  generation++;
  if (starting) await starting.catch(() => undefined);
}

export const session: SessionApi = {
  async start() {
    if (starting) return starting;
    const myGen = ++generation;
    starting = (async () => {
      const s = await stores();
      const sess = s.useSession.getState();
      if (core?.audioIn && (sess.status === 'listening' || sess.status === 'paused')) return;
      sess.setStatus('starting');
      let c: Core | null = null;
      const cancelled = () => myGen !== generation;
      try {
        // a text core (typed questions) may be building or live: replace it with the live session core
        if (textCoreP) await textCoreP.catch(() => undefined);
        if (core) {
          const old = core;
          core = null;
          await teardown(old);
        }
        if (cancelled()) return;
        const { native } = await import('@/lib/native');
        native.stealthStatus().then(sess.setStealth, () => sess.setStealth(null));
        s.useCards.getState().clear();
        s.useActivity.getState().clear();
        c = await buildCore(true);
        if (cancelled()) throw new CancelledStart();
        core = c;
        wireTurns(c, s);
        await startAudio(c, s);
        if (cancelled()) throw new CancelledStart();
        sess.setStatus('listening');
        log('session started');
      } catch (err) {
        if (c) {
          if (core === c) core = null;
          await teardown(c).catch(() => undefined);
        }
        if (err instanceof CancelledStart || cancelled()) {
          sess.setStatus('idle');
          return;
        }
        log('start failed', { err: String(err) });
        sess.setStatus('error', err instanceof Error ? err.message : String(err));
      }
    })().finally(() => (starting = null));
    return starting;
  },

  async stop() {
    cancelScreenAsk();
    await cancelStarting();
    const s = await stores();
    const sess = s.useSession.getState();
    const c = core;
    core = null;
    if (!c) {
      sess.setStatus('idle');
      return;
    }
    sess.setStatus('stopping');
    log('session stopped');
    await teardown(c);
    sess.setPartial('A', '');
    sess.setPartial('B', '');
    sess.setStatus('idle');
  },

  async togglePause() {
    const s = await stores();
    const sess = s.useSession.getState();
    const c = core;
    if (!c || !c.audioIn) return;
    c.paused = !c.paused;
    if (c.paused) {
      c.pausedAt = performance.now();
      c.audioIn.flush();
      c.spec?.cancel();
      c.spec = null;
      c.window.reset();
      c.chain.reset();
      c.drafts = 0;
    } else if (c.pausedAt !== null) {
      c.pausedTotal += performance.now() - c.pausedAt;
      c.pausedAt = null;
    }
    sess.setStatus(c.paused ? 'paused' : 'listening');
  },

  askTyped(text) {
    const t = text.trim();
    if (!t) return;
    const run = (c: Core) => {
      const q = mkQuestion(c, t, 'typed');
      if (c.live) c.turns.registerQuestion(q);
      c.copilot.answer(q);
    };
    // during start(), wait for the live core instead of racing it with a text core
    const ready = starting ? starting.then(() => core ?? ensureTextCore()) : ensureTextCore();
    void ready.then(run, (err) => log('askTyped failed', { err: String(err) }));
  },

  answerLast() {
    const c = core;
    if (!c) return;
    // what A is saying right now wins over the last closed turn
    const current = c.window.take();
    c.chain.reset();
    c.spec?.cancel();
    c.spec = null;
    c.drafts = 0;
    const last = c.turns.lastTurn('A');
    const text = current || last?.text;
    if (!text) return;
    const q = mkQuestion(c, text, 'answer-last', current ? undefined : last?.id);
    c.turns.registerQuestion(q);
    c.copilot.answer(q);
  },

  askScreen() {
    void readAndAskScreen();
  },

  async panic() {
    cancelScreenAsk();
    // hide first: the user wants the overlay gone *now*
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().hide();
    } catch {
      /* not in Tauri */
    }
    // stop audio immediately, even if start() is mid-flight (privacy)
    try {
      const { native } = await import('@/lib/native');
      await native.audioStop();
    } catch {
      /* ignore */
    }
    await cancelStarting();
    const s = await stores();
    const c = core;
    core = null;
    if (c) await teardown(c);
    s.useCards.getState().clear();
    s.useActivity.getState().clear();
    s.useSession.getState().setStatus('idle');
  },

  setFeature(name, on) {
    void stores().then((s) => {
      s.useSettings.getState().update({ features: { [name]: on } });
      if (name === 'answerSuggestions' && !on) {
        core?.spec?.cancel();
        if (core) core.spec = null;
      }
    });
  },
};

class CancelledStart extends Error {
  constructor() {
    super('start cancelled');
  }
}
