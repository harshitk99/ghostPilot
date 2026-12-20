// Interfaces between engine modules. Each builder implements its side against these,
// and session.ts (root coordinator) wires concrete implementations together.
// Rule: engine modules never import @tauri-apps/* directly except through injected deps
// (fetch, native wrappers) so every module is unit-testable in Node.

import type {
  Feedback,
  QaPair,
  Question,
  Speaker,
  SttSegment,
  Turn,
} from '@/shared/types';
import type { ModelRef, ProviderId } from '@/shared/schemas';

/* ---------- small typed event emitter used by every module ---------- */
export type Listener<T> = (payload: T) => void;
export interface Emitter<E extends Record<string, unknown>> {
  on<K extends keyof E>(event: K, fn: Listener<E[K]>): () => void;
}

/* ---------- STT (engine-stt) ---------- */
export interface SttStreamEvents extends Record<string, unknown> {
  segment: SttSegment;
  /** Deepgram UtteranceEnd (or provider equivalent): the speaker stopped talking */
  utteranceEnd: { speaker: Speaker; lastWordEndMs: number };
  status: { speaker: Speaker; state: 'connecting' | 'open' | 'reconnecting' | 'closed' | 'fallback'; detail?: string };
  error: { speaker: Speaker; message: string };
}

export interface SttStream extends Emitter<SttStreamEvents> {
  readonly speaker: Speaker;
  connect(): Promise<void>;
  /** 16 kHz mono Int16 PCM */
  send(pcm: ArrayBuffer): void;
  close(): Promise<void>;
}

export interface SttOptions {
  speaker: Speaker;
  language: string;
  model: string;
  endpointingMs: number;
  utteranceEndMs: number;
  getKey: () => Promise<string | null>;
  /** injectable for tests */
  WebSocketImpl?: typeof WebSocket;
}

/* ---------- Turns (engine-stt) ---------- */
export interface TurnManagerEvents extends Record<string, unknown> {
  partial: { speaker: Speaker; text: string };
  /** provider endpointing (speech_final): the speaker paused but the turn stays open until UtteranceEnd.
   *  `text` = the open turn's text so far. Used to start question detection + speculative answers early (X1). */
  endpoint: { speaker: Speaker; text: string; atMs: number };
  turnClosed: Turn;
  /** a segment that passed echo suppression (interim and final) */
  heard: SttSegment;
  /** a B turn closed within 60 s of an A question -> feedback */
  qaPair: QaPair;
}

export interface TurnManager extends Emitter<TurnManagerEvents> {
  ingest(seg: SttSegment): void;
  utteranceEnd(speaker: Speaker, atMs: number): void;
  /** register a question so a later B turn can be paired with it */
  registerQuestion(q: Question, suggestedAnswer?: string): void;
  setSuggestedAnswer(questionId: string, text: string): void;
  /** rolling transcript, oldest first, limited to the last `windowMs` */
  recent(windowMs: number): Turn[];
  lastTurn(speaker: Speaker): Turn | undefined;
  reset(): void;
}

export interface QuestionDetector {
  /** instant rules: true | false | 'unsure' (the answer model decides, see Question.maybe) */
  classify(text: string): boolean | 'unsure';
}

export interface QuestionWindowEvents extends Record<string, unknown> {
  /** text of the open window so far: start thinking. `pause`: A went silent */
  draft: { text: string; pause: boolean; continues: boolean; cut: boolean };
  /** the window ended; later speech may be a different question */
  close: {
    text: string;
    endMs: number;
    /** A went on from the previous window without a real break */
    continues: boolean;
    /** the previous window ended in the middle of a sentence */
    cut: boolean;
    /** this window ended in the middle of a sentence; the rest comes in the next one */
    unfinished: boolean;
  };
}

/* ---------- LLM (engine-copilot) ---------- */
export interface StreamTextRequest {
  system: string;
  prompt: string;
  maxOutputTokens?: number;
  signal?: AbortSignal;
  /** wait at least this long for the first token (code answers think longer) */
  minFirstTokenTimeoutMs?: number;
  /** multi-step problem: let the model reason more before it answers */
  think?: boolean;
}

export interface LlmStreamResult {
  textStream: AsyncIterable<string>;
  provider: ProviderId;
  model: string;
  /** resolves once the first token arrived (ms from request start) */
  firstTokenMs: Promise<number>;
}

export interface LlmRouter {
  streamText(req: StreamTextRequest): Promise<LlmStreamResult>;
  /** structured output validated against a zod schema */
  generateObject<T>(req: StreamTextRequest & { schema: import('zod').ZodType<T> }): Promise<{ object: T; provider: ProviderId; model: string; ms: number }>;
  /** open TLS connections early */
  warmUp(): Promise<void>;
}

export interface LlmRouterOptions {
  live: ModelRef;
  fallback: ModelRef;
  firstTokenTimeoutMs: number;
  getKey: (provider: ProviderId) => Promise<string | null>;
  /** plugin-http fetch in the app, global fetch in tests */
  fetch: typeof globalThis.fetch;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

/* ---------- Copilot (engine-copilot) ---------- */
export interface CopilotEvents extends Record<string, unknown> {
  answerStart: { question: Question; speculative: boolean };
  /** a speculative question got its final text */
  questionUpdated: { questionId: string; text: string };
  /** exactly what is sent to the model (for the in-memory Activity panel; never log it) */
  prompt: { questionId: string; system: string; prompt: string };
  answerToken: { questionId: string; text: string };
  answerDone: { questionId: string; text: string; timings: import('@/shared/types').AnswerTimings };
  answerError: { questionId: string; message: string };
  answerCancelled: { questionId: string };
  feedback: { pair: QaPair; feedback: Feedback };
  log: { msg: string; data?: Record<string, unknown> };
}

export interface Copilot extends Emitter<CopilotEvents> {
  /** answer flow §5.1; queues, drops questions older than 30 s, one answer per question */
  answer(q: Question): void;
  /** speculative start on partial text; returns a handle to confirm or cancel when the turn closes */
  speculate(sessionId: string, partial: string, opts?: Pick<Question, 'maybe' | 'long' | 'replaces'>): { confirm(finalText: string): boolean; cancel(): void } | null;
  /** feedback flow §5.2 */
  feedback(pair: QaPair): Promise<Feedback | null>;
  /** hide an answer that a fuller question replaces, and forget it */
  dismiss(questionId: string): void;
  cancelAll(): void;
}
