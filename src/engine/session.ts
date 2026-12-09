// Session facade: the only engine entry point the UI calls. Wires Rust audio -> STT -> turns ->
// detector -> copilot -> Zustand stores (tech doc §4, §5). Owned by the root coordinator.
//
// Clock rule (DECISIONS, engine-copilot): every engine clock is "session ms" = ms since start(),
// the same base as AudioFrame.tMs and Deepgram timestamps, so Question.askedAtMs, the copilot's
// 30 s staleness check and the turn manager's 60 s QA window all compare like with like.

import type { Feedback, QaPair, Question, Speaker, Turn } from '@/shared/types';
import type { Repo, SttStream } from './contracts';
import type { Settings } from '@/shared/schemas';
import type { LlmRouterInstance } from './llm/router';
import type { CopilotInstance } from './copilot';
import type { SpeculationHandle } from './copilot/answer';
import type { TurnManager, QuestionDetector } from './contracts';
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
  /** panic: hide overlay, stop audio, cancel everything (Ctrl+Alt+Q) */
  panic(): Promise<void>;
  setFeature(name: 'answerSuggestions' | 'feedback', on: boolean): void;
}

const uid = (): string => crypto.randomUUID();
const log = (msg: string, data?: Record<string, unknown>) => console.debug(`[session] ${msg}`, data ?? '');

/* ------------------------------------------------------------------ */
/* Long-lived services (DB, knowledge) shared by every session         */
/* ------------------------------------------------------------------ */

interface Services {
  repo: Repo;
  knowledge: import('./knowledge').KnowledgeServiceWithStatus;
}
let servicesP: Promise<Services> | null = null;

/** Lazily opens the DB and the knowledge service (Tauri only). */
export function getServices(): Promise<Services> {
  servicesP ??= (async () => {
    const [{ openTauriDb }, { readFileBytes }, { createRepo }, { createKnowledgeService, parseAndChunk }, { createWorkerParser }] =
      await Promise.all([
        import('@/lib/tauri-sql'),
        import('@/lib/tauri-files'),
        import('./db/queries'),
        import('./knowledge'),
        import('./knowledge/worker-client'),
      ]);
    const db = await openTauriDb();
    let parseInWorker: typeof parseAndChunk | undefined;
    try {
      const worker = new Worker(new URL('./knowledge/ingest.worker.ts', import.meta.url), { type: 'module' });
      const viaWorker = createWorkerParser(worker);
      let broken = false;
      // If the worker script fails to load (or dies), fall back to in-process parsing instead of hanging.
      parseInWorker = async (name, kind, bytes) => {
        if (broken) return parseAndChunk(name, kind, bytes);
        try {
          return await viaWorker(name, kind, bytes);
        } catch (err) {
          if (!String(err).includes('ingest worker failed')) throw err;
          broken = true;
          log('ingest worker failed, parsing in-process', { err: String(err) });
          return parseAndChunk(name, kind, bytes);
        }
      };
    } catch (err) {
      log('ingest worker unavailable, parsing in-process', { err: String(err) });
    }
    return {
      repo: createRepo(db),
      knowledge: createKnowledgeService({ db, readFile: readFileBytes, parseInWorker }),
    };
  })();
  servicesP.catch(() => (servicesP = null));
  return servicesP;
}

/* ------------------------------------------------------------------ */
/* Per-session engine                                                  */
/* ------------------------------------------------------------------ */

interface Core {
  sessionId: string;
  persisted: boolean;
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
  repo: Repo | null;
  streams: Partial<Record<Speaker, SttStream>>;
  audioIn: AudioIn | null;
  paused: boolean;
  spec: SpeculationHandle | null;
  pairs: { pair: QaPair; feedback: Feedback | null }[];
  questions: Map<string, Question>;
  unsubs: (() => void)[];
}

let core: Core | null = null;
let starting: Promise<void> | null = null;
/** bumped by stop()/panic(): a start() in flight sees a different generation and tears itself down */
let generation = 0;
let textCoreP: Promise<Core> | null = null;

async function stores() {
  const [{ useSession }, { useCards }, { useSettings }] = await Promise.all([
    import('@/stores/session'),
    import('@/stores/cards'),
    import('@/stores/settings'),
  ]);
  return { useSession, useCards, useSettings };
}

