// TurnManager: joins final STT segments per speaker into turns, emits live partial text,
// closes a turn only on UtteranceEnd and reports speech_final as an `endpoint` event (DECISIONS.md X1),
// keeps a rolling transcript, pairs B replies with recent A questions (§5.2) and drops segments
// that echo the other speaker within 1 s; A (loopback) wins over B's mic copy (§13).

import type { QaPair, Question, Speaker, SttSegment, Turn } from '@/shared/types';
import type { TurnManager, TurnManagerEvents } from '../contracts';
import { TypedEmitter } from '../emitter';

export const QA_WINDOW_MS = 60_000;
export const ECHO_WINDOW_MS = 1_000;
export const ECHO_SIMILARITY = 0.8;
const MAX_TURNS = 1000;
const HISTORY_MS = 10_000;

export interface TurnManagerOptions {
  sessionId: string;
  /** current time in session ms; defaults to the latest segment end seen */
  now?: () => number;
  idGen?: () => string;
  /** B replies shorter than this many words are not paired (e.g. "Yeah.", "Hmm") — default 3 */
  minReplyWords?: number;
}

interface Pending {
  finals: SttSegment[];
  interim: string;
  interimStartMs: number | null;
  /** the segment behind `interim` (for echo matching) */
  interimSeg: SttSegment | null;
}

const emptyPending = (): Pending => ({ finals: [], interim: '', interimStartMs: null, interimSeg: null });

interface RegisteredQuestion {
  q: Question;
  suggested?: string;
  done: boolean;
}

export function normalizeText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Dice coefficient over word bigrams (falls back to unigrams for very short text). 0..1 */
export function textSimilarity(a: string, b: string): number {
  return overlap(a, b).dice;
}

/** true when `a` is very likely the same speech as `b` (close match, or a >= 4-word fragment of it) */
export function isEchoText(a: string, b: string): boolean {
  const o = overlap(a, b);
  return o.dice >= ECHO_SIMILARITY || (o.minWords >= 4 && o.containment >= 0.9);
}

function overlap(a: string, b: string): { dice: number; containment: number; minWords: number } {
  const wa = normalizeText(a).split(' ').filter(Boolean);
  const wb = normalizeText(b).split(' ').filter(Boolean);
  if (wa.length === 0 || wb.length === 0) return { dice: 0, containment: 0, minWords: 0 };
  const n = wa.length >= 3 && wb.length >= 3 ? 2 : 1;
  const grams = (w: string[]) => {
    const m = new Map<string, number>();
    for (let i = 0; i + n <= w.length; i++) {
      const g = w.slice(i, i + n).join(' ');
      m.set(g, (m.get(g) ?? 0) + 1);
    }
    return m;
  };
  const ga = grams(wa);
  const gb = grams(wb);
  let inter = 0;
  let ta = 0;
  let tb = 0;
  for (const v of ga.values()) ta += v;
  for (const v of gb.values()) tb += v;
  for (const [g, v] of ga) inter += Math.min(v, gb.get(g) ?? 0);
  return { dice: (2 * inter) / (ta + tb), containment: inter / Math.min(ta, tb), minWords: Math.min(wa.length, wb.length) };
}

const wordCount = (s: string) => normalizeText(s).split(' ').filter(Boolean).length;

