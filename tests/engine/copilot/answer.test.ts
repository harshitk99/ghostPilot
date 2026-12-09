import { describe, expect, it, vi } from 'vitest';
import { createCopilot, questionSimilarity } from '@/engine/copilot';
import type { CopilotEvents } from '@/engine/contracts';
import type { KnowledgeChunk } from '@/shared/types';
import { FakeRouter, fakeKnowledge, fakeTurns, question, settle } from './fakes';

const chunks: KnowledgeChunk[] = [
  { id: 1, fileId: 1, fileName: 'plan.pdf', page: 3, text: 'Phase two ships 14 March.', score: -2 },
  { id: 2, fileId: 2, fileName: 'notes.md', page: null, text: 'Owner: Priya.', score: -1 },
];

function setup(over: { features?: { answerSuggestions: boolean; feedback: boolean }; repo?: object } = {}) {
  let clock = 100_000;
  const router = new FakeRouter();
  const knowledge = fakeKnowledge(chunks);
  const turns = fakeTurns();
  let n = 0;
  const copilot = createCopilot({
    router,
    knowledge,
    turns,
    repo: over.repo,
    now: () => clock,
    features: () => over.features ?? { answerSuggestions: true, feedback: true },
    genId: () => `spec-${++n}`,
  });
  const events: { type: keyof CopilotEvents; payload: unknown }[] = [];
  for (const type of ['answerStart', 'answerToken', 'answerDone', 'answerError', 'answerCancelled', 'log'] as const) {
    copilot.on(type, (payload) => events.push({ type, payload }));
  }
  const of = <K extends keyof CopilotEvents>(type: K) =>
    events.filter((e) => e.type === type).map((e) => e.payload as CopilotEvents[K]);
  return {
    copilot,
    router,
    knowledge,
    turns,
    events,
    of,
    advance: (ms: number) => (clock += ms),
    now: () => clock,
  };
}

