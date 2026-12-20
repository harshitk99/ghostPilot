// Answer flow (tech doc §5.1, §5.4): streamText -> answerStart/answerToken/answerDone.
// One answer in flight; new questions queue; questions older than 30 s are dropped; one answer per question id.
// Speculative start: run early on partial text, keep it if the final text is essentially the same question.
// Speculative runs have their own slot, so a new question is drafted while the previous answer still streams (X6).
import type { AnswerTimings, Question } from '@/shared/types';
import type { CopilotEvents, LlmRouter, TurnManager } from '../contracts';
import { buildScreenPrompt } from './screen';
import { buildAnswerPrompt, isSkip, MAX_EARLIER, maybeSkip, TRANSCRIPT_WINDOW_MS } from './prompts';

export const MAX_QUESTION_AGE_MS = 30_000;
/**
 * Speculative runs are kept when the final question shares ≥ 80% of its words with the partial text.
 * Measure: multiset word overlap / max(word count of either), after lower-casing and stripping punctuation.
 * So a partial missing the last 2 of 10 words still matches; "what is the" vs a 9-word final question does not.
 */
export const SPECULATIVE_MATCH_THRESHOLD = 0.8;
/** code and multi-step answers think longer before the first word */
const SLOW_FIRST_TOKEN_TIMEOUT_MS = 8000;
/** a confirmed speculative run absorbs an answer() call for the same question within this window */
const ABSORB_WINDOW_MS = MAX_QUESTION_AGE_MS;