export function createTurnManager(opts: TurnManagerOptions): TurnManager {
  const emitter = new TypedEmitter<TurnManagerEvents>();
  let counter = 0;
  const idGen =
    opts.idGen ??
    (() => (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `${opts.sessionId}-t${++counter}`));
  const minReplyWords = opts.minReplyWords ?? 3;

  let pending: Record<Speaker, Pending> = { A: emptyPending(), B: emptyPending() };
  let turns: Turn[] = [];
  let questions: RegisteredQuestion[] = [];
  /** per speaker: recent accepted finals and the latest accepted partial, for echo suppression */
  let history: Record<Speaker, SttSegment[]> = { A: [], B: [] };
  let lastPartial: Record<Speaker, SttSegment | null> = { A: null, B: null };
  let latestMs = 0;

  const now = () => (opts.now ? opts.now() : latestMs);

  const joined = (p: Pending) => p.finals.map((s) => s.text.trim()).filter(Boolean).join(' ');

  const emitPartial = (speaker: Speaker) => {
    const p = pending[speaker];
    const text = [joined(p), p.interim.trim()].filter(Boolean).join(' ');
    emitter.emit('partial', { speaker, text });
  };

  const echoOf = (seg: SttSegment, o: SttSegment): boolean => {
    const near =
      Math.abs(seg.startMs - o.startMs) <= ECHO_WINDOW_MS ||
      (seg.startMs <= o.endMs + ECHO_WINDOW_MS && o.startMs <= seg.endMs + ECHO_WINDOW_MS && Math.abs(seg.endMs - o.endMs) <= ECHO_WINDOW_MS);
    return near && isEchoText(seg.text, o.text);
  };

  /** B segment repeating recent A speech (speakers → mic): drop it */
  const bIsEchoOfA = (seg: SttSegment): boolean => {
    const partial = lastPartial.A;
    const candidates = partial ? [...history.A, partial] : history.A;
    return candidates.some((o) => echoOf(seg, o));
  };

  /**
   * A (loopback) is the source signal and wins: remove B text in B's open turn that matches this A segment
   * (the mic hearing the speakers, possibly transcribed before A's own copy arrived). B turns close only on
   * UtteranceEnd (>= 1 s), so the echo is still pending. Returns 'drop' only when the A segment matches B
   * finals and nothing was removed for it, i.e. real B speech leaking into the loopback.
   */
  const reconcileA = (seg: SttSegment): 'keep' | 'drop' => {
    const pb = pending.B;
    let removed = false;
    const keptFinals = pb.finals.filter((f) => !echoOf(seg, f));
    if (keptFinals.length !== pb.finals.length) {
      pb.finals = keptFinals;
      removed = true;
    }
    if (pb.interimSeg && echoOf(seg, pb.interimSeg)) {
      pb.interim = '';
      pb.interimStartMs = null;
      pb.interimSeg = null;
      removed = true;
    }
    if (lastPartial.B && echoOf(seg, lastPartial.B)) {
      lastPartial.B = null;
      removed = true;
    }
    if (removed) {
      history.B = history.B.filter((h) => !echoOf(seg, h));
      emitPartial('B');
      return 'keep';
    }
    return history.B.some((h) => echoOf(seg, h)) ? 'drop' : 'keep';
  };

  const remember = (seg: SttSegment, text: string) => {
    const sp = seg.speaker;
    if (seg.isFinal) {
      if (text) history[sp].push(seg);
      lastPartial[sp] = null;
      const cutoff = seg.endMs - HISTORY_MS;
      history[sp] = history[sp].filter((h) => h.endMs >= cutoff);
    } else if (text) {
      lastPartial[sp] = seg;
    }
  };

  const pair = (reply: Turn) => {
    if (wordCount(reply.text) < minReplyWords) return;
    let best: RegisteredQuestion | undefined;
    for (const rq of questions) {
      if (rq.done) continue;
      if (rq.q.askedAtMs > reply.endMs) continue;
      if (reply.startMs - rq.q.askedAtMs > QA_WINDOW_MS) continue;
      if (!best || rq.q.askedAtMs >= best.q.askedAtMs) best = rq;
    }
    if (!best) return;
    // one pair per question; older open questions are superseded by the newer one
    for (const rq of questions) if (rq.q.askedAtMs <= best.q.askedAtMs) rq.done = true;
    const qa: QaPair = { question: best.q, reply };
    if (best.suggested !== undefined) qa.suggestedAnswer = best.suggested;
    emitter.emit('qaPair', qa);
  };

  const closeTurn = (speaker: Speaker) => {
    const p = pending[speaker];
    const text = joined(p);
    const first = p.finals[0];
    const last = p.finals[p.finals.length - 1];
    pending[speaker] = emptyPending();
    if (!text || !first || !last) {
      if (p.interim) emitter.emit('partial', { speaker, text: '' });
      return;
    }
    const turn: Turn = {
      id: idGen(),
      sessionId: opts.sessionId,
      speaker,
      text,
      startMs: first.startMs,
      endMs: p.finals.reduce((m, f) => Math.max(m, f.endMs), last.endMs),
    };
    turns.push(turn);
    if (turns.length > MAX_TURNS) turns = turns.slice(-MAX_TURNS);
    emitter.emit('partial', { speaker, text: '' });
    emitter.emit('turnClosed', turn);
    if (speaker === 'B') pair(turn);
  };

  return {
    on: emitter.on.bind(emitter),

    ingest(seg: SttSegment) {
      latestMs = Math.max(latestMs, seg.endMs);
      const text = seg.text.trim();
      // echo suppression (§13): A (loopback) wins; B copies of A speech are removed or dropped
      if (text) {
        if (seg.speaker === 'B' ? bIsEchoOfA(seg) : reconcileA(seg) === 'drop') return;
      }
      remember(seg, text);

      const p = pending[seg.speaker];
      if (seg.isFinal) {
        if (text) {
          // sorted by startMs, stable on ties: a takeover stream's first final can beat the old stream's last one
          let i = p.finals.length;
          while (i > 0 && (p.finals[i - 1] as SttSegment).startMs > seg.startMs) i--;
          p.finals.splice(i, 0, { ...seg, text });
        }
        p.interim = '';
        p.interimStartMs = null;
        p.interimSeg = null;
        emitPartial(seg.speaker);
        // endpointing (speech_final): report the pause; the turn stays open until UtteranceEnd (X1)
        const sofar = joined(p);
        if (seg.speechFinal && sofar) emitter.emit('endpoint', { speaker: seg.speaker, text: sofar, atMs: seg.endMs });
      } else {
        p.interim = text;
        p.interimStartMs = text ? seg.startMs : null;
        p.interimSeg = text ? seg : null;
        emitPartial(seg.speaker);
      }
      // last: a listener may close the turn, which must already hold this segment
      emitter.emit('heard', seg);
    },

    utteranceEnd(speaker: Speaker, atMs: number) {
      latestMs = Math.max(latestMs, atMs);
      const p = pending[speaker];
      const first = p.finals[0];
      // stale UtteranceEnd: it refers to speech before the open turn started
      if (first) {
        if (first.startMs > atMs) return;
      } else if (p.interimStartMs !== null && p.interimStartMs > atMs) {
        return;
      }
      closeTurn(speaker);
    },

    registerQuestion(q: Question, suggestedAnswer?: string) {
      if (questions.some((r) => r.q.id === q.id)) return;
      const rq: RegisteredQuestion = { q, done: false };
      if (suggestedAnswer !== undefined) rq.suggested = suggestedAnswer;
      questions.push(rq);
      const cutoff = q.askedAtMs - 5 * QA_WINDOW_MS;
      questions = questions.filter((r) => r.q.askedAtMs >= cutoff);
    },

    setSuggestedAnswer(questionId: string, text: string) {
      const rq = questions.find((r) => r.q.id === questionId);
      if (rq) rq.suggested = text;
    },

    recent(windowMs: number) {
      const from = now() - windowMs;
      return turns.filter((t) => t.endMs >= from);
    },

    lastTurn(speaker: Speaker) {
      for (let i = turns.length - 1; i >= 0; i--) {
        const t = turns[i] as Turn;
        if (t.speaker === speaker) return t;
      }
      return undefined;
    },

    reset() {
      pending = { A: emptyPending(), B: emptyPending() };
      turns = [];
      questions = [];
      history = { A: [], B: [] };
      lastPartial = { A: null, B: null };
      latestMs = 0;
    },
  };
}
