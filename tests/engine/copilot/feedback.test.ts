import { describe, expect, it } from 'vitest';
import { createCopilot } from '@/engine/copilot';
import type { CopilotEvents } from '@/engine/contracts';
import type { QaPair, Turn } from '@/shared/types';
import { FakeRouter, fakeTurns, question } from './fakes';

const reply = (text: string): Turn => ({ id: 'r1', sessionId: 's1', speaker: 'B', text, startMs: 0, endMs: 1000 });
const pair = (q: string, r: string, id = 'q1'): QaPair => ({
  question: question(id, q, 0),
  reply: { ...reply(r), id: `r-${id}` },
  suggestedAnswer: 'It ships on 14 March.',
});

function setup(features = { answerSuggestions: true, feedback: true }) {
  const router = new FakeRouter();
  const copilot = createCopilot({ router, turns: fakeTurns(), features: () => features });
  const feedbackEvents: CopilotEvents['feedback'][] = [];
  const logs: CopilotEvents['log'][] = [];
  copilot.on('feedback', (e) => feedbackEvents.push(e));
  copilot.on('log', (e) => logs.push(e));
  return { router, copilot, feedbackEvents, logs };
}

describe('Copilot.feedback', () => {
  it('returns normalized feedback and emits it', async () => {
    const t = setup();
    const long = Array.from({ length: 50 }, (_, i) => `w${i}`).join(' ');
    t.router.generateObjectMock.mockResolvedValue({
      object: { verdict: 'wrong', youSaid: long, issue: 'Plan says 14 March, not April.', better: 'It ships 14 March.' },
      provider: 'groq',
      model: 'm',
      ms: 300,
    });
    const p = pair('When does it ship?', 'In April I think.');
    const fb = await t.copilot.feedback(p);
    expect(fb).toMatchObject({ verdict: 'wrong', issue: 'Plan says 14 March, not April.' });
    expect(fb!.youSaid.split(' ')).toHaveLength(35);
    expect(t.feedbackEvents).toEqual([{ pair: p, feedback: fb }]);

    const req = t.router.generateObjectMock.mock.calls[0]![0];
    expect(req.prompt).toContain('<reply>In April I think.</reply>');
    expect(req.prompt).toContain('<suggested>It ships on 14 March.</suggested>');
  });

  it('clears issue/better for a good verdict', async () => {
    const t = setup();
    t.router.generateObjectMock.mockResolvedValue({
      object: { verdict: 'good', youSaid: 'Ships 14 March', issue: 'none', better: 'n/a' },
      provider: 'groq',
      model: 'm',
      ms: 1,
    });
    expect(await t.copilot.feedback(pair('When?', '14 March.'))).toEqual({
      verdict: 'good',
      youSaid: 'Ships 14 March',
      issue: '',
      better: '',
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
});
