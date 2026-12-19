import { describe, expect, it } from 'vitest';
import { createProblemChain, MAX_REASKS } from '@/engine/turns/problemChain';
import { classifyQuestion } from '@/engine/turns/questionDetector';

function setup() {
  const chain = createProblemChain(classifyQuestion);
  let n = 0;
  const hear = (text: string, over: { continues?: boolean; cut?: boolean } = {}) => {
    const w = { text, continues: n > 0, cut: false, ...over };
    const r = chain.resolve(w);
    n++;
    chain.commit(w, r, r.verdict === false ? undefined : `q${n}`);
    return r;
  };
  return { chain, hear };
}

describe('ProblemChain', () => {
  it('facts before a question make it a long problem, without repeating them in the question', () => {
    const { hear } = setup();
    expect(hear('Our cloud bill has three parts. We run 40 servers at 25 dollars a month each.').verdict).toBe(false);
    hear('Storage is 6 terabytes at 20 dollars per terabyte.');
    expect(hear('What will the new bill be?')).toEqual({ text: 'What will the new bill be?', verdict: true, long: true });
  });

  it('details after a question replace it with the full one', () => {
    const { hear } = setup();
    hear('How many tickets are left after ten days?');
    expect(hear('We start with 200 and close 35 every day.')).toEqual({
      text: 'How many tickets are left after ten days? We start with 200 and close 35 every day.',
      verdict: true,
      replaces: 'q1',
      long: true,
    });
    expect(hear('And we get 20 new ones.')).toMatchObject({ replaces: 'q2', verdict: true });
  });

  it('joins a sentence that was cut, even when the rest looks like its own question', () => {
    const { hear } = setup();
    hear('How many are left if we start with 200 and');
    expect(hear('close 35 every day?', { cut: true })).toMatchObject({
      text: 'How many are left if we start with 200 and close 35 every day?',
      replaces: 'q1',
    });
  });

  it('a second question stays separate; thanks and unrelated later talk add nothing', () => {
    const { hear } = setup();
    hear('What is the status of the release?');
    expect(hear('Thank you.').verdict).toBe(false);
    expect(hear('We talked to the client about it again.').verdict).toBe(false);
    const second = hear('Who is presenting the demo tomorrow?');
    expect(second.replaces).toBeUndefined();
    expect(second.text).toBe('Who is presenting the demo tomorrow?');
    expect(hear('We shipped the build yesterday evening.', { continues: false }).verdict).toBe(false);
  });

  it('stops asking again after a few rounds of nonstop talk', () => {
    const { hear } = setup();
    hear('What is the status of the release?');
    const rounds = Array.from({ length: MAX_REASKS + 3 }, () => hear('We talked to 3 clients about it again.').verdict);
    expect(rounds.filter(Boolean)).toHaveLength(MAX_REASKS);
  });
});
