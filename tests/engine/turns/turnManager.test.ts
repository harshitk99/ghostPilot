import { describe, expect, it } from 'vitest';
import type { TurnManager, TurnManagerEvents } from '@/engine/contracts';
import { createTurnManager, textSimilarity } from '@/engine/turns/turnManager';
import type { Question, Speaker, SttSegment } from '@/shared/types';

function setup(now?: () => number) {
  let n = 0;
  const tm = createTurnManager({ sessionId: 's1', idGen: () => `t${++n}`, ...(now ? { now } : {}) });
  const partials: TurnManagerEvents['partial'][] = [];
  const endpoints: TurnManagerEvents['endpoint'][] = [];
  const closed: TurnManagerEvents['turnClosed'][] = [];
  const pairs: TurnManagerEvents['qaPair'][] = [];
  tm.on('partial', (p) => partials.push(p));
  tm.on('endpoint', (p) => endpoints.push(p));
  tm.on('turnClosed', (t) => closed.push(t));
  tm.on('qaPair', (p) => pairs.push(p));
  return { tm, partials, endpoints, closed, pairs };
}

const seg = (speaker: Speaker, text: string, startMs: number, endMs: number, isFinal = true, speechFinal?: boolean): SttSegment => ({
  speaker,
  text,
  isFinal,
  startMs,
  endMs,
  ...(speechFinal === undefined ? {} : { speechFinal }),
});

const question = (id: string, askedAtMs: number, text = 'What is the ETA for the fix?'): Question => ({
  id,
  sessionId: 's1',
  text,
  source: 'detected',
  askedAtMs,
});

/** one complete turn: a speech_final final, then UtteranceEnd */
function say(tm: TurnManager, speaker: Speaker, text: string, start: number, end: number) {
  tm.ingest(seg(speaker, text, start, end, true, true));
  tm.utteranceEnd(speaker, end);
}

