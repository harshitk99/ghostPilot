// Answer flow (tech doc §5.1, §5.4): retrieval -> streamText -> answerStart/answerToken/answerDone.
// One answer in flight; new questions queue; questions older than 30 s are dropped; one answer per question id.
// Speculative start: run early on partial text, keep it if the final text is essentially the same question.
import type { AnswerTimings, Question } from '@/shared/types';
import type { CopilotEvents, KnowledgeService, LlmRouter, Repo, TurnManager } from '../contracts';
import { buildAnswerPrompt, MAX_CHUNKS, TRANSCRIPT_WINDOW_MS } from './prompts';

export const MAX_QUESTION_AGE_MS = 30_000;
/**
 * Speculative runs are kept when the final question shares ≥ 80% of its words with the partial text.
 * Measure: multiset word overlap / max(word count of either), after lower-casing and stripping punctuation.
 * So a partial missing the last 2 of 10 words still matches; "what is the" vs a 9-word final question does not.
 */
export const SPECULATIVE_MATCH_THRESHOLD = 0.8;
/** a confirmed speculative run absorbs an answer() call for the same question within this window */
const ABSORB_WINDOW_MS = MAX_QUESTION_AGE_MS;

export function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[^\p{L}\p{N}' ]+/gu, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^'+|'+$/g, ''))
    .filter(Boolean);
}

/** 0..1 word overlap (see SPECULATIVE_MATCH_THRESHOLD). */
export function questionSimilarity(a: string, b: string): number {
  const A = normalizeWords(a);
  const B = normalizeWords(b);
  if (A.length === 0 || B.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const w of A) counts.set(w, (counts.get(w) ?? 0) + 1);
  let shared = 0;
  for (const w of B) {
    const n = counts.get(w) ?? 0;
    if (n > 0) {
      shared++;
      counts.set(w, n - 1);
    }
  }
  return shared / Math.max(A.length, B.length);
}

export interface SpeculationHandle {
  /** true: the run continues as the answer to `finalText`. false: it was cancelled; ask again with answer(). */
  confirm(finalText: string): boolean;
  cancel(): void;
  /** the provisional question the run answers (id used in answerStart / answerToken / answerDone) */
  readonly question: Question;
}

export interface AnswerEngineDeps {
  router: LlmRouter;
  knowledge: Pick<KnowledgeService, 'search'>;
  turns: Pick<TurnManager, 'recent' | 'setSuggestedAnswer'>;
  repo?: Partial<Repo>;
  /** must use the same clock as Question.askedAtMs */
  now: () => number;
  features: () => { answerSuggestions: boolean; feedback: boolean };
  genId: () => string;
  emit: <K extends keyof CopilotEvents>(event: K, payload: CopilotEvents[K]) => void;
  log: (msg: string, data?: Record<string, unknown>) => void;
}

interface Run {
  question: Question;
  speculative: boolean;
  confirmed: boolean;
  confirmedAt: number | null;
  controller: AbortController;
  startedAt: number;
  finished: boolean;
  cancelled: boolean;
  /** ended with answerError */
  failed: boolean;
  /** other question ids this run answers (absorbed duplicates) */
  aliases: string[];
  result: { text: string; sources: import('@/shared/types').SourceRef[]; timings: AnswerTimings } | null;
}

export class AnswerEngine {
  private queue: Question[] = [];
  private current: Run | null = null;
  private speculative: Run | null = null;
  /** ids queued, running or answered: one answer per question */
  private seen = new Set<string>();

  constructor(private readonly d: AnswerEngineDeps) {}

  answer(q: Question): void {
    if (!this.d.features().answerSuggestions) return;
    if (this.seen.has(q.id)) {
      this.d.log('answer.duplicate', { questionId: q.id });
      return;
    }
    this.seen.add(q.id);
    if (this.isStale(q)) {
      this.d.log('answer.dropped_stale', { questionId: q.id, ageMs: Math.round(this.d.now() - q.askedAtMs) });
      return;
    }
    if (this.absorb(q)) return;
    this.queue.push(q);
    this.pump();
  }

