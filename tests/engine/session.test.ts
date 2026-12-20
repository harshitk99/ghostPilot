// Integration test for the session facade (src/engine/session.ts): fake Rust audio + fake STT + fake LLM router,
// real TurnManager / QuestionDetector / Copilot / Zustand stores.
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
    screenReadText: vi.fn(() => {
      h.env.screenReads++;
      return h.env.readScreen();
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
  useActivity: typeof import('@/stores/activity').useActivity;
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
  const [{ useSession }, { useCards }, { useSettings }, { useActivity }] = await Promise.all([
    import('@/stores/session'),
    import('@/stores/cards'),
    import('@/stores/settings'),
    import('@/stores/activity'),
  ]);
  stores = { useSession, useCards, useSettings, useActivity };
});

afterEach(async () => {
  await mod.session.panic().catch(() => undefined);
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
  it('start -> question -> streamed suggestion -> reply -> feedback -> stop closes everything', async () => {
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
    expect(h.env.router!.calls.objectPrompts).toHaveLength(1); // feedback only, nothing extra at session end
  });

  // Regression: when the speculative answer finishes before UtteranceEnd (the normal case: fast model), confirm()
  // commits before registerQuestion(), so the answer text must be passed on registration.
  it('confirmed speculative answer reaches the QaPair (suggestedAnswer)', async () => {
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
  });

  it('logs heard text, prompt and answer in memory, and no call text to the console', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    await mod.session.start();
    await askAndReply();
    const entries = stores.useActivity.getState().entries;
    const kinds = entries.map((e) => e.kind);
    for (const k of ['prompt', 'answer', 'question', 'heard']) expect(kinds).toContain(k);
    expect(entries.find((e) => e.kind === 'prompt')!.detail).toContain(`<question>${q1}</question>`);
    expect(JSON.stringify(debug.mock.calls)).not.toContain('deadline');
  });

  it('closes the window by itself after the set time and answers once; then the next question is separate', async () => {
    await stores.useSettings.getState().update({ stt: { questionWindowMs: 2000 } });
    await mod.session.start();
    const A = stream('A');
    A.say('Write code to', 1000, 1800, true);
    A.say('reverse a linked list in Python please', 2000, 3500, true);
    const cards = () => Object.values(stores.useCards.getState().suggestions).filter((c) => c.status === 'done');
    await vi.waitFor(() => expect(cards()).toHaveLength(1));
    await vi.waitFor(() => expect(stores.useActivity.getState().entries.some((e) => e.kind === 'question')).toBe(true), 3000);
    expect(cards()[0]!.question).toBe('Write code to reverse a linked list in Python please');
    A.say('What is its time complexity?', 9000, 10_500, true);
    await vi.waitFor(() => expect(cards()).toHaveLength(2));
    expect(h.env.router!.calls.streamText.at(-1)!.prompt).toContain('<earlier>');
  });

  it('details after the question are added and the fuller question replaces the first answer', async () => {
    await stores.useSettings.getState().update({ stt: { questionWindowMs: 2000 } });
    await mod.session.start();
    const A = stream('A');
    const questions = () => stores.useActivity.getState().entries.filter((e) => e.kind === 'question');
    A.say('How many tickets are left after ten days?', 1000, 3000, true);
    await vi.waitFor(() => expect(questions()).toHaveLength(1), 4000);
    A.say('We start with 200 and close 35 every day.', 3500, 6500, true);
    await vi.waitFor(() => expect(questions()).toHaveLength(2), 4000);
    const full = 'How many tickets are left after ten days? We start with 200 and close 35 every day.';
    await vi.waitFor(() => {
      const shown = Object.values(stores.useCards.getState().suggestions).filter((c) => c.status !== 'cancelled');
      expect(shown.map((c) => [c.question, c.status])).toEqual([[full, 'done']]);
    });
    const last = h.env.router!.calls.streamText.at(-1)!;
    expect(last).toMatchObject({ think: true });
    expect(last.prompt).not.toContain('<earlier>');
  }, 10_000);

  it('a question cut by the hard limit is asked once, with the whole sentence', async () => {
    await stores.useSettings.getState().update({ features: { speculativeStart: false } });
    await mod.session.start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const A = stream('A');
    const partial = (text: string, isFinal: boolean, startMs: number, endMs: number) =>
      A.emit('segment', { speaker: 'A', text, isFinal, speechFinal: false, startMs, endMs });
    partial('How many tickets are left if we start with 200', true, 0, 5000);
    partial('close 35', false, 5000, 8500);
    await vi.advanceTimersByTimeAsync(9100);
    expect(h.env.router!.calls.streamText).toHaveLength(0);
    partial('close 35 a day for ten days?', true, 5000, 10_500);
    await vi.advanceTimersByTimeAsync(6000);
    vi.useRealTimers();
    const calls = h.env.router!.calls.streamText;
    expect(calls).toHaveLength(1);
    expect(calls[0]!.prompt).toContain('<question>How many tickets are left if we start with 200 close 35 a day for ten days?');
  });

  it('a statement gets no model call', async () => {
    await mod.session.start();
    stream('A').say('We shipped the new build yesterday evening.', 1000, 3000, true);
    stream('B').say('That is really great news.', 4000, 5000, true);
    expect(h.env.router!.calls.streamText).toHaveLength(0);
    expect(stores.useActivity.getState().entries.map((e) => e.kind)).toContain('ignored');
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
    expect(h.env.router!.calls.objectPrompts).toHaveLength(0);
  });

  it('typed question with no session: answers via a text core; start() then tears it down', async () => {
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
  // only the text core; the live STT sockets stay open.
  // Whichever buildCore() resolves last wins `core`; the other core is never torn down (its secrets:changed listener
  // and router leak; if the text core wins, the live STT sockets also stay open).
  it('askTyped() during start() does not leak or orphan a core', async () => {
    const p = mod.session.start();
    mod.session.askTyped('What is our refund policy?');
    await p;
    await new Promise((r) => setTimeout(r, 20));
    await mod.session.stop();
    expect(h.env.streams.every((s) => s.closed)).toBe(true);
    expect(h.env.listeners.filter((l) => !l.unlistened).map((l) => l.event)).toEqual([]);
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
  // question: the feedback card goes to a hidden/failed card id, and the real question gets none.
  it('unconfirmed speculation does not steal the QA pair from the detected question', async () => {
    let wall = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => wall);
    h.env.failStreams = 1; // the speculative run errors
    await mod.session.start();
    wall = 3400; // endpoint for audio 1000-3000 arrives 400 ms after the last word
    stream('A').say(q1, 1000, 3000, true);
    await vi.waitFor(() => expect(Object.values(stores.useCards.getState().suggestions)[0]?.status).toBe('cancelled'));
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

describe('askScreen', () => {
  const SLIDE = 'Q3 results\nRenewals grew 12%\nWhat should we fund next quarter?';
  const reads = (text: string) => async () => ({ text, lineCount: text.split('\n').length });
  const cards = () => Object.values(stores.useCards.getState().suggestions);
  const sent = () => h.env.routers.flatMap((r) => r.calls.streamText);

  it('answers the screen without a session, also with suggestions off', async () => {
    await stores.useSettings.getState().update({ features: { answerSuggestions: false } });
    h.env.readScreen = reads(SLIDE);
    mod.session.askScreen();
    await vi.waitFor(() => expect(cards()[0]?.status).toBe('done'));
    expect(cards()).toHaveLength(1);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]!.prompt).toContain('Renewals grew 12%');
  });

  it('never writes the screen text to the console', async () => {
    h.env.readScreen = reads(SLIDE);
    mod.session.askScreen();
    await vi.waitFor(() => expect(cards()[0]?.status).toBe('done'));
    expect(JSON.stringify(vi.mocked(console.debug).mock.calls)).not.toContain('Renewals');
  });

  it('works during a paused call and adds the transcript', async () => {
    await mod.session.start();
    stream('A').say('Please look at this slide everyone.', 1000, 3000, true);
    stream('A').utteranceEnd(3000);
    await mod.session.togglePause();
    h.env.readScreen = reads(SLIDE);
    mod.session.askScreen();
    await vi.waitFor(() => expect(sent().some((r) => r.prompt.includes('<screen>'))).toBe(true));
    expect(sent().find((r) => r.prompt.includes('<screen>'))!.prompt).toContain('Please look at this slide');
  });

  it('repeated presses read and ask once', async () => {
    let release!: () => void;
    h.env.readScreen = () => new Promise((r) => (release = () => r({ text: SLIDE, lineCount: 3 })));
    mod.session.askScreen();
    mod.session.askScreen();
    mod.session.askScreen();
    await vi.waitFor(() => expect(h.env.screenReads).toBe(1));
    release();
    await vi.waitFor(() => expect(cards()[0]?.status).toBe('done'));
    expect(sent()).toHaveLength(1);
  });

  it.each(['panic', 'stop'] as const)('%s while the screen is being read sends nothing', async (how) => {
    let release!: () => void;
    h.env.readScreen = () => new Promise((r) => (release = () => r({ text: SLIDE, lineCount: 3 })));
    mod.session.askScreen();
    await vi.waitFor(() => expect(h.env.screenReads).toBe(1));
    await mod.session[how]();
    release();
    await new Promise((r) => setTimeout(r, 30));
    expect(sent()).toHaveLength(0);
    expect(cards().filter((c) => c.status !== 'cancelled')).toHaveLength(0);
  });

  it.each([
    ['nothing readable', 'OK\n12:30', /no readable text/],
    ['an exam', 'Question 3 of 20\nTime remaining 12:41\nWhich is a prime number?', /test, exam or hiring/],
  ])('shows why when the screen holds %s, and sends nothing', async (_n, text, message) => {
    h.env.readScreen = reads(text);
    mod.session.askScreen();
    await vi.waitFor(() => expect(cards()[0]?.status).toBe('error'));
    expect(cards()[0]!.error).toMatch(message);
    expect(sent()).toHaveLength(0);
  });

  it('shows a capture error and can be tried again', async () => {
    h.env.readScreen = () => Promise.reject('This screen is protected');
    mod.session.askScreen();
    await vi.waitFor(() => expect(cards()[0]?.error).toBe('This screen is protected'));
    h.env.readScreen = reads(SLIDE);
    mod.session.askScreen();
    await vi.waitFor(() => expect(cards().some((c) => c.status === 'done')).toBe(true));
  });
});
