import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQuestionWindow } from '@/engine/turns/questionWindow';

function setup() {
  const w = createQuestionWindow({ windowMs: 5000, maxMs: 9000 });
  const drafts: string[] = [];
  const closed: string[] = [];
  w.on('draft', ({ text }) => drafts.push(text));
  w.on('close', ({ text }) => closed.push(text));
  let t = 0;
  const seg = (text: string, isFinal: boolean, speechFinal = isFinal) =>
    w.ingest({ speaker: 'A', text, isFinal, speechFinal, startMs: t, endMs: t + 900 });
  return {
    w,
    drafts,
    closed,
    interim: (text: string) => seg(text, false),
    /** a final; the next segment starts later */
    final: (text: string, speechFinal = true) => {
      seg(text, true, speechFinal);
      t += 1000;
    },
  };
}

describe('QuestionWindow', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('drafts before the window ends and closes after 5 s', () => {
    const t = setup();
    t.final('What is a hash map?');
    expect(t.drafts).toEqual(['What is a hash map?']);
    vi.advanceTimersByTime(4999);
    expect(t.closed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(t.closed).toEqual(['What is a hash map?']);
  });

  it('joins everything said inside the window into one question; later speech is a new one', () => {
    const t = setup();
    t.final('Write code');
    vi.advanceTimersByTime(2000);
    t.final('to reverse a linked list.');
    expect(t.drafts.at(-1)).toBe('Write code to reverse a linked list.');
    vi.advanceTimersByTime(3000);
    t.final('And what about trees?');
    vi.advanceTimersByTime(5000);
    expect(t.closed).toEqual(['Write code to reverse a linked list.', 'And what about trees?']);
  });

  it('drafts from interim text halfway when no final has arrived', () => {
    const t = setup();
    t.interim('can you tell me how');
    expect(t.drafts).toEqual([]);
    vi.advanceTimersByTime(2500);
    expect(t.drafts).toEqual(['can you tell me how']);
  });

  it('lets a sentence finish after 5 s', () => {
    const t = setup();
    t.final('Can you explain', false);
    t.interim('how the cache');
    vi.advanceTimersByTime(5500);
    expect(t.closed).toEqual([]);
    t.final('how the cache works?');
    expect(t.closed).toEqual(['Can you explain how the cache works?']);
  });

  it('nonstop speech: closes the finished part and loses no words', () => {
    const w = createQuestionWindow({ windowMs: 5000, maxMs: 9000 });
    const closed: { text: string; continues: boolean; cut: boolean }[] = [];
    w.on('close', ({ text, continues, cut }) => closed.push({ text, continues, cut }));
    const seg = (text: string, isFinal: boolean, startMs: number, endMs: number) =>
      w.ingest({ speaker: 'A', text, isFinal, speechFinal: false, startMs, endMs });
    seg('we start with 200 tickets', true, 0, 4000);
    vi.advanceTimersByTime(4000);
    seg('and then we close', false, 4000, 8500);
    vi.advanceTimersByTime(5000);
    expect(closed).toEqual([{ text: 'we start with 200 tickets', continues: false, cut: false }]);
    seg('and then we close 35 a day.', true, 4000, 9500);
    vi.advanceTimersByTime(5000);
    expect(closed[1]).toEqual({ text: 'and then we close 35 a day.', continues: true, cut: true });
  });

  it('waits for the first final when there is only interim text', () => {
    const t = setup();
    t.interim('and then we went on and on');
    vi.advanceTimersByTime(9500);
    expect(t.closed).toEqual([]);
    t.final('and then we went on and on and on', false);
    expect(t.closed).toEqual(['and then we went on and on and on']);
  });

  it('a long gap or B speaking breaks the connection to the previous window', () => {
    const w = createQuestionWindow({ windowMs: 5000 });
    const seen: boolean[] = [];
    w.on('close', ({ continues }) => seen.push(continues));
    const say = (startMs: number) => {
      w.ingest({ speaker: 'A', text: 'Some words here.', isFinal: true, speechFinal: true, startMs, endMs: startMs + 4000 });
      vi.advanceTimersByTime(5000);
    };
    say(0);
    say(5000);
    say(20_000);
    w.flush();
    say(25_000);
    expect(seen).toEqual([false, true, false, false]);
  });

  it('B talking over A or echoing A does not cut the question; a real reply closes it', () => {
    const w = createQuestionWindow({ windowMs: 5000 });
    const closed: string[] = [];
    w.on('close', ({ text }) => closed.push(text));
    const seg = (text: string, isFinal: boolean, startMs: number, endMs: number) =>
      w.ingest({ speaker: 'A', text, isFinal, speechFinal: isFinal, startMs, endMs });
    seg('How many tickets are left', true, 0, 2000);
    w.replyStarted(500); // echo of the same words
    seg('if we start', false, 2000, 2800);
    w.replyStarted(2900); // A is still talking
    expect(closed).toEqual([]);
    seg('if we start with 200?', true, 2000, 3500);
    w.replyStarted(3600);
    expect(closed).toEqual(['How many tickets are left if we start with 200?']);
  });

  it('flush closes now, take returns the text without closing, reset drops it', () => {
    const t = setup();
    t.final('What is the plan?');
    t.w.flush();
    expect(t.closed).toEqual(['What is the plan?']);
    t.final('Who owns it?');
    expect(t.w.take()).toBe('Who owns it?');
    t.final('When is it due?');
    t.w.reset();
    vi.advanceTimersByTime(10_000);
    expect(t.closed).toHaveLength(1);
  });

  it('silence drafts again', () => {
    const t = setup();
    t.final('What is the plan?');
    t.w.silence();
    expect(t.drafts).toHaveLength(2);
  });
});