  /**
   * Called on every endpoint (speech_final pause) of an open A turn, so possibly several times with growing text.
   * An unconfirmed speculative run whose question matches the new text (same overlap rule as confirm) is kept and a
   * handle bound to it is returned; otherwise it is cancelled and a fresh run starts. Returns null only when the
   * feature is off, the text is empty, or a real (or confirmed) answer is in flight.
   */
  speculate(sessionId: string, partial: string): SpeculationHandle | null {
    if (!this.d.features().answerSuggestions || !partial.trim()) return null;
    const prev = this.speculative;
    if (prev && !prev.confirmed) {
      if (this.usable(prev) && questionSimilarity(prev.question.text, partial) >= SPECULATIVE_MATCH_THRESHOLD) {
        return this.handle(prev);
      }
      this.cancelRun(prev);
    }
    if (this.current) return null; // a real or confirmed answer is in flight: don't compete with it
    const question: Question = {
      id: this.d.genId(),
      sessionId,
      text: partial.trim(),
      source: 'speculative',
      askedAtMs: this.d.now(),
    };
    this.seen.add(question.id);
    const run = this.newRun(question, true);
    this.speculative = run;
    this.start(run);
    return this.handle(run);
  }

  private handle(run: Run): SpeculationHandle {
    const question = run.question;
    return {
      question,
      confirm: (finalText: string) => {
        // a cancelled or failed run can't answer anything: the caller must ask again with answer()
        if (!this.usable(run)) return false;
        if (run.confirmed) return true;
        const sim = questionSimilarity(run.question.text, finalText);
        if (sim < SPECULATIVE_MATCH_THRESHOLD) {
          this.d.log('answer.speculative_mismatch', { questionId: question.id, similarity: round2(sim) });
          this.cancelRun(run);
          return false;
        }
        run.confirmed = true;
        run.confirmedAt = this.d.now();
        run.question.text = finalText.trim();
        this.d.log('answer.speculative_confirmed', { questionId: question.id, similarity: round2(sim) });
        if (run.finished && run.result) this.commit(run);
        return true;
      },
      cancel: () => this.cancelRun(run),
    };
  }

  /** not cancelled and not failed (still running, or finished with a result) */
  private usable(run: Run): boolean {
    return !run.cancelled && !run.failed && (!run.finished || run.result !== null);
  }

  cancelAll(): void {
    this.queue = [];
    if (this.speculative) this.cancelRun(this.speculative);
    if (this.current) this.cancelRun(this.current);
  }

  /* ---------- internals ---------- */

  private isStale(q: Question): boolean {
    return this.d.now() - q.askedAtMs > MAX_QUESTION_AGE_MS;
  }

  /** a confirmed speculative run already answers this question */
  private absorb(q: Question): boolean {
    const s = this.speculative;
    if (!s || !s.confirmed || !this.usable(s) || s.confirmedAt === null) return false;
    if (this.d.now() - s.confirmedAt > ABSORB_WINDOW_MS) return false;
    if (questionSimilarity(s.question.text, q.text) < SPECULATIVE_MATCH_THRESHOLD) return false;
    s.aliases.push(q.id);
    this.d.log('answer.absorbed', { questionId: q.id, by: s.question.id });
    if (s.finished && s.result) this.d.turns.setSuggestedAnswer(q.id, s.result.text);
    return true;
  }

  private newRun(question: Question, speculative: boolean): Run {
    return {
      question,
      speculative,
      confirmed: !speculative,
      confirmedAt: null,
      controller: new AbortController(),
      startedAt: this.d.now(),
      finished: false,
      cancelled: false,
      failed: false,
      aliases: [],
      result: null,
    };
  }

  private pump(): void {
    while (!this.current && this.queue.length > 0) {
      const q = this.queue.shift()!;
      if (this.isStale(q)) {
        this.d.log('answer.dropped_stale', { questionId: q.id, ageMs: Math.round(this.d.now() - q.askedAtMs) });
        continue;
      }
      if (this.absorb(q)) continue;
      this.start(this.newRun(q, false));
    }
  }

  private start(run: Run): void {
    this.current = run;
    void this.execute(run).finally(() => {
      run.finished = true;
      if (this.current === run) this.current = null;
      this.pump();
    });
  }

  /** Abort, report, and free the slot right away (a hung retrieval must not block the queue). */
  private cancelRun(run: Run): void {
    if (run.cancelled || run.failed) return;
    run.cancelled = true;
    run.controller.abort();
    if (this.speculative === run) this.speculative = null;
    this.d.emit('answerCancelled', { questionId: run.question.id });
    if (this.current === run) {
      this.current = null;
      this.pump();
    }
  }

