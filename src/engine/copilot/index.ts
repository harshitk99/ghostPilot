// Copilot (engine-copilot): answer flow, speculative start, feedback and summary behind the Copilot contract.
import type { Feedback, QaPair, SessionSummary, Turn } from '@/shared/types';
import type { Copilot, CopilotEvents, KnowledgeService, LlmRouter, Repo, TurnManager } from '../contracts';
import { TypedEmitter } from '../emitter';
import { AnswerEngine, type SpeculationHandle } from './answer';
import { runFeedback } from './feedback';
import { runSummary } from './summary';

export { questionSimilarity, SPECULATIVE_MATCH_THRESHOLD, MAX_QUESTION_AGE_MS, type SpeculationHandle } from './answer';
export * from './prompts';

export interface CopilotOptions {
  router: LlmRouter;
  knowledge: Pick<KnowledgeService, 'search'>;
  turns: Pick<TurnManager, 'recent' | 'setSuggestedAnswer'>;
  /** persistence is best effort: errors are logged, never thrown */
  repo?: Partial<Repo>;
  /** clock in the same base as Question.askedAtMs (default Date.now) */
  now?: () => number;
  features: () => { answerSuggestions: boolean; feedback: boolean };
  genId?: () => string;
}

export interface CopilotInstance extends Copilot {
  /** same as Copilot.speculate, plus the provisional question on the handle */
  speculate(sessionId: string, partial: string): SpeculationHandle | null;
}

export function createCopilot(opts: CopilotOptions): CopilotInstance {
  const emitter = new TypedEmitter<CopilotEvents>();
  const emit = <K extends keyof CopilotEvents>(event: K, payload: CopilotEvents[K]) => emitter.emit(event, payload);
  const log = (msg: string, data?: Record<string, unknown>) => emitter.emit('log', { msg, data });
  const now = opts.now ?? (() => Date.now());
  const genId = opts.genId ?? (() => crypto.randomUUID());
  const feedbackControllers = new Set<AbortController>();

  const engine = new AnswerEngine({
    router: opts.router,
    knowledge: opts.knowledge,
    turns: opts.turns,
    repo: opts.repo,
    now,
    features: opts.features,
    genId,
    emit,
    log,
  });

  return {
    on: (event, fn) => emitter.on(event, fn),
    answer: (q) => engine.answer(q),
    speculate: (sessionId, partial) => engine.speculate(sessionId, partial),
    async feedback(pair: QaPair): Promise<Feedback | null> {
      const controller = new AbortController();
      feedbackControllers.add(controller);
      try {
        return await runFeedback(
          { router: opts.router, knowledge: opts.knowledge, repo: opts.repo, features: opts.features, emit, log },
          pair,
          controller.signal,
        );
      } finally {
        feedbackControllers.delete(controller);
      }
    },
    summary: (turns: Turn[], pairs: { pair: QaPair; feedback: Feedback | null }[]): Promise<SessionSummary> =>
      runSummary({ router: opts.router, log }, turns, pairs),
    cancelAll() {
      engine.cancelAll();
      for (const c of feedbackControllers) c.abort();
      feedbackControllers.clear();
    },
  };
}
