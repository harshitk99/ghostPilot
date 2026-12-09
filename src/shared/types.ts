// Domain types shared by the engine, the UI stores and the DB layer.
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

export type QuestionSource = 'detected' | 'typed' | 'answer-last' | 'speculative';

export interface Question {
  id: string;
  sessionId: string;
  text: string;
  /** turn that produced it; absent for typed questions */
  turnId?: string;
  source: QuestionSource;
  askedAtMs: number;
}

export interface QaPair {
  question: Question;
  reply: Turn;
  suggestedAnswer?: string;
}

export interface KnowledgeChunk {
  id: number;
  fileId: number;
  fileName: string;
  page: number | null;
  text: string;
  /** bm25 score, lower is better */
  score: number;
}

export interface SourceRef {
  fileName: string;
  page: number | null;
}

export type Verdict = 'good' | 'improve' | 'wrong';

export interface Feedback {
  verdict: Verdict;
  youSaid: string;
  issue: string;
  better: string;
  source: string | null;
}

export interface AnswerTimings {
  /** all values are ms since the question's turn closed (or typed) */
  retrievalMs?: number;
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
  sources: SourceRef[];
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

export interface SessionSummary {
  keyPoints: string[];
  decisions: string[];
  todos: { task: string; owner: string | null }[];
  followUps: { question: string; reason: string }[];
}

export interface IndexedFile {
  id: number;
  path: string;
  name: string;
  hash: string;
  size: number;
  kind: 'pdf' | 'docx' | 'txt' | 'md';
  indexedAt: number;
  chunkCount: number;
}

export type SessionStatus = 'idle' | 'starting' | 'listening' | 'paused' | 'stopping' | 'error';