  /** ms since the question's turn closed: askedAtMs, or confirm time for speculative runs */
  private rel(run: Run, t: number): number {
    const base = run.speculative ? (run.confirmedAt ?? run.startedAt) : run.question.askedAtMs;
    return Math.max(0, Math.round(t - base));
  }

  private async execute(run: Run): Promise<void> {
    const q = run.question;
    const signal = run.controller.signal;
    this.d.emit('answerStart', { question: q, speculative: run.speculative });
    let retrievalAt = 0;
    let firstTokenAt = 0;
    try {
      let chunks: Awaited<ReturnType<AnswerEngineDeps['knowledge']['search']>> = [];
      try {
        chunks = await this.d.knowledge.search(q.text, MAX_CHUNKS);
      } catch (err) {
        this.d.log('answer.retrieval_failed', { questionId: q.id, error: String(err) });
      }
      retrievalAt = this.d.now();
      if (signal.aborted) throw new AbortedRun();

      const built = buildAnswerPrompt({
        question: q.text,
        transcript: this.d.turns.recent(TRANSCRIPT_WINDOW_MS),
        chunks,
      });
      const res = await this.d.router.streamText({
        system: built.system,
        prompt: built.prompt,
        maxOutputTokens: built.maxOutputTokens,
        signal,
        tier: 'live',
      });
      firstTokenAt = this.d.now();
      let text = '';
      for await (const tok of res.textStream) {
        if (signal.aborted) break;
        text += tok;
        this.d.emit('answerToken', { questionId: q.id, text });
      }
      if (signal.aborted) throw new AbortedRun();

      const doneAt = this.d.now();
      run.result = {
        text: text.trim(),
        sources: built.sources,
        timings: {
          retrievalMs: this.rel(run, retrievalAt),
          firstTokenMs: this.rel(run, firstTokenAt),
          doneMs: this.rel(run, doneAt),
          provider: res.provider,
          model: res.model,
          speculative: run.speculative,
        },
      };
      this.d.emit('answerDone', { questionId: q.id, ...run.result });
      this.d.log('answer.timings', {
        questionId: q.id,
        ...run.result.timings,
        promptTokens: built.estTokens,
        chunks: built.chunksUsed,
        turns: built.turnsUsed,
      });
      run.finished = true;
      if (run.confirmed) this.commit(run);
    } catch (err) {
      if (signal.aborted || err instanceof AbortedRun || (err instanceof Error && err.name === 'AbortError')) {
        if (!run.cancelled) {
          run.cancelled = true;
          if (this.speculative === run) this.speculative = null;
          this.d.emit('answerCancelled', { questionId: q.id });
        }
        return;
      }
      run.failed = true;
      if (this.speculative === run) this.speculative = null;
      const message = err instanceof Error ? err.message : String(err);
      this.d.log('answer.error', { questionId: q.id, error: message });
      this.d.emit('answerError', { questionId: q.id, message });
    }
  }

  /** hand the finished, confirmed answer to the turn manager and the DB */
  private commit(run: Run): void {
    const r = run.result;
    if (!r) return;
    const q = run.question;
    for (const id of [q.id, ...run.aliases]) {
      try {
        this.d.turns.setSuggestedAnswer(id, r.text);
      } catch (err) {
        this.d.log('answer.set_suggested_failed', { questionId: id, error: String(err) });
      }
    }
    const repo = this.d.repo;
    if (!repo?.saveAnswer) return;
    void (async () => {
      try {
        // the session never saw the provisional speculative question, so it is saved here
        if (run.speculative && repo.saveQuestion) await repo.saveQuestion(q);
        await repo.saveAnswer!({
          questionId: q.id,
          text: r.text,
          sources: r.sources,
          provider: r.timings.provider ?? '',
          model: r.timings.model ?? '',
          firstTokenMs: r.timings.firstTokenMs ?? null,
          totalMs: r.timings.doneMs ?? null,
        });
      } catch (err) {
        this.d.log('answer.persist_failed', { questionId: q.id, error: String(err) });
      }
    })();
  }
}

class AbortedRun extends Error {
  constructor() {
    super('aborted');
    this.name = 'AbortError';
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;
