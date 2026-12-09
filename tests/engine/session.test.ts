// Integration test for the session facade (src/engine/session.ts): fake Rust audio + fake STT + fake LLM router,
// real TurnManager / QuestionDetector / Copilot / Repo (better-sqlite3 with the real migration) / Zustand stores.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeSttStream, FEEDBACK, freshEnv, makeFakeRouter, makeListen, pushFrames, type Env } from './session/fakes';

const h = vi.hoisted(() => ({ env: null as unknown as Env }));

vi.mock('@tauri-apps/plugin-http', () => ({ fetch: vi.fn(async () => new Response('{}')) }));
vi.mock('@tauri-apps/api/event', async () => {
  const { makeListen } = await import('./session/fakes');
  return { listen: makeListen(() => h.env), emit: vi.fn(async () => undefined) };
});
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    hide: async () => {
      h.env.hidden++;
    },
  }),
}));
vi.mock('@/lib/native', () => ({
  isTauri: () => false,
  native: {
    audioStart: vi.fn(async (args: unknown, onFrame: (f: unknown) => void) => {
      h.env.audioStartArgs.push(args as never);
      h.env.onFrame = onFrame as never;
      return { sampleRate: 16000 };
    }),
    audioStop: vi.fn(async () => {
      h.env.audioStop++;
      h.env.onFrame = null;
    }),
    secretGet: vi.fn(async (p: string) => `fake-${p}-key`),
    stealthStatus: vi.fn(async () => ({ protected: true, windowsBuild: 26200, supported: true })),
    on: vi.fn(async (event: string) => {
      const rec = { event, unlistened: false };
      h.env.listeners.push(rec);
      return () => {
        rec.unlistened = true;
      };
    }),
  },
}));
vi.mock('@/lib/tauri-sql', async () => {
  const { openTestDb } = await import('./db/sqlite');
  return {
    openTauriDb: async () => {
      const { raw, db } = await openTestDb();
      h.env.raw = raw;
      h.env.db = db;
      return db;
    },
  };
});
vi.mock('@/lib/tauri-files', () => ({ readFileBytes: async () => new Uint8Array(), pickFiles: async () => [] }));
vi.mock('@/engine/stt', async () => {
  const { FakeSttStream } = await import('./session/fakes');
  return {
    createSttStream: (opts: { speaker: 'A' | 'B' }) => {
      const s = new FakeSttStream(opts.speaker);
      h.env.streams.push(s);
      return s;
    },
  };
});
vi.mock('@/engine/llm/router', async () => {
  const { makeFakeRouter } = await import('./session/fakes');
  return {
    createLlmRouter: () => {
      const r = makeFakeRouter(h.env.tokens, h.env);
      h.env.router = r;
      h.env.routers.push(r);
      return r;
    },
  };
});

type SessionMod = typeof import('@/engine/session');
let mod: SessionMod;
let stores: {
  useSession: typeof import('@/stores/session').useSession;
  useCards: typeof import('@/stores/cards').useCards;
  useSettings: typeof import('@/stores/settings').useSettings;
};

const stream = (sp: 'A' | 'B'): FakeSttStream => {
  const s = [...h.env.streams].reverse().find((x) => x.speaker === sp);
  if (!s) throw new Error(`no ${sp} stream`);
  return s;
};
const tick = () => new Promise((r) => setTimeout(r, 0));
const q1 = 'What is the deadline for the Q3 report?';
const r1 = 'I think the deadline is next Friday for that report.';

beforeEach(async () => {
  h.env = freshEnv();
  vi.resetModules();
  vi.spyOn(console, 'debug').mockImplementation(() => undefined);
  mod = await import('@/engine/session');
  const [{ useSession }, { useCards }, { useSettings }] = await Promise.all([
    import('@/stores/session'),
    import('@/stores/cards'),
    import('@/stores/settings'),
  ]);
  stores = { useSession, useCards, useSettings };
});

afterEach(async () => {
  await mod.session.panic().catch(() => undefined);
  h.env.raw?.close();
  vi.restoreAllMocks();
});

/** A asks q1, B replies r1. Timestamps are audio-clock ms. */
async function askAndReply(offsetMs = 0) {
  const A = stream('A');
  const B = stream('B');
  A.say(q1, offsetMs + 1000, offsetMs + 3000, true); // endpoint -> speculative start
  A.utteranceEnd(offsetMs + 3000); // turn closes -> confirm
  await vi.waitFor(() => {
    const done = Object.values(stores.useCards.getState().suggestions).find((c) => c.status === 'done');
    expect(done?.text).toBe('The deadline is this Friday.');
  });
  B.say(r1, offsetMs + 4000, offsetMs + 6500, true);
  B.utteranceEnd(offsetMs + 6500);
}

