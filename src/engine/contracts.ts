// Interfaces between engine modules. Each builder implements its side against these,
// and session.ts (root coordinator) wires concrete implementations together.
// Rule: engine modules never import @tauri-apps/* directly except through injected deps
// (fetch, db executor, native wrappers) so every module is unit-testable in Node.

import type {
  Feedback,
  IndexedFile,
  KnowledgeChunk,
  QaPair,
  Question,
  SessionSummary,
  SourceRef,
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

export type QuestionDecision = { isQuestion: true; via: 'rule' | 'llm' | 'timeout' } | { isQuestion: false; via: 'rule' | 'llm' };

export interface QuestionDetector {
  /** rules only, synchronous: true | false | 'unsure' */
  classify(text: string): boolean | 'unsure';
  /** rules, then fast LLM yes/no with 300 ms timeout when unsure */
  detect(text: string, signal?: AbortSignal): Promise<QuestionDecision>;
  /** speculative-start heuristic on partial text */
  looksLikeQuestion(partial: string): boolean;
}

/* ---------- LLM (engine-copilot) ---------- */
export interface StreamTextRequest {
  system: string;
  prompt: string;
  maxOutputTokens?: number;
  signal?: AbortSignal;
  /** default 'live' */
  tier?: 'live' | 'summary';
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
  /** one-word yes/no classification for the question detector */
  yesNo(prompt: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean | null>;
  /** open TLS connections early */
  warmUp(): Promise<void>;
}

export interface LlmRouterOptions {
  live: ModelRef;
  fallback: ModelRef;
  summary: ModelRef;
  firstTokenTimeoutMs: number;
  getKey: (provider: ProviderId) => Promise<string | null>;
  /** plugin-http fetch in the app, global fetch in tests */
  fetch: typeof globalThis.fetch;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

/* ---------- Knowledge + DB (engine-knowledge) ---------- */
export interface KnowledgeService {
  search(question: string, limit?: number): Promise<KnowledgeChunk[]>;
  indexFile(path: string): Promise<IndexedFile>;
  removeFile(fileId: number): Promise<void>;
  listFiles(): Promise<IndexedFile[]>;
}

/** Minimal SQL executor so the DB layer can run on plugin-sql (app) or better-sqlite/sql.js (tests). */
export interface SqlExecutor {
  execute(sql: string, params?: unknown[]): Promise<{ rowsAffected: number; lastInsertId?: number }>;
  select<T>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Repo {
  createSession(id: string, startedAt: number): Promise<void>;
  endSession(id: string, endedAt: number, summary: SessionSummary | null): Promise<void>;
  saveTurn(t: Turn): Promise<void>;
  saveQuestion(q: Question): Promise<void>;
  saveAnswer(a: { questionId: string; text: string; sources: SourceRef[]; provider: string; model: string; firstTokenMs: number | null; totalMs: number | null }): Promise<void>;
  saveFeedback(f: { questionId: string; replyTurnId: string; feedback: Feedback }): Promise<void>;
  listSessions(limit?: number): Promise<{ id: string; startedAt: number; endedAt: number | null; title: string | null; summary: SessionSummary | null }[]>;
  sessionDetail(id: string): Promise<{ turns: Turn[]; questions: Question[]; feedback: (Feedback & { questionId: string })[] }>;
  deleteAll(): Promise<void>;
}

/* ---------- Copilot (engine-copilot) ---------- */
export interface CopilotEvents extends Record<string, unknown> {
  answerStart: { question: Question; speculative: boolean };
  answerToken: { questionId: string; text: string };
  answerDone: { questionId: string; text: string; sources: SourceRef[]; timings: import('@/shared/types').AnswerTimings };
  answerError: { questionId: string; message: string };
  answerCancelled: { questionId: string };
  feedback: { pair: QaPair; feedback: Feedback };
  log: { msg: string; data?: Record<string, unknown> };
}

export interface Copilot extends Emitter<CopilotEvents> {
  /** answer flow §5.1; queues, drops questions older than 30 s, one answer per question */
  answer(q: Question): void;
  /** speculative start on partial text; returns a handle to confirm or cancel when the turn closes */
  speculate(sessionId: string, partial: string): { confirm(finalText: string): boolean; cancel(): void } | null;
  /** feedback flow §5.2 */
  feedback(pair: QaPair): Promise<Feedback | null>;
  summary(turns: Turn[], pairs: { pair: QaPair; feedback: Feedback | null }[]): Promise<SessionSummary>;
  cancelAll(): void;
}
