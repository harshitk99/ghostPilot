// Copilot (engine-copilot): answer flow, speculative start and feedback behind the Copilot contract.
import type { Feedback, QaPair } from '@/shared/types';
import type { Copilot, CopilotEvents, LlmRouter, TurnManager } from '../contracts';
import { TypedEmitter } from '../emitter';
import { AnswerEngine, type SpeculateOptions, type SpeculationHandle } from './answer';
import { runFeedback } from './feedback';

export { questionSimilarity, SPECULATIVE_MATCH_THRESHOLD, MAX_QUESTION_AGE_MS, type SpeculateOptions, type SpeculationHandle } from './answer';
export * from './prompts';
export * from './screen';

export interface CopilotOptions {
  router: LlmRouter;
  turns: Pick<TurnManager, 'recent' | 'setSuggestedAnswer'>;
  /** clock in the same base as Question.askedAtMs (default Date.now) */
  now?: () => number;
  features: () => { answerSuggestions: boolean; feedback: boolean };
  genId?: () => string;
}

export interface CopilotInstance extends Copilot {
  /** same as Copilot.speculate, plus the provisional question on the handle */
  speculate(sessionId: string, partial: string, opts?: SpeculateOptions): SpeculationHandle | null;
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
    turns: opts.turns,
    now,
    features: opts.features,
    genId,
    emit,
    log,
  });

  return {
    on: (event, fn) => emitter.on(event, fn),
    answer: (q) => engine.answer(q),
    speculate: (sessionId, partial, opts) => engine.speculate(sessionId, partial, opts),
    dismiss: (questionId) => engine.dismiss(questionId),
    async feedback(pair: QaPair): Promise<Feedback | null> {
      const controller = new AbortController();
      feedbackControllers.add(controller);
      try {
        return await runFeedback(
          { router: opts.router, features: opts.features, emit, log },
          pair,
          controller.signal,
        );
      } finally {
        feedbackControllers.delete(controller);
      }
    },
    cancelAll() {
      engine.cancelAll();
      for (const c of feedbackControllers) c.abort();
      feedbackControllers.clear();
    },
  };
}