describe('session facade (integration)', () => {
  it('start -> question -> streamed suggestion -> reply -> feedback -> stop persists session + summary', async () => {
    await mod.session.start();
    expect(stores.useSession.getState().status).toBe('listening');
    expect(h.env.audioStartArgs).toEqual([{ mode: 'dual', micDeviceId: undefined }]);
    expect(h.env.streams.map((s) => s.speaker).sort()).toEqual(['A', 'B']);
    expect(h.env.streams.every((s) => s.connected)).toBe(true);

    // Rust frames reach the STT streams (2 frames per batch, 640 bytes each)
    pushFrames(h.env, 'A', 4);
    pushFrames(h.env, 'B', 2);
    expect(stream('A').bytes).toBe(4 * 640);
    expect(stream('B').bytes).toBe(2 * 640);

    // A partial shows in the store, then the question
    stream('A').emit('segment', { speaker: 'A', text: 'What is the', isFinal: false, startMs: 1000, endMs: 1500 });
    expect(stores.useSession.getState().partial.A).toBe('What is the');
    await askAndReply();

    const cards = stores.useCards.getState();
    expect(cards.order).toHaveLength(1);
    const qid = cards.order[0]!;
    const card = cards.suggestions[qid]!;
    expect(card.question).toBe(q1);
    expect(card.timings.speculative).toBe(true);
    // exactly one answer request (speculative run confirmed, no second detect+answer)
    expect(h.env.router!.calls.streamText).toHaveLength(1);

    await vi.waitFor(() => expect(stores.useCards.getState().feedback).toHaveLength(1));
    const fb = stores.useCards.getState().feedback[0]!;
    expect(fb.questionId).toBe(qid); // feedback lines up with the suggestion card
    expect(fb.feedback.verdict).toBe(FEEDBACK.verdict);
    expect(stores.useSession.getState().turns.map((t) => t.speaker)).toEqual(['A', 'B']);

    await tick();
    await mod.session.stop();
    expect(stores.useSession.getState().status).toBe('idle');
    expect(h.env.audioStop).toBeGreaterThan(0);
    expect(h.env.streams.every((s) => s.closed)).toBe(true);
    expect(h.env.listeners.every((l) => l.unlistened)).toBe(true);

    const raw = h.env.raw!;
    const sessions = raw.prepare('SELECT * FROM sessions').all() as { ended_at: number | null; summary_json: string | null }[];
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.ended_at).not.toBeNull();
    const summary = JSON.parse(sessions[0]!.summary_json!);
    expect(summary.keyPoints).toEqual(['Q3 report deadline discussed']);
    // the improve verdict is merged into follow-ups
    expect(summary.followUps.map((f: { question: string }) => f.question)).toEqual([q1]);
    expect(raw.prepare('SELECT COUNT(*) n FROM turns').get()).toEqual({ n: 2 });
    const qs = raw.prepare('SELECT id, turn_id, source FROM questions').all() as { id: string; turn_id: string | null }[];
    expect(qs.map((q) => q.id)).toEqual([qid]);
    expect(raw.prepare('SELECT question_id FROM answers').all()).toEqual([{ question_id: qid }]);
    expect(raw.prepare('SELECT question_id, verdict FROM feedback').all()).toEqual([{ question_id: qid, verdict: 'improve' }]);
  });

  // BUG (session.ts:238-240): when the speculative answer finishes before UtteranceEnd (the normal case: fast model,
  // >= 1 s utterance_end), confirm() commits synchronously -> turns.setSuggestedAnswer() runs BEFORE
  // registerQuestion(), so the QaPair has no suggestedAnswer, and repo.saveQuestion() from commit() inserts the row
  // first without turn_id (the later upsert does not update turn_id).
  it('confirmed speculative answer reaches the QaPair (suggestedAnswer) and the question row keeps turn_id', async () => {
    await mod.session.start();
    const A = stream('A');
    A.say(q1, 1000, 3000, true);
    await vi.waitFor(() => expect(Object.values(stores.useCards.getState().suggestions)[0]?.status).toBe('done'));
    A.utteranceEnd(3000);
    await tick();
    stream('B').say(r1, 4000, 6500, true);
    stream('B').utteranceEnd(6500);
    await vi.waitFor(() => expect(stores.useCards.getState().feedback).toHaveLength(1));
    expect(h.env.router!.calls.objectPrompts[0]).toContain('The deadline is this Friday.');
    await tick();
    const row = h.env.raw!.prepare('SELECT turn_id FROM questions').get() as { turn_id: string | null };
    expect(row.turn_id).not.toBeNull();
  });

  it('feature toggles off -> no suggestion and no feedback cards (but turns still flow)', async () => {
    await mod.session.start();
    mod.session.setFeature('answerSuggestions', false);
    mod.session.setFeature('feedback', false);
    await vi.waitFor(() => expect(stores.useSettings.getState().settings.features.feedback).toBe(false));
    const A = stream('A');
    A.say(q1, 1000, 3000, true);
    A.utteranceEnd(3000);
    stream('B').say(r1, 4000, 6500, true);
    stream('B').utteranceEnd(6500);
    await vi.waitFor(() => expect(stores.useSession.getState().turns).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 30));
    expect(stores.useCards.getState().order).toEqual([]);
    expect(stores.useCards.getState().feedback).toEqual([]);
    expect(h.env.router!.calls.streamText).toHaveLength(0);
    expect(h.env.router!.calls.generateObject).toHaveLength(0);
  });

  it('saveTranscripts=false persists nothing (no session row, no summary call)', async () => {
    await stores.useSettings.getState().update({ privacy: { saveTranscripts: false } });
    await mod.session.start();
    await askAndReply();
    await vi.waitFor(() => expect(stores.useCards.getState().feedback).toHaveLength(1));
    await mod.session.stop();
    const raw = h.env.raw!;
    for (const t of ['sessions', 'turns', 'questions', 'answers', 'feedback']) {
      expect(raw.prepare(`SELECT COUNT(*) n FROM ${t}`).get(), t).toEqual({ n: 0 });
    }
    expect(h.env.router!.calls.generateObject).toEqual(['live']); // feedback only, no summary
  });

  it('typed question with no session: answers via a text core, persists nothing; start() then tears it down', async () => {
    mod.session.askTyped('  How do I reset my password?  ');
    await vi.waitFor(() => {
      const c = Object.values(stores.useCards.getState().suggestions)[0];
      expect(c?.status).toBe('done');
      expect(c?.question).toBe('How do I reset my password?');
    });
    expect(h.env.audioStartArgs).toHaveLength(0);
    const textRouter = h.env.router!;
    await mod.session.start();
    expect(stores.useSession.getState().status).toBe('listening');
    expect(h.env.routers).toHaveLength(2);
    expect(h.env.routers[1]).not.toBe(textRouter);
    // text core's secrets:changed listener was removed
    expect(h.env.listeners.find((l) => l.event === 'secrets:changed')!.unlistened).toBe(true);
    expect(stores.useCards.getState().order).toEqual([]); // cards cleared on start
    await mod.session.stop();
    expect(h.env.raw!.prepare('SELECT COUNT(*) n FROM questions').get()).toEqual({ n: 0 });
  });

  it('panic hides the window, stops audio, cancels the in-flight answer and clears cards', async () => {
    h.env.tokens = Array.from({ length: 200 }, (_, i) => `t${i} `);
    await mod.session.start();
    stream('A').say(q1, 1000, 3000, true);
    await vi.waitFor(() => expect(Object.values(stores.useCards.getState().suggestions)[0]?.status).toBe('streaming'));
    await mod.session.panic();
    expect(h.env.hidden).toBe(1);
    expect(h.env.audioStop).toBeGreaterThanOrEqual(1) // panic stops audio immediately, then again in teardown;
    expect(h.env.streams.every((s) => s.closed)).toBe(true);
    expect(stores.useCards.getState().order).toEqual([]);
    expect(stores.useSession.getState().status).toBe('idle');
    await new Promise((r) => setTimeout(r, 20));
    expect(stores.useCards.getState().order).toEqual([]); // nothing re-appears after panic
    const s = h.env.raw!.prepare('SELECT ended_at, summary_json FROM sessions').get() as { ended_at: number; summary_json: null };
    expect(s.ended_at).not.toBeNull();
    expect(s.summary_json).toBeNull();
  });

  it('Worker is undefined in Node: getServices falls back to in-process parsing', async () => {
    expect(typeof (globalThis as { Worker?: unknown }).Worker).toBe('undefined');
    const svc = await mod.getServices();
    expect(await svc.knowledge.listFiles()).toEqual([]);
    expect(await svc.knowledge.search('anything')).toEqual([]);
  });

  it('start twice concurrently starts once; stop with no session is a no-op', async () => {
    await mod.session.stop();
    expect(stores.useSession.getState().status).toBe('idle');
    await Promise.all([mod.session.start(), mod.session.start()]);
    await mod.session.start();
    expect(h.env.audioStartArgs).toHaveLength(1);
    expect(h.env.streams).toHaveLength(2);
  });

  // BUG (session.ts:361-389 / 392-400): stop() (or panic()) while start() is still building the core sees core=null,
  // sets 'idle' and returns; start() then finishes and starts Rust audio + STT, status 'listening'.
  it('stop() during start() leaves nothing running', async () => {
    const p = mod.session.start();
    await mod.session.stop();
    await p;
    expect(stores.useSession.getState().status).toBe('idle');
    expect(h.env.streams.every((s) => s.closed)).toBe(true);
  });

  it('panic() during start() leaves nothing running', async () => {
    const p = mod.session.start();
    await mod.session.panic();
    await p;
    expect(stores.useSession.getState().status).toBe('idle');
    expect(h.env.audioStartArgs.length === 0 || h.env.audioStop > 0).toBe(true);
    expect(h.env.streams.every((s) => s.closed)).toBe(true);
  });

  // BUG (session.ts:354-358): askTyped() while start() is in its buildCore await: ensureTextCore() also sees core=null,
  // builds a text core and assigns it AFTER start assigned the live core -> live core orphaned: stop() tears down
  // only the text core; the live STT sockets stay open and the DB session is never ended.
  // Whichever buildCore() resolves last wins `core`; the other core is never torn down (its secrets:changed listener
  // and router leak; if the text core wins, the live STT sockets also stay open and the session row is never ended).
  it('askTyped() during start() does not leak or orphan a core', async () => {
    const p = mod.session.start();
    mod.session.askTyped('What is our refund policy?');
    await p;
    await new Promise((r) => setTimeout(r, 20));
    await mod.session.stop();
    expect(h.env.streams.every((s) => s.closed)).toBe(true);
    expect(h.env.listeners.filter((l) => !l.unlistened).map((l) => l.event)).toEqual([]);
    const s = h.env.raw!.prepare('SELECT ended_at FROM sessions').get() as { ended_at: number | null };
    expect(s.ended_at).not.toBeNull();
  });

  it('two quick askTyped() calls with no session build one text core', async () => {
    mod.session.askTyped('What is our refund policy?');
    mod.session.askTyped('How long does shipping take?');
    await vi.waitFor(() => expect(Object.keys(stores.useCards.getState().suggestions).length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 20));
    expect(h.env.routers).toHaveLength(1);
  });

  // BUG (clock): session `now` is wall time since start(), but segment times are the audio clock (ms of audio sent
  // to Deepgram). Frames are dropped while paused, so after a pause the audio clock lags wall time by the pause length.
  // TurnManager.pair() requires question.askedAtMs (wall) <= reply.endMs (audio) -> after a pause longer than
  // B's reply, no QaPair, no feedback card for the rest of the session. (Also recent() windows shrink.)
  it('feedback still works after a 90 s pause', async () => {
    let wall = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => wall);
    await mod.session.start();
    pushFrames(h.env, 'A', 50); // 1 s of audio
    wall = 1000;
    await mod.session.togglePause();
    wall = 91_000; // 90 s paused: frames arrive but are dropped
    await mod.session.togglePause();
    // A asks at audio 2-4 s (wall 92-94 s); turn closes at wall ~95 s
    wall = 95_000;
    await askAndReply(1000);
    await new Promise((r) => setTimeout(r, 30));
    expect(stores.useCards.getState().feedback).toHaveLength(1);
  });

  // Round 2 regression (session.ts:283-293): the speculative question is registered with the TurnManager before
  // confirm(); when confirm() fails (run failed / cancelled / mismatch) it stays registered. Its askedAtMs is the
  // endpoint arrival time, later than turn.endMs used for the detected question, so pair() picks the dead speculative
  // question: the feedback card goes to a hidden/failed card id, the real question gets none, and saveFeedback hits the
  // questions FK (the speculative question was never saved).
  it('unconfirmed speculation does not steal the QA pair from the detected question', async () => {
    let wall = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => wall);
    h.env.failStreams = 1; // the speculative run errors
    await mod.session.start();
    wall = 3400; // endpoint for audio 1000-3000 arrives 400 ms after the last word
    stream('A').say(q1, 1000, 3000, true);
    await vi.waitFor(() => expect(Object.values(stores.useCards.getState().suggestions)[0]?.status).toBe('error'));
    wall = 4100;
    stream('A').utteranceEnd(3000);
    await vi.waitFor(() =>
      expect(Object.values(stores.useCards.getState().suggestions).find((c) => c.status === 'done')).toBeTruthy(),
    );
    const detected = Object.values(stores.useCards.getState().suggestions).find((c) => c.status === 'done')!;
    wall = 7000;
    stream('B').say(r1, 4000, 6500, true);
    stream('B').utteranceEnd(6500);
    await vi.waitFor(() => expect(stores.useCards.getState().feedback).toHaveLength(1));
    expect(stores.useCards.getState().feedback[0]!.questionId).toBe(detected.questionId);
  });
});
