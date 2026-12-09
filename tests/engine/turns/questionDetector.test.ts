import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyQuestion, createQuestionDetector, looksLikeQuestion } from '@/engine/turns/questionDetector';

interface Labelled {
  text: string;
  isQuestion: boolean;
  /** unpunctuated / lowercase ASR-style text */
  asr: boolean;
}
const fixtures = JSON.parse(
  readFileSync(fileURLToPath(new URL('../fixtures/questions.json', import.meta.url)), 'utf8'),
) as Labelled[];

describe('classify (rules)', () => {
  it.each([
    ['What is the ETA on the fix?', true],
    ['what is the ETA on the fix', true],
    ['Can you tell me the ETA', true],
    ["What's the status on the payment API", true],
    ['Please walk me through the flow', true],
    ['Any update on the vendor contract', true],
    ['Harsh, how is the migration going', true],
    ['So, when is the client demo', true],
    ['We finished the sprint yesterday.', false],
    ['The build is green.', false],
  ])('%s → %s', (text, expected) => {
    expect(classifyQuestion(text)).toBe(expected);
  });

  it('ignores fewer than 4 words and filler tags', () => {
    expect(classifyQuestion('What time?')).toBe(false);
    expect(classifyQuestion('Right?')).toBe(false);
    expect(classifyQuestion('Makes sense?')).toBe(false);
    expect(classifyQuestion('We go live on Friday, right?')).toBe(false);
    expect(classifyQuestion('It is all deployed now, you know?')).toBe(false);
    expect(classifyQuestion('So we take the staging build, okay?')).toBe(false);
    // a real question followed by a tag stays a question
    expect(classifyQuestion('Can you send the deck by Friday, okay?')).toBe(true);
    expect(classifyQuestion('Is the build working right?')).toBe(true);
  });

  it('is unsure about embedded requests and wh-statements', () => {
    expect(classifyQuestion('I was wondering if we could extend the trial.')).toBe('unsure');
    expect(classifyQuestion('Let me know the revised estimate.')).toBe('unsure');
    expect(classifyQuestion('I wanted to check if the invoices went out.')).toBe('unsure');
    expect(classifyQuestion('What we did was move the jobs to the new cluster.')).toBe('unsure');
  });

  it('finds a question at the end of a multi-sentence turn', () => {
    expect(classifyQuestion('The review moved to Thursday. Who is presenting the demo?')).toBe(true);
    expect(classifyQuestion('Who presented last time. We moved it anyway.')).toBe(true);
  });
});

describe('detect', () => {
  afterEach(() => vi.useRealTimers());

  it('decides by rule without calling the LLM', async () => {
    const yesNo = vi.fn(async () => true);
    const d = createQuestionDetector({ yesNo });
    await expect(d.detect('What is the plan for Q3?')).resolves.toEqual({ isQuestion: true, via: 'rule' });
    await expect(d.detect('We shipped it.')).resolves.toEqual({ isQuestion: false, via: 'rule' });
    expect(yesNo).not.toHaveBeenCalled();
  });

  it('asks yesNo with a 300 ms timeout when unsure', async () => {
    const yesNo = vi.fn(async () => false);
    const d = createQuestionDetector({ yesNo });
    await expect(d.detect('Let me know the revised estimate.')).resolves.toEqual({ isQuestion: false, via: 'llm' });
    expect(yesNo).toHaveBeenCalledWith(expect.stringContaining('Let me know the revised estimate.'), 300, expect.any(AbortSignal));
    yesNo.mockResolvedValueOnce(true);
    await expect(d.detect('Let me know the revised estimate.')).resolves.toEqual({ isQuestion: true, via: 'llm' });
  });

  it('treats null, errors and timeouts as a question', async () => {
    await expect(createQuestionDetector({ yesNo: async () => null }).detect('Let me know the estimate.')).resolves.toEqual({ isQuestion: true, via: 'timeout' });
    await expect(createQuestionDetector({ yesNo: async () => { throw new Error('x'); } }).detect('Let me know the estimate.')).resolves.toEqual({ isQuestion: true, via: 'timeout' });
    await expect(createQuestionDetector().detect('Let me know the estimate.')).resolves.toEqual({ isQuestion: true, via: 'timeout' });

    vi.useFakeTimers();
    let seen: AbortSignal | undefined;
    const slow = createQuestionDetector({
      yesNo: (_p, _t, signal) => {
        seen = signal;
        return new Promise(() => undefined);
      },
    });
    const p = slow.detect('Let me know the estimate.');
    await vi.advanceTimersByTimeAsync(300);
    await expect(p).resolves.toEqual({ isQuestion: true, via: 'timeout' });
    expect(seen?.aborted).toBe(true);
  });
});

describe('looksLikeQuestion (speculative start)', () => {
  it.each([
    ['What is the ETA for', true],
    ['so how are we planning to', true],
    ['Can you share the', true],
    ['Is the API documentation shared', true],
    ['Are we still on track?', true],
    ['What we did was', false],
    ['We fixed the bug in', false],
    ['What is', false],
    ['We go live Friday, right?', false],
  ])('%s → %s', (text, expected) => {
    expect(looksLikeQuestion(text)).toBe(expected);
  });
});

describe('labelled work-call turns (doc §11.3)', () => {
  const punctuated = fixtures.filter((f) => !f.asr);
  const asr = fixtures.filter((f) => f.asr);

  it('has 100 punctuated turns plus 20 ASR-style turns', () => {
    expect(punctuated).toHaveLength(100);
    expect(asr).toHaveLength(20);
  });

  // the stub never answers in time, so every "unsure" becomes a question (doc §6.1 timeout rule)
  async function score(set: Labelled[]) {
    const d = createQuestionDetector({ yesNo: async () => null });
    const wrong: string[] = [];
    for (const f of set) {
      const r = await d.detect(f.text);
      if (r.isQuestion !== f.isQuestion) wrong.push(`${f.isQuestion ? 'missed' : 'false+'}: ${f.text}`);
    }
    return { accuracy: (set.length - wrong.length) / set.length, wrong };
  }

  it('reaches >= 90% with rules + a stub yesNo: punctuated, ASR-style and overall', async () => {
    const p = await score(punctuated);
    const a = await score(asr);
    const all = await score(fixtures);
    const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
    console.info(
      `question detector accuracy: punctuated ${pct(p.accuracy)}, ASR-style ${pct(a.accuracy)}, overall ${pct(all.accuracy)}\n${all.wrong.join('\n')}`,
    );
    expect(p.accuracy).toBeGreaterThanOrEqual(0.9);
    expect(a.accuracy).toBeGreaterThanOrEqual(0.9);
    expect(all.accuracy).toBeGreaterThanOrEqual(0.9);
  });

  it('rules alone (unsure counted as question) also reach >= 90%', () => {
    const correct = fixtures.filter((f) => (classifyQuestion(f.text) !== false) === f.isQuestion).length;
    expect(correct / fixtures.length).toBeGreaterThanOrEqual(0.9);
  });
});
