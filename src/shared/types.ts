// Domain types shared by the engine and the UI stores.
// Owned by the root coordinator: change only with a note in DECISIONS.md.

/** A = the other people on the call (system audio / loopback). B = the user (mic). */
export type Speaker = 'A' | 'B';

/** One piece of text from the STT provider. Partial segments are replaced by later ones. */
export interface SttSegment {
  speaker: Speaker;
  text: string;
  isFinal: boolean;
  /** provider endpointing fired (Deepgram speech_final): the speaker paused; closes the turn (DECISIONS X1) */
  speechFinal?: boolean;
  /** ms since session start */
  startMs: number;
  endMs: number;
  confidence?: number;
}

/** A closed turn: consecutive final segments of one speaker, closed on UtteranceEnd. */
export interface Turn {
  id: string;
  sessionId: string;
  speaker: Speaker;
  text: string;
  startMs: number;
  endMs: number;
}

export type QuestionSource = 'detected' | 'typed' | 'answer-last' | 'speculative' | 'screen';

export interface Question {
  id: string;
  sessionId: string;
  text: string;
  /** turn that produced it; absent for typed questions */
  turnId?: string;
  source: QuestionSource;
  askedAtMs: number;
  /** the rules weren't sure: the model may reply SKIP, and then no card is shown (X6) */
  maybe?: boolean;
  /** the end of a longer spoken problem: work through all of it (X7) */
  long?: boolean;
  /** id of the earlier question this is a fuller version of (X7) */
  replaces?: string;
  /** text read from the user's monitor (X8); `text` is then only a label */
  screen?: string;
}

export interface QaPair {
  question: Question;
  reply: Turn;
  suggestedAnswer?: string;
}

export type Verdict = 'good' | 'improve' | 'wrong';

export interface Feedback {
  verdict: Verdict;
  youSaid: string;
  issue: string;
  better: string;
}

export interface AnswerTimings {
  /** all values are ms since the question's turn closed (or typed) */
  firstTokenMs?: number;
  doneMs?: number;
  provider?: string;
  model?: string;
  speculative?: boolean;
}

export type CardStatus = 'pending' | 'streaming' | 'done' | 'error' | 'cancelled';

export interface SuggestionCard {
  questionId: string;
  question: string;
  text: string;
  status: CardStatus;
  timings: AnswerTimings;
  error?: string;
}

export interface FeedbackCard {
  questionId: string;
  question: string;
  reply: string;
  feedback: Feedback;
  createdAtMs: number;
}

export type SessionStatus = 'idle' | 'starting' | 'listening' | 'paused' | 'stopping' | 'error';
