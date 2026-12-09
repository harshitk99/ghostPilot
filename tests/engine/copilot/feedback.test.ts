import { describe, expect, it, vi } from 'vitest';
import { createCopilot } from '@/engine/copilot';
import { mergeFollowUps } from '@/engine/copilot/summary';
import type { CopilotEvents } from '@/engine/contracts';
import type { Feedback, QaPair, Turn } from '@/shared/types';
import { FakeRouter, fakeKnowledge, fakeTurns, question } from './fakes';

const reply = (text: string): Turn => ({ id: 'r1', sessionId: 's1', speaker: 'B', text, startMs: 0, endMs: 1000 });
const pair = (q: string, r: string, id = 'q1'): QaPair => ({
  question: question(id, q, 0),
  reply: { ...reply(r), id: `r-${id}` },
  suggestedAnswer: 'It ships on 14 March.',
});

function setup(features = { answerSuggestions: true, feedback: true }, repo?: object) {
  const router = new FakeRouter();
  const knowledge = fakeKnowledge([{ id: 1, fileId: 1, fileName: 'plan.pdf', page: 2, text: 'Ships 14 March', score: -1 }]);
  const copilot = createCopilot({ router, knowledge, turns: fakeTurns(), features: () => features, repo });
  const feedbackEvents: CopilotEvents['feedback'][] = [];
  const logs: CopilotEvents['log'][] = [];
  copilot.on('feedback', (e) => feedbackEvents.push(e));
  copilot.on('log', (e) => logs.push(e));
  return { router, copilot, feedbackEvents, logs, knowledge };
}

describe('Copilot.feedback', () => {
  it('returns normalized feedback, emits it and saves it', async () => {
    const saveFeedback = vi.fn(async () => {});
    const t = setup(undefined, { saveFeedback });
    const long = Array.from({ length: 50 }, (_, i) => `w${i}`).join(' ');
    t.router.generateObjectMock.mockResolvedValue({
      object: { verdict: 'wrong', youSaid: long, issue: 'Plan says 14 March, not April.', better: 'It ships 14 March.', source: 'plan.pdf p.2' },
      provider: 'groq',
      model: 'm',
      ms: 300,
    });
    const p = pair('When does it ship?', 'In April I think.');
    const fb = await t.copilot.feedback(p);
    expect(fb).toMatchObject({ verdict: 'wrong', issue: 'Plan says 14 March, not April.', source: 'plan.pdf p.2' });
    expect(fb!.youSaid.split(' ')).toHaveLength(35);
    expect(t.feedbackEvents).toEqual([{ pair: p, feedback: fb }]);
    expect(saveFeedback).toHaveBeenCalledWith({ questionId: 'q1', replyTurnId: 'r-q1', feedback: fb });

    const req = t.router.generateObjectMock.mock.calls[0]![0];
    expect(req.prompt).toContain('<reply>In April I think.</reply>');
    expect(req.prompt).toContain('<suggested>It ships on 14 March.</suggested>');
    expect(req.prompt).toContain('[1] plan.pdf p.2: Ships 14 March');
    expect(req.tier).toBe('live');
  });

  it('clears issue/better for a good verdict', async () => {
    const t = setup();
    t.router.generateObjectMock.mockResolvedValue({
      object: { verdict: 'good', youSaid: 'Ships 14 March', issue: 'none', better: 'n/a', source: 'null' },
      provider: 'groq',
      model: 'm',
      ms: 1,
    });
    expect(await t.copilot.feedback(pair('When?', '14 March.'))).toEqual({
      verdict: 'good',
      youSaid: 'Ships 14 March',
      issue: '',
      better: '',
      source: null,
    });
  });

  it('parse failure -> null, no card, logged', async () => {
    const t = setup();
    t.router.generateObjectMock.mockRejectedValue(Object.assign(new Error('No object generated'), { name: 'AI_NoObjectGeneratedError' }));
    expect(await t.copilot.feedback(pair('When?', 'Soon.'))).toBeNull();
    expect(t.feedbackEvents).toHaveLength(0);
    expect(t.logs.find((l) => l.msg === 'feedback.failed')?.data?.error).toMatch(/NoObjectGenerated/);
  });

  it('returns null without calling the LLM when feedback is off', async () => {
    const t = setup({ answerSuggestions: true, feedback: false });
    expect(await t.copilot.feedback(pair('When?', 'Soon.'))).toBeNull();
    expect(t.router.generateObjectMock).not.toHaveBeenCalled();
  });

  it('a failing repo does not lose the card', async () => {
    const t = setup(undefined, { saveFeedback: vi.fn(async () => Promise.reject(new Error('locked'))) });
    t.router.generateObjectMock.mockResolvedValue({
      object: { verdict: 'improve', youSaid: 'soon', issue: 'vague', better: '14 March', source: null },
      provider: 'groq',
      model: 'm',
      ms: 1,
    });
    expect(await t.copilot.feedback(pair('When?', 'Soon.'))).not.toBeNull();
    expect(t.feedbackEvents).toHaveLength(1);
  });
});

describe('Copilot.summary', () => {
  const fb = (verdict: Feedback['verdict'], issue = ''): Feedback => ({ verdict, youSaid: '', issue, better: '', source: null });
  const pairs = [
    { pair: pair('When does phase two ship?', 'April', 'q1'), feedback: fb('wrong', 'Plan says 14 March') },
    { pair: pair('Who owns QA?', 'Someone', 'q2'), feedback: fb('improve', 'Name the owner') },
    { pair: pair('Is the budget approved?', 'Yes', 'q3'), feedback: fb('good') },
    { pair: pair('Any blockers?', 'No', 'q4'), feedback: null },
  ];
  const turns: Turn[] = [reply('hello')];

  it('uses the summary tier and adds every wrong/improve pair to followUps', async () => {
    const t = setup();
    t.router.generateObjectMock.mockResolvedValue({
      object: {
        keyPoints: ['a', 'b', 'c', 'd', 'e', 'f'],
        decisions: ['Ship in March'],
        todos: [{ task: 'Send plan', owner: 'B' }],
        followUps: [{ question: 'When does phase two ship?', reason: 'Correct the date' }],
      },
      provider: 'google',
      model: 'pro',
      ms: 2000,
    });
    const s = await t.copilot.summary(turns, pairs);
    expect(t.router.generateObjectMock.mock.calls[0]![0].tier).toBe('summary');
    expect(s.keyPoints).toHaveLength(5);
    expect(s.decisions).toEqual(['Ship in March']);
    expect(s.followUps).toEqual([
      { question: 'When does phase two ship?', reason: 'Correct the date' },
      { question: 'Who owns QA?', reason: 'Name the owner' },
    ]);
  });

  it('still returns the follow-ups when the LLM call fails', async () => {
    const t = setup();
    t.router.generateObjectMock.mockRejectedValue(new Error('timeout'));
    const s = await t.copilot.summary(turns, pairs);
    expect(s).toEqual({
      keyPoints: [],
      decisions: [],
      todos: [],
      followUps: [
        { question: 'When does phase two ship?', reason: 'Plan says 14 March' },
        { question: 'Who owns QA?', reason: 'Name the owner' },
      ],
    });
    expect(t.logs.some((l) => l.msg === 'summary.failed')).toBe(true);
  });

  it('mergeFollowUps keeps model entries and does not duplicate paraphrases', () => {
    const out = mergeFollowUps([{ question: 'when does phase two ship', reason: 'x' }], pairs.slice(0, 1));
    expect(out).toHaveLength(1);
  });
});