describe('turnManager', () => {
  it('joins finals per speaker, shows final + interim as partial, closes on utteranceEnd', () => {
    const h = setup();
    h.tm.ingest(seg('A', 'so what', 0, 400, false));
    h.tm.ingest(seg('A', 'So what is', 0, 600, true, false));
    h.tm.ingest(seg('B', 'yeah', 500, 700, false));
    h.tm.ingest(seg('A', 'the ETA', 600, 900, false));
    expect(h.partials.filter((p) => p.speaker === 'A').map((p) => p.text)).toEqual(['so what', 'So what is', 'So what is the ETA']);
    h.tm.ingest(seg('A', 'the ETA on this?', 600, 1100, true, false));
    expect(h.closed).toHaveLength(0);
    h.tm.utteranceEnd('A', 1100);
    expect(h.closed).toEqual([{ id: 't1', sessionId: 's1', speaker: 'A', text: 'So what is the ETA on this?', startMs: 0, endMs: 1100 }]);
    expect(h.partials.at(-1)).toEqual({ speaker: 'A', text: '' });
    expect(h.tm.lastTurn('A')?.id).toBe('t1');
    expect(h.tm.lastTurn('B')).toBeUndefined();
    // B's pending partial is untouched by A's close
    say(h.tm, 'B', 'yeah sure', 500, 900);
    expect(h.tm.lastTurn('B')?.text).toBe('yeah sure');
  });

  it('speech_final emits endpoint with the text so far but keeps the turn open', () => {
    const h = setup();
    h.tm.ingest(seg('A', 'Can you share the deck', 0, 1000, true, false));
    h.tm.ingest(seg('A', 'by EOD?', 1000, 1500, true, true));
    expect(h.endpoints).toEqual([{ speaker: 'A', text: 'Can you share the deck by EOD?', atMs: 1500 }]);
    expect(h.closed).toHaveLength(0);
    // speaker continues after a 300 ms pause: same turn
    h.tm.ingest(seg('A', 'And the notes too.', 1800, 2600, true, true));
    expect(h.endpoints.at(-1)?.text).toBe('Can you share the deck by EOD? And the notes too.');
    h.tm.utteranceEnd('A', 2600);
    expect(h.closed.map((t) => t.text)).toEqual(['Can you share the deck by EOD? And the notes too.']);
    h.tm.utteranceEnd('A', 3600);
    expect(h.closed).toHaveLength(1);
  });

  it('an empty speech_final final emits endpoint for the pending text', () => {
    const h = setup();
    h.tm.ingest(seg('B', 'I will send it today', 0, 1000, true, false));
    h.tm.ingest(seg('B', '', 1000, 1300, true, true));
    expect(h.endpoints).toEqual([{ speaker: 'B', text: 'I will send it today', atMs: 1300 }]);
    expect(h.closed).toHaveLength(0);
    // nothing pending → no endpoint
    h.tm.utteranceEnd('B', 1300);
    h.tm.ingest(seg('B', '', 2000, 2300, true, true));
    expect(h.endpoints).toHaveLength(1);
  });

  it('ignores a stale utteranceEnd that predates the open turn', () => {
    const h = setup();
    h.tm.ingest(seg('A', 'Who owns the release notes', 5_000, 6_500, true, false));
    h.tm.utteranceEnd('A', 4_200); // late event for earlier speech
    expect(h.closed).toHaveLength(0);
    h.tm.utteranceEnd('A', 6_500);
    expect(h.closed.map((t) => t.text)).toEqual(['Who owns the release notes']);
    // stale event with only an interim pending
    h.tm.ingest(seg('A', 'and also', 8_000, 8_400, false));
    h.tm.utteranceEnd('A', 7_000);
    expect(h.partials.at(-1)?.text).toBe('and also');
  });

  it('recent(windowMs) returns turns ending inside the window, oldest first', () => {
    let now = 0;
    const h = setup(() => now);
    say(h.tm, 'A', 'first turn here', 0, 1000);
    say(h.tm, 'B', 'second turn here', 30_000, 31_000);
    say(h.tm, 'A', 'third turn here', 100_000, 101_000);
    now = 150_000;
    expect(h.tm.recent(120_000).map((t) => t.text)).toEqual(['second turn here', 'third turn here']);
    expect(h.tm.recent(60_000).map((t) => t.text)).toEqual(['third turn here']);
    expect(h.tm.recent(10_000)).toEqual([]);
  });

  it('recent() defaults to the latest segment time when no clock is given', () => {
    const h = setup();
    say(h.tm, 'A', 'old one', 0, 1000);
    say(h.tm, 'A', 'new one', 200_000, 201_000);
    expect(h.tm.recent(120_000).map((t) => t.text)).toEqual(['new one']);
  });

  it('pairs a B turn with an A question asked in the previous 60 s', () => {
    const h = setup();
    h.tm.registerQuestion(question('q1', 10_000), 'Friday EOD');
    say(h.tm, 'B', 'We should have it by Friday.', 12_000, 14_000);
    expect(h.pairs).toHaveLength(1);
    expect(h.pairs[0]).toMatchObject({ question: { id: 'q1' }, reply: { text: 'We should have it by Friday.' }, suggestedAnswer: 'Friday EOD' });
    // one pair per question
    say(h.tm, 'B', 'And also the docs by Monday.', 20_000, 22_000);
    expect(h.pairs).toHaveLength(1);
  });

  it('uses setSuggestedAnswer and pairs the most recent open question', () => {
    const h = setup();
    h.tm.registerQuestion(question('q1', 10_000));
    h.tm.registerQuestion(question('q2', 20_000, 'Who owns the release notes?'));
    h.tm.setSuggestedAnswer('q2', 'Priya owns them');
    say(h.tm, 'B', 'Priya is writing the release notes.', 21_000, 23_000);
    expect(h.pairs.map((p) => [p.question.id, p.suggestedAnswer])).toEqual([['q2', 'Priya owns them']]);
    // q1 was superseded, not paired later
    say(h.tm, 'B', 'Anything else I can help with?', 25_000, 26_000);
    expect(h.pairs).toHaveLength(1);
  });

  it('does not pair after 60 s, before the question, or for very short replies', () => {
    const h = setup();
    h.tm.registerQuestion(question('q1', 10_000));
    say(h.tm, 'B', 'Okay.', 11_000, 11_500);
    say(h.tm, 'B', 'That was before you even asked it.', 2_000, 5_000);
    expect(h.pairs).toHaveLength(0);
    say(h.tm, 'B', 'Sorry I was on mute, it is done.', 70_001, 72_000);
    expect(h.pairs).toHaveLength(0);

    const g = setup();
    g.tm.registerQuestion(question('q1', 10_000));
    say(g.tm, 'B', 'Sorry I was on mute, it is done.', 70_000, 72_000);
    expect(g.pairs).toHaveLength(1);
  });

  it('A turns never create pairs', () => {
    const h = setup();
    h.tm.registerQuestion(question('q1', 10_000));
    say(h.tm, 'A', 'Also when is the demo?', 11_000, 12_000);
    expect(h.pairs).toHaveLength(0);
  });

  it('race: B mic partial of A speech arrives before A final → A wins, B copy removed', () => {
    const h = setup();
    h.tm.ingest(seg('B', 'what is the ETA for', 10_100, 11_000, false));
    h.tm.ingest(seg('A', 'What is the ETA for the payment fix?', 10_000, 12_000, true, true));
    expect(h.endpoints).toEqual([{ speaker: 'A', text: 'What is the ETA for the payment fix?', atMs: 12_000 }]);
    expect(h.partials.filter((p) => p.speaker === 'B').at(-1)).toEqual({ speaker: 'B', text: '' });
    // B's final copy of the same speech arrives later: dropped
    h.tm.ingest(seg('B', 'What is the ETA for the payment fix?', 10_100, 12_100, true, true));
    h.tm.utteranceEnd('A', 12_000);
    h.tm.utteranceEnd('B', 12_100);
    expect(h.closed.map((t) => [t.speaker, t.text])).toEqual([['A', 'What is the ETA for the payment fix?']]);
    expect(h.endpoints.filter((e) => e.speaker === 'B')).toHaveLength(0);
  });

  it('B final copy pending before A final → removed from B turn, A kept', () => {
    const h = setup();
    h.tm.ingest(seg('B', 'Okay so', 9_000, 9_400, true, false));
    h.tm.ingest(seg('B', 'we will deploy the fix on friday evening', 5_300, 7_200, true, false));
    h.tm.ingest(seg('A', 'We will deploy the fix on Friday evening.', 5_000, 7_000, true, true));
    expect(h.partials.filter((p) => p.speaker === 'B').at(-1)?.text).toBe('Okay so');
    h.tm.utteranceEnd('A', 7_000);
    h.tm.utteranceEnd('B', 9_400);
    expect(h.closed.map((t) => [t.speaker, t.text])).toEqual([
      ['A', 'We will deploy the fix on Friday evening.'],
      ['B', 'Okay so'],
    ]);
  });

  it('drops an A segment only when it matches closed B speech (B leaking into loopback)', () => {
    const h = setup();
    say(h.tm, 'B', 'We will deploy the fix on Friday evening.', 5_000, 7_000);
    h.tm.ingest(seg('A', 'we will deploy the fix on friday evening', 5_300, 7_200, true, true));
    h.tm.ingest(seg('A', 'We will deploy the fix', 5_200, 6_400, false));
    h.tm.utteranceEnd('A', 7_200);
    expect(h.closed.map((t) => t.speaker)).toEqual(['B']);
    expect(h.partials.filter((p) => p.speaker === 'A' && p.text)).toHaveLength(0);
    expect(h.endpoints.filter((e) => e.speaker === 'A')).toHaveLength(0);
  });

  it('drops B segments that echo an A segment within 1 s (no headphones)', () => {
    const h = setup();
    h.tm.ingest(seg('A', 'Can you tell me the ETA for the payment fix?', 10_000, 12_500, true, true));
    h.tm.ingest(seg('B', 'can you tell me the eta for the', 10_250, 12_000, false));
    h.tm.ingest(seg('B', 'Can you tell me the ETA for the payment fix?', 10_250, 12_700, true, true));
    h.tm.utteranceEnd('B', 12_700);
    h.tm.utteranceEnd('A', 12_500);
    expect(h.closed.map((t) => t.speaker)).toEqual(['A']);
    expect(h.partials.filter((p) => p.speaker === 'B' && p.text)).toHaveLength(0);
    // B's real reply right after is kept
    say(h.tm, 'B', 'It should be out by Friday evening.', 13_200, 15_000);
    expect(h.closed.map((t) => [t.speaker, t.text])).toEqual([
      ['A', 'Can you tell me the ETA for the payment fix?'],
      ['B', 'It should be out by Friday evening.'],
    ]);
  });

  it('keeps segments that match the other side outside the 1 s window or differ', () => {
    const h = setup();
    h.tm.ingest(seg('B', 'We will deploy the fix on Friday evening.', 5_000, 7_000, true, false));
    say(h.tm, 'A', 'We will deploy the fix on Friday evening?', 9_000, 11_000);
    say(h.tm, 'A', 'Why not deploy it on Thursday instead?', 5_200, 7_000);
    expect(h.closed.filter((t) => t.speaker === 'A').map((t) => t.text)).toEqual([
      'We will deploy the fix on Friday evening?',
      'Why not deploy it on Thursday instead?',
    ]);
    // B repeating A's words 3 s later is not an echo
    say(h.tm, 'B', 'Why not deploy it on Thursday instead?', 10_000, 12_000);
    expect(h.closed.filter((t) => t.speaker === 'B')).toHaveLength(1);
  });

  it('a B partial matching an A final is cleared, the A turn is kept', () => {
    const h = setup();
    h.tm.ingest(seg('B', 'the numbers look good this quarter', 1_000, 3_000, false));
    say(h.tm, 'A', 'The numbers look good this quarter.', 1_400, 3_300);
    h.tm.utteranceEnd('B', 3_300);
    expect(h.closed.map((t) => t.speaker)).toEqual(['A']);
  });

  it('orders finals by startMs when a takeover stream delivers out of order', () => {
    const h = setup();
    // Deepgram's first final (later speech) arrives before Groq's last final (earlier speech)
    h.tm.ingest(seg('A', 'by end of day?', 3_000, 3_800, true, false));
    h.tm.ingest(seg('A', 'Can you send the deck', 1_000, 2_900, true, false));
    h.tm.ingest(seg('A', 'and the notes', 3_000, 3_600, true, false)); // tie: stays after the earlier arrival
    h.tm.utteranceEnd('A', 3_800);
    expect(h.closed).toEqual([
      { id: 't1', sessionId: 's1', speaker: 'A', text: 'Can you send the deck by end of day? and the notes', startMs: 1_000, endMs: 3_800 },
    ]);
  });

  it('textSimilarity scores near-identical text high and different text low', () => {
    expect(textSimilarity('We will ship it, Friday!', 'we will ship it friday')).toBe(1);
    expect(textSimilarity('We will ship it Friday', 'Can you ship it Monday')).toBeLessThan(0.5);
    expect(textSimilarity('', 'x')).toBe(0);
  });

  it('reset() clears turns, pending text, echo history and questions', () => {
    const h = setup();
    h.tm.ingest(seg('A', 'pending words here now', 0, 500, true, false));
    say(h.tm, 'A', 'a closed turn', 0, 500);
    h.tm.registerQuestion(question('q1', 1_000));
    h.tm.reset();
    expect(h.tm.recent(1e9)).toEqual([]);
    say(h.tm, 'B', 'pending words here now', 0, 500); // not an echo after reset
    say(h.tm, 'A', 'fresh start', 0, 500);
    expect(h.closed.slice(-2).map((t) => t.text)).toEqual(['pending words here now', 'fresh start']);
    say(h.tm, 'B', 'This reply has no question now.', 2_000, 3_000);
    expect(h.pairs).toHaveLength(0);
  });
});