async function buildCore(persist: boolean): Promise<Core> {
  const [{ fetch: tauriFetch }, { native }, { createLlmRouter }, { createCopilot }, { createTurnManager }, { createQuestionDetector }, s] =
    await Promise.all([
      import('@tauri-apps/plugin-http'),
      import('@/lib/native'),
      import('./llm/router'),
      import('./copilot'),
      import('./turns/turnManager'),
      import('./turns/questionDetector'),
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

  const services = await getServices().catch((err) => {
    log('services unavailable', { err: String(err) });
    return null;
  });
  const repo = persist && services && settings.privacy.saveTranscripts ? services.repo : null;
  const knowledge = services?.knowledge ?? { search: async () => [] };

  const router = createLlmRouter({
    live: settings.llm.live,
    fallback: settings.llm.fallback,
    summary: settings.llm.summary,
    firstTokenTimeoutMs: settings.llm.firstTokenTimeoutMs,
    getKey: (p) => native.secretGet(p),
    fetch,
    log,
  });
  const detector = createQuestionDetector({ yesNo: (p, t, sig) => router.yesNo(p, t, sig) });
  const turns = createTurnManager({ sessionId, now });
  const copilot = createCopilot({
    router,
    knowledge,
    turns,
    repo: repo ?? undefined,
    now,
    features: () => s.useSettings.getState().settings.features,
  });

  const c: Core = {
    sessionId,
    persisted: !!repo,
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
    repo,
    streams: {},
    audioIn: null,
    paused: false,
    spec: null,
    pairs: [],
    questions: new Map(),
    unsubs: [],
  };

  /* copilot -> cards */
  const cards = s.useCards.getState();
  c.unsubs.push(
    copilot.on('answerStart', ({ question, speculative }) => cards.startSuggestion(question, speculative)),
    copilot.on('answerToken', ({ questionId, text }) => cards.appendSuggestion(questionId, text)),
    copilot.on('answerDone', ({ questionId, sources, timings }) => cards.finishSuggestion(questionId, sources, timings)),
    copilot.on('answerError', ({ questionId, message }) => cards.failSuggestion(questionId, message)),
    copilot.on('answerCancelled', ({ questionId }) => cards.cancelSuggestion(questionId)),
    copilot.on('feedback', ({ pair, feedback }) => {
      const rec = c.pairs.find((p) => p.pair.question.id === pair.question.id);
      if (rec) rec.feedback = feedback;
      cards.addFeedback({
        questionId: pair.question.id,
        question: pair.question.text,
        reply: pair.reply.text,
        feedback,
        createdAtMs: Date.now(),
      });
    }),
    copilot.on('log', ({ msg, data }) => log(msg, data)),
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

    // speech_final pause on A: start the answer early (DECISIONS X1)
    c.turns.on('endpoint', ({ speaker, text }) => {
      if (speaker !== 'A' || c.paused) return;
      const f = features();
      if (!f.answerSuggestions || !f.speculativeStart) return;
      if (!c.detector.looksLikeQuestion(text) && c.detector.classify(text) !== true) return;
      const h = c.copilot.speculate(c.sessionId, text);
      if (h) c.spec = h;
    }),

    c.turns.on('turnClosed', (turn) => {
      sess.addTurn(turn);
      sess.setPartial(turn.speaker, '');
      if (c.repo) void c.repo.saveTurn(turn).catch((e) => log('saveTurn failed', { e: String(e) }));
      if (turn.speaker === 'A') void onATurn(c, turn, features);
    }),

    c.turns.on('qaPair', (pair) => {
      c.pairs.push({ pair, feedback: null });
      if (features().feedback) void c.copilot.feedback(pair);
    }),
  );
}

async function onATurn(c: Core, turn: Turn, features: () => Settings['features']) {
  if (c.stopping) return;
  const spec = c.spec;
  c.spec = null;
  if (spec && spec.confirm(turn.text)) {
    // Register only after a successful confirm (a failed one must not leave a phantom question to pair with).
    // If the answer already finished, confirm() called setSuggestedAnswer before registration, so pass the text
    // from the card; if it is still streaming, the copilot sets it on the registered question when done.
    const q: Question = { ...spec.question, text: turn.text, turnId: turn.id };
    const card = (await import('@/stores/cards')).useCards.getState().suggestions[q.id];
    c.questions.set(q.id, q);
    c.turns.registerQuestion(q, card?.status === 'done' ? card.text : undefined);
    if (c.repo) void c.repo.saveQuestion(q).catch((e) => log('saveQuestion failed', { e: String(e) }));
    return;
  }
  if (!features().answerSuggestions) {
    // still register questions so feedback can pair B's reply
    const verdict = c.detector.classify(turn.text);
    if (verdict === true) registerQuestion(c, mkQuestion(c, turn.text, 'detected', turn.id, turn.endMs));
    return;
  }
  const decision = await c.detector.detect(turn.text);
  if (!decision.isQuestion || c.stopping) return;
  const q = mkQuestion(c, turn.text, 'detected', turn.id, turn.endMs);
  registerQuestion(c, q);
  c.copilot.answer(q);
}

function mkQuestion(c: Core, text: string, source: Question['source'], turnId?: string, atMs?: number): Question {
  return { id: uid(), sessionId: c.sessionId, text, turnId, source, askedAtMs: atMs ?? c.now() };
}

function registerQuestion(c: Core, q: Question) {
  c.questions.set(q.id, q);
  c.turns.registerQuestion(q);
  if (c.repo) void c.repo.saveQuestion(q).catch((e) => log('saveQuestion failed', { e: String(e) }));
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
      { fetch: tauriFetch as typeof globalThis.fetch, getGroqKey: () => native.secretGet('groq'), sessionNowMs: c.now },
    );
    c.unsubs.push(
      stream.on('segment', (seg) => c.turns.ingest(seg)),
      stream.on('utteranceEnd', ({ speaker: sp, lastWordEndMs }) => c.turns.utteranceEnd(sp, lastWordEndMs)),
      stream.on('status', ({ speaker: sp, state }) => sess.setSttState(sp, state === 'fallback' ? 'open' : state)),
      stream.on('error', ({ speaker: sp, message }) => {
        log('stt error', { sp, message });
        sess.setSttState(sp, 'error');
      }),
    );
    c.streams[speaker] = stream;
  }
  await Promise.all(Object.values(c.streams).map((st) => st!.connect()));

  const audioIn = createAudioIn({ streams: { A: c.streams.A, B: c.streams.B } });
  c.audioIn = audioIn;
  c.unsubs.push(audioIn.on('level', ({ speaker, rms }) => sess.setLevel(speaker, rms)));

  const unErr = await native.on('audio:error', ({ message }) => log('audio error', { message }));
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

async function teardown(c: Core, summarize: boolean) {
  c.stopping = true;
  const { native } = await import('@/lib/native');
  await native.audioStop().catch(() => undefined);
  c.audioIn?.flush();
  c.audioIn?.dispose();
  c.spec?.cancel();
  // close STT first so words still in flight arrive, then close open turns so the last utterance reaches
  // the DB and the summary (no answers are started: stopping=true)
  await Promise.all(Object.values(c.streams).map((st) => st!.close().catch(() => undefined)));
  c.turns.utteranceEnd('A', Number.MAX_SAFE_INTEGER);
  c.turns.utteranceEnd('B', Number.MAX_SAFE_INTEGER);
  c.copilot.cancelAll();

  let summary = null;
  if (summarize && c.persisted) {
    const all = c.turns.recent(Number.MAX_SAFE_INTEGER);
    if (all.length > 0) {
      summary = await c.copilot.summary(all, c.pairs).catch((e) => {
        log('summary failed', { e: String(e) });
        return null;
      });
    }
  }
  if (c.repo) await c.repo.endSession(c.sessionId, Date.now(), summary).catch(() => undefined);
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

/** Core for typed questions outside a live session (no audio, nothing persisted). One at a time. */
function ensureTextCore(): Promise<Core> {
  if (core) return Promise.resolve(core);
  textCoreP ??= buildCore(false).then(
    async (c) => {
      textCoreP = null;
      if (core) {
        // a live session won the race: drop this text core and use the live one
        await teardown(c, false);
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
          await teardown(old, false);
        }
        if (cancelled()) return;
        const { native } = await import('@/lib/native');
        native.stealthStatus().then(sess.setStealth, () => sess.setStealth(null));
        s.useCards.getState().clear();
        c = await buildCore(true);
        if (cancelled()) throw new CancelledStart();
        core = c;
        if (c.repo) await c.repo.createSession(c.sessionId, Date.now());
        if (cancelled()) throw new CancelledStart();
        wireTurns(c, s);
        await startAudio(c, s);
        if (cancelled()) throw new CancelledStart();
        sess.setStatus('listening');
      } catch (err) {
        if (c) {
          if (core === c) core = null;
          await teardown(c, false).catch(() => undefined);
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
    await teardown(c, true);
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
      if (c.persisted) registerQuestion(c, q);
      c.copilot.answer(q);
    };
    // during start(), wait for the live core instead of racing it with a text core
    const ready = starting ? starting.then(() => core ?? ensureTextCore()) : ensureTextCore();
    void ready.then(run, (err) => log('askTyped failed', { err: String(err) }));
  },

  answerLast() {
    const c = core;
    if (!c) return;
    const last = c.turns.lastTurn('A');
    if (!last) return;
    const q = mkQuestion(c, last.text, 'answer-last', last.id);
    registerQuestion(c, q);
    c.copilot.answer(q);
  },

  async panic() {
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
    if (c) await teardown(c, false);
    s.useCards.getState().clear();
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