describe('Copilot.answer', () => {
  it('runs retrieval -> stream and emits start, accumulated tokens and done with sources + timings', async () => {
    const saveAnswer = vi.fn(async () => {});
    const t = setup({ repo: { saveAnswer } });
    t.copilot.answer(question('q1', 'When does phase two ship?', t.now()));
    await settle();
    expect(t.knowledge.search).toHaveBeenCalledWith('When does phase two ship?', 4);
    expect(t.router.streams).toHaveLength(1);
    expect(t.router.streams[0]!.req.prompt).toContain('[1] plan.pdf p.3: Phase two ships 14 March.');
    expect(t.router.streams[0]!.req.maxOutputTokens).toBe(80);
    t.advance(400);
    t.router.streams[0]!.push('It ships', ' on 14 March.');
    t.router.streams[0]!.end();
    await settle();

    expect(t.of('answerStart')).toEqual([{ question: expect.objectContaining({ id: 'q1' }), speculative: false }]);
    expect(t.of('answerToken').map((e) => e.text)).toEqual(['It ships', 'It ships on 14 March.']);
    const [done] = t.of('answerDone');
    expect(done).toMatchObject({
      questionId: 'q1',
      text: 'It ships on 14 March.',
      sources: [
        { fileName: 'plan.pdf', page: 3 },
        { fileName: 'notes.md', page: null },
      ],
      timings: { retrievalMs: 0, firstTokenMs: 0, doneMs: 400, provider: 'groq', model: 'fake-model', speculative: false },
    });
    expect(t.turns.setSuggestedAnswer).toHaveBeenCalledWith('q1', 'It ships on 14 March.');
    expect(saveAnswer).toHaveBeenCalledWith(
      expect.objectContaining({ questionId: 'q1', text: 'It ships on 14 March.', provider: 'groq', totalMs: 400 }),
    );
  });

  it('answers each question id once', async () => {
    const t = setup();
    t.router.autoTokens = ['ok'];
    const q = question('q1', 'Is it done?', t.now());
    t.copilot.answer(q);
    t.copilot.answer(q);
    await settle();
    t.copilot.answer(q);
    await settle();
    expect(t.router.streams).toHaveLength(1);
    expect(t.of('answerDone')).toHaveLength(1);
  });

  it('queues new questions while one is in flight', async () => {
    const t = setup();
    t.copilot.answer(question('q1', 'First question?', t.now()));
    t.copilot.answer(question('q2', 'Second question?', t.now()));
    await settle();
    expect(t.router.streams).toHaveLength(1);
    t.router.streams[0]!.push('one');
    t.router.streams[0]!.end();
    await settle();
    expect(t.router.streams).toHaveLength(2);
    expect(t.router.streams[1]!.req.prompt).toContain('<question>Second question?</question>');
  });

  it('drops questions older than 30 s (on arrival and while queued)', async () => {
    const t = setup();
    t.copilot.answer(question('old', 'Old question?', t.now() - 31_000));
    await settle();
    expect(t.router.streams).toHaveLength(0);

    t.copilot.answer(question('q1', 'First?', t.now()));
    t.copilot.answer(question('q2', 'Second?', t.now()));
    await settle();
    t.advance(31_000);
    t.router.streams[0]!.push('x');
    t.router.streams[0]!.end();
    await settle();
    expect(t.router.streams).toHaveLength(1);
    expect(t.of('answerStart').map((e) => e.question.id)).toEqual(['q1']);
    expect(t.of('log').some((l) => l.msg === 'answer.dropped_stale' && l.data?.questionId === 'q2')).toBe(true);
  });

  it('does nothing when answer suggestions are off', async () => {
    const t = setup({ features: { answerSuggestions: false, feedback: true } });
    t.copilot.answer(question('q1', 'Anything?', t.now()));
    expect(t.copilot.speculate('s1', 'what is the plan')).toBeNull();
    await settle();
    expect(t.router.streams).toHaveLength(0);
  });

  it('emits answerError when the router fails, and moves on to the next question', async () => {
    const t = setup();
    t.router.streamError = new Error('No API key set for groq or google. Add one in Settings.');
    t.copilot.answer(question('q1', 'First?', t.now()));
    await settle();
    expect(t.of('answerError')).toEqual([{ questionId: 'q1', message: expect.stringContaining('No API key') }]);
    t.router.streamError = null;
    t.router.autoTokens = ['fine'];
    t.copilot.answer(question('q2', 'Second?', t.now()));
    await settle();
    expect(t.of('answerDone').map((d) => d.questionId)).toEqual(['q2']);
  });

  it('repo failures never break the flow', async () => {
    const t = setup({ repo: { saveAnswer: vi.fn(async () => Promise.reject(new Error('db locked'))) } });
    t.router.autoTokens = ['ok'];
    t.copilot.answer(question('q1', 'Hello?', t.now()));
    await settle();
    expect(t.of('answerDone')).toHaveLength(1);
    expect(t.of('log').some((l) => l.msg === 'answer.persist_failed')).toBe(true);
  });

  it('cancelAll aborts the current answer and clears the queue', async () => {
    const t = setup();
    t.copilot.answer(question('q1', 'First?', t.now()));
    t.copilot.answer(question('q2', 'Second?', t.now()));
    await settle();
    t.copilot.cancelAll();
    await settle();
    expect(t.router.streams[0]!.req.signal?.aborted).toBe(true);
    expect(t.of('answerCancelled')).toEqual([{ questionId: 'q1' }]);
    expect(t.router.streams).toHaveLength(1);
  });
});

