import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { classifyQuestion } from '@/engine/turns/questionDetector';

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

  it('ignores single words and filler tags', () => {
    expect(classifyQuestion('What?')).toBe(false);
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

describe('short, code and Hinglish turns', () => {
  it.each([
    ['What is recursion', true],
    ['if we cut 15 servers but storage doubles what will the new bill be', 'unsure'],
    ['Calculate the monthly cost', true],
    ['Why Kafka?', 'unsure'],
    ['Write code to reverse a linked list', true],
    ['Tell me the algorithm for binary search', true],
    ['Explain closures', true],
    ['Okay so implement a queue using two stacks', true],
    ['I want you to write a function that merges two arrays', 'unsure'],
    ['deployment ka status kya hai', 'unsure'],
    ['binary search ka code likho', 'unsure'],
    ['ye kaise kaam karta hai', 'unsure'],
    ['मुझे बताओ ये कैसे काम करता है', 'unsure'],
    ['ये कब तक होगा?', true],
    ['haan theek hai kal karte hain', false],
    ['ठीक है कल मिलते हैं', false],
  ])('%s → %s', (text, expected) => {
    expect(classifyQuestion(text)).toBe(expected);
  });
});

describe('labelled work-call turns (doc §11.3)', () => {
  const punctuated = fixtures.filter((f) => !f.asr);
  const asr = fixtures.filter((f) => f.asr);

  it('has 100 punctuated turns plus 20 ASR-style turns', () => {
    expect(punctuated).toHaveLength(100);
    expect(asr).toHaveLength(20);
  });

  // unsure turns go to the model, which can still reply SKIP
  it.each([
    ['punctuated', punctuated],
    ['ASR-style', asr],
  ])('rules (unsure counted as question) reach >= 90%%: %s', (_name, set) => {
    const wrong = set.filter((f) => (classifyQuestion(f.text) !== false) !== f.isQuestion).map((f) => f.text);
    expect(1 - wrong.length / set.length, wrong.join('\n')).toBeGreaterThanOrEqual(0.9);
  });
});