export function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[^\p{L}\p{M}\p{N}' ]+/gu, ' ')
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

/** words that may differ without changing the question */
const FILLER = new Set(
  'a an the so and okay ok um uh hmm please right then now yeah yes well also just na yaar haan toh accha achha'.split(' '),
);
const CRITICAL =
  /\d|^(zero|one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|fifty|hundred|thousand|double|half|not|no|without|except|only|instead|never|nahi|nahin|mat|bina|नहीं|बिना|मत)$/;

/** Is an answer to `a` still right for `b`? Similar overall, at most one real word apart, and no number or "not". */
export function sameQuestion(a: string, b: string): boolean {
  if (questionSimilarity(a, b) < SPECULATIVE_MATCH_THRESHOLD) return false;
  const left = normalizeWords(a);
  const diff: string[] = [];
  for (const w of normalizeWords(b)) {
    const i = left.indexOf(w);
    if (i === -1) diff.push(w);
    else left.splice(i, 1);
  }
  const real = (ws: string[]) => ws.filter((w) => !FILLER.has(w));
  return ![...left, ...diff].some((w) => CRITICAL.test(w)) && real(left).length <= 1 && real(diff).length <= 1;
}

export interface SpeculationHandle {
  /** true: the run continues as the answer to `finalText`. false: it was cancelled; ask again with answer(). */
  confirm(finalText: string): boolean;
  cancel(): void;
  /** the model already said there is no question in (essentially) this text: don't ask again */
  skipped(finalText: string): boolean;
  /** the provisional question the run answers (id used in answerStart / answerToken / answerDone) */
  readonly question: Question;
}

export type SpeculateOptions = Pick<Question, 'maybe' | 'long' | 'replaces'>;

export interface AnswerEngineDeps {
  router: LlmRouter;
  turns: Pick<TurnManager, 'recent' | 'setSuggestedAnswer'>;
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
  /** the model replied SKIP */
  skipped: boolean;
  /** answerStart was emitted (held back for `maybe` questions until real text arrives) */
  announced: boolean;
  /** other question ids this run answers (absorbed duplicates) */
  aliases: string[];
  result: { text: string; timings: AnswerTimings } | null;
}

export class AnswerEngine {
  private queue: Question[] = [];
  private current: Run | null = null;
  private speculative: Run | null = null;
  /** ids queued, running or answered: one answer per question */
  private seen = new Set<string>();
  /** every run still streaming, including confirmed speculative ones */
  private active = new Set<Run>();
  /** finished questions and answers of this session (memory only) */
  private earlier: { id: string; question: string; answer: string }[] = [];

  constructor(private readonly d: AnswerEngineDeps) {}

  answer(q: Question): void {
    // the screen hotkey is an explicit request: it works with automatic suggestions off
    if (!this.d.features().answerSuggestions && q.screen === undefined) return;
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
   * Called while a question window is open, so possibly several times with growing text.
   * An unconfirmed speculative run whose question matches the new text (same overlap rule as confirm) is kept and a
   * handle bound to it is returned; otherwise it is cancelled and a fresh run starts. Returns null only when the
   * feature is off or the text is empty.
   */
  speculate(sessionId: string, partial: string, opts: SpeculateOptions = {}): SpeculationHandle | null {
    if (!this.d.features().answerSuggestions || !partial.trim()) return null;
    const prev = this.speculative;
    if (prev && !prev.confirmed) {
      if ((this.usable(prev) || prev.skipped) && sameQuestion(prev.question.text, partial)) {
        return this.handle(prev);
      }
      this.cancelRun(prev);
    }
    const question: Question = {
      id: this.d.genId(),
      sessionId,
      text: partial.trim(),
      source: 'speculative',
      askedAtMs: this.d.now(),
      ...opts,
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
        if (!sameQuestion(run.question.text, finalText)) {
          this.d.log('answer.speculative_mismatch', { questionId: question.id, similarity: round2(sim) });
          this.cancelRun(run);
          return false;
        }
        run.confirmed = true;
        run.confirmedAt = this.d.now();
        run.question.text = finalText.trim();
        if (run.announced) this.d.emit('questionUpdated', { questionId: question.id, text: run.question.text });
        this.d.log('answer.speculative_confirmed', { questionId: question.id, similarity: round2(sim) });
        if (run.finished && run.result) this.commit(run);
        return true;
      },
      cancel: () => this.cancelRun(run),
      skipped: (finalText: string) =>
        run.skipped && sameQuestion(run.question.text, finalText),
    };
  }

  /** not cancelled and not failed (still running, or finished with a result) */
  private usable(run: Run): boolean {
    return !run.cancelled && !run.failed && (!run.finished || run.result !== null);
  }

  /** A fuller question replaces this one: stop or hide its answer and forget it. */
  dismiss(questionId: string): void {
    this.queue = this.queue.filter((q) => q.id !== questionId);
    this.earlier = this.earlier.filter((e) => e.id !== questionId);
    const run = [...this.active].find((r) => r.question.id === questionId);
    if (run) this.cancelRun(run);
    else this.d.emit('answerCancelled', { questionId });
  }

  cancelAll(): void {
    this.queue = [];
    if (this.speculative) this.cancelRun(this.speculative);
    for (const run of [...this.active]) this.cancelRun(run);
  }

  /* ---------- internals ---------- */

  private isStale(q: Question): boolean {
    return this.d.now() - q.askedAtMs > MAX_QUESTION_AGE_MS;
  }

  /** a confirmed speculative run already answers this question */
  private absorb(q: Question): boolean {
    if (q.screen !== undefined) return false; // its text is only a label
    const s = this.speculative;
    if (!s || !s.confirmed || !this.usable(s) || s.confirmedAt === null) return false;
    if (this.d.now() - s.confirmedAt > ABSORB_WINDOW_MS) return false;
    if (!sameQuestion(s.question.text, q.text)) return false;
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
      skipped: false,
      announced: false,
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
    if (!run.speculative) this.current = run;
    this.active.add(run);
    void this.execute(run).finally(() => {
      run.finished = true;
      this.active.delete(run);
      if (this.current === run) this.current = null;
      this.pump();
    });
  }

  /** Abort, report, and free the slot right away (a hung request must not block the queue). */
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

  private announce(run: Run): void {
    if (run.announced) return;
    run.announced = true;
    this.d.emit('answerStart', { question: run.question, speculative: run.speculative });
  }

  /** ms since the question's turn closed: askedAtMs, or confirm time for speculative runs */
  private rel(run: Run, t: number): number {
    const base = run.speculative ? (run.confirmedAt ?? run.startedAt) : run.question.askedAtMs;
    return Math.max(0, Math.round(t - base));
  }

  private async execute(run: Run): Promise<void> {
    const q = run.question;
    const signal = run.controller.signal;
    if (!q.maybe) this.announce(run);
    let firstTokenAt = 0;
    try {
      const transcript = this.d.turns.recent(TRANSCRIPT_WINDOW_MS);
      const earlier = this.earlier.filter((e) => e.id !== q.replaces);
      const built =
        q.screen !== undefined
          ? buildScreenPrompt({ screen: q.screen, transcript, earlier })
          : buildAnswerPrompt({ question: q.text, transcript, earlier, maybe: q.maybe, long: q.long });
      this.d.emit('prompt', { questionId: q.id, system: built.system, prompt: built.prompt });
      const res = await this.d.router.streamText({
        system: built.system,
        prompt: built.prompt,
        maxOutputTokens: built.maxOutputTokens,
        signal,
        think: built.think,
        ...(built.code || built.think || q.screen !== undefined ? { minFirstTokenTimeoutMs: SLOW_FIRST_TOKEN_TIMEOUT_MS } : {}),
      });
      firstTokenAt = this.d.now();
      let text = '';
      for await (const tok of res.textStream) {
        if (signal.aborted) break;
        text += tok;
        if (q.maybe && maybeSkip(text)) continue;
        this.announce(run);
        this.d.emit('answerToken', { questionId: q.id, text });
      }
      if (signal.aborted) throw new AbortedRun();
      if (q.maybe && isSkip(text)) {
        run.skipped = true;
        run.cancelled = true;
        this.d.log('answer.skipped', { questionId: q.id });
        return;
      }
      this.announce(run);

      const doneAt = this.d.now();
      run.result = {
        text: text.trim(),
        timings: {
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
      if (!run.confirmed) {
        // a failed draft is asked again when the window closes; only that attempt may show an error
        this.d.emit('answerCancelled', { questionId: q.id });
        return;
      }
      this.announce(run);
      this.d.emit('answerError', { questionId: q.id, message });
    }
  }

  /** hand the finished, confirmed answer to the turn manager */
  private commit(run: Run): void {
    const r = run.result;
    if (!r) return;
    const q = run.question;
    this.earlier = [...this.earlier, { id: q.id, question: q.text, answer: r.text }].slice(-MAX_EARLIER);
    for (const id of [q.id, ...run.aliases]) {
      try {
        this.d.turns.setSuggestedAnswer(id, r.text);
      } catch (err) {
        this.d.log('answer.set_suggested_failed', { questionId: id, error: String(err) });
      }
    }
  }
}

class AbortedRun extends Error {
  constructor() {
    super('aborted');
    this.name = 'AbortError';
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;