describe('Copilot.speculate', () => {
  it('confirm() with essentially the same text keeps the run; a later answer() for it is absorbed', async () => {
    const saveQuestion = vi.fn(async () => {});
    const saveAnswer = vi.fn(async () => {});
    const t = setup({ repo: { saveQuestion, saveAnswer } });
    const h = t.copilot.speculate('s1', 'what is the deadline for phase two')!;
    expect(h).not.toBeNull();
    await settle();
    expect(t.of('answerStart')).toEqual([{ question: expect.objectContaining({ id: 'spec-1', source: 'speculative' }), speculative: true }]);
    t.router.streams[0]!.push('The 14th of March.');
    await settle();
    t.advance(300);
    expect(h.confirm('What is the deadline for phase two?')).toBe(true);
    t.advance(100);
    t.router.streams[0]!.end();
    await settle();

    const [done] = t.of('answerDone');
    expect(done).toMatchObject({ questionId: 'spec-1', text: 'The 14th of March.', timings: { speculative: true, doneMs: 100 } });
    expect(t.turns.setSuggestedAnswer).toHaveBeenCalledWith('spec-1', 'The 14th of March.');
    expect(saveQuestion).toHaveBeenCalledWith(expect.objectContaining({ id: 'spec-1', text: 'What is the deadline for phase two?' }));
    expect(saveAnswer).toHaveBeenCalled();

    // the session may still call answer() for the detected question: no second LLM call
    t.copilot.answer(question('q-final', 'What is the deadline for phase two?', t.now()));
    await settle();
    expect(t.router.streams).toHaveLength(1);
    expect(t.turns.setSuggestedAnswer).toHaveBeenCalledWith('q-final', 'The 14th of March.');
  });

  it('persists only after confirm when the run finished first', async () => {
    const saveAnswer = vi.fn(async () => {});
    const t = setup({ repo: { saveAnswer } });
    t.router.autoTokens = ['Answer.'];
    const h = t.copilot.speculate('s1', 'can you share the budget numbers')!;
    await settle();
    expect(t.of('answerDone')).toHaveLength(1);
    expect(saveAnswer).not.toHaveBeenCalled();
    expect(h.confirm('Can you share the budget numbers?')).toBe(true);
    await settle();
    expect(saveAnswer).toHaveBeenCalledTimes(1);
  });

  it('confirm() with a different question cancels the run and returns false', async () => {
    const t = setup();
    const h = t.copilot.speculate('s1', 'what is the')!;
    await settle();
    const signal = t.router.streams[0]!.req.signal!;
    expect(h.confirm('What is the status of the migration to the new billing system?')).toBe(false);
    await settle();
    expect(signal.aborted).toBe(true);
    expect(t.of('answerCancelled')).toEqual([{ questionId: 'spec-1' }]);
    expect(t.of('answerDone')).toHaveLength(0);
    // caller re-asks
    t.router.autoTokens = ['ok'];
    t.copilot.answer(question('q2', 'What is the status of the migration to the new billing system?', t.now()));
    await settle();
    expect(t.of('answerDone').map((d) => d.questionId)).toEqual(['q2']);
  });

  it('cancel() aborts, and a finished-but-unconfirmed run is reported cancelled', async () => {
    const t = setup();
    const h1 = t.copilot.speculate('s1', 'how are we doing on hiring')!;
    await settle();
    h1.cancel();
    await settle();
    expect(t.router.streams[0]!.req.signal?.aborted).toBe(true);
    expect(t.of('answerCancelled')).toEqual([{ questionId: 'spec-1' }]);

    t.router.autoTokens = ['done'];
    const h2 = t.copilot.speculate('s1', 'how are we doing on sales')!;
    await settle();
    expect(t.of('answerDone').map((d) => d.questionId)).toEqual(['spec-2']);
    h2.cancel();
    expect(t.of('answerCancelled').map((c) => c.questionId)).toEqual(['spec-1', 'spec-2']);
    expect(h2.confirm('how are we doing on sales')).toBe(false);
  });

  it('a speculative run that errored cannot be confirmed, and the real answer() is not swallowed', async () => {
    const t = setup();
    const h = t.copilot.speculate('s1', 'what is the deadline for phase two')!;
    await settle();
    t.router.streams[0]!.fail(new Error('503 upstream'));
    await settle();
    expect(t.of('answerError')).toHaveLength(1);
    expect(h.confirm('What is the deadline for phase two?')).toBe(false);
    t.router.autoTokens = ['14 March.'];
    t.copilot.answer(question('q1', 'What is the deadline for phase two?', t.now()));
    await settle();
    expect(t.router.streams).toHaveLength(2);
    expect(t.of('answerDone').map((d) => d.questionId)).toEqual(['q1']);
  });

  it('a confirmed speculative run that then errors does not absorb answer()', async () => {
    const t = setup();
    const h = t.copilot.speculate('s1', 'what is the deadline for phase two')!;
    await settle();
    expect(h.confirm('What is the deadline for phase two?')).toBe(true);
    t.router.streams[0]!.push('The');
    t.router.streams[0]!.fail(new Error('stream stalled'));
    await settle();
    t.router.autoTokens = ['14 March.'];
    t.copilot.answer(question('q1', 'What is the deadline for phase two?', t.now()));
    await settle();
    expect(t.of('answerDone').map((d) => d.questionId)).toEqual(['q1']);
  });

  it('cancelling a run stuck in retrieval frees the queue at once', async () => {
    const t = setup();
    t.knowledge.search.mockImplementationOnce(() => new Promise(() => {})); // hangs forever
    const h = t.copilot.speculate('s1', 'how is hiring going this quarter')!;
    t.copilot.answer(question('q2', 'Who owns QA?', t.now()));
    await settle();
    expect(t.router.streams).toHaveLength(0);
    h.cancel();
    expect(t.of('answerCancelled')).toEqual([{ questionId: 'spec-1' }]);
    await settle();
    expect(t.router.streams).toHaveLength(1);
    expect(t.router.streams[0]!.req.prompt).toContain('<question>Who owns QA?</question>');
  });

  it('a mid-stream failure (e.g. stall timeout) ends with answerError and frees the queue', async () => {
    const t = setup();
    t.copilot.answer(question('q1', 'First?', t.now()));
    t.copilot.answer(question('q2', 'Second?', t.now()));
    await settle();
    t.router.streams[0]!.push('partial');
    t.router.streams[0]!.fail(Object.assign(new Error('The model stopped responding for 4000 ms'), { name: 'LlmTimeoutError' }));
    await settle();
    expect(t.of('answerError')).toEqual([{ questionId: 'q1', message: expect.stringContaining('stopped responding') }]);
    expect(t.router.streams).toHaveLength(2);
  });

  it('repeated speculate() with growing text keeps the run; different text restarts it', async () => {
    const t = setup();
    const h1 = t.copilot.speculate('s1', 'what is the deadline for the phase two launch')!;
    await settle();
    const h2 = t.copilot.speculate('s1', 'what is the deadline for the phase two launch then')!;
    expect(h2).not.toBeNull();
    expect(h2.question.id).toBe(h1.question.id);
    await settle();
    expect(t.router.streams).toHaveLength(1);
    expect(t.of('answerCancelled')).toHaveLength(0);

    const h3 = t.copilot.speculate('s1', 'and who is paying for the extra servers we need')!;
    expect(h3).not.toBeNull();
    expect(h3.question.id).not.toBe(h1.question.id);
    await settle();
    expect(t.router.streams).toHaveLength(2);
    expect(t.router.streams[0]!.req.signal?.aborted).toBe(true);
    expect(t.of('answerCancelled')).toEqual([{ questionId: h1.question.id }]);
    expect(h1.confirm('what is the deadline for the phase two launch')).toBe(false);
    expect(h3.confirm('And who is paying for the extra servers we need?')).toBe(true);
  });

  it('returns null while a real answer is in flight', async () => {
    const t = setup();
    t.copilot.answer(question('q1', 'First?', t.now()));
    await settle();
    expect(t.copilot.speculate('s1', 'what about the second thing')).toBeNull();
  });
});

describe('questionSimilarity', () => {
  it('scores word overlap after normalizing', () => {
    expect(questionSimilarity('What is the deadline', 'what is the DEADLINE?')).toBe(1);
    expect(questionSimilarity("what's the plan for q3 launch", 'What’s the plan for Q3 launch?')).toBe(1);
    expect(questionSimilarity('when do we ship the new billing page', 'when do we ship the new billing page to customers')).toBeCloseTo(0.8);
    expect(questionSimilarity('what is the', 'what is the status of the migration')).toBeLessThan(0.8);
    expect(questionSimilarity('', 'x')).toBe(0);
  });
});
