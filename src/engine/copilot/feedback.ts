// Feedback flow (tech doc §5.2, §6.3): A's question + B's reply -> FeedbackSchema object -> FeedbackCard.
import type { Feedback, QaPair } from '@/shared/types';
import { FeedbackSchema } from '@/shared/schemas';
import type { CopilotEvents, LlmRouter } from '../contracts';
import { buildFeedbackPrompt, FEEDBACK_FIELD_MAX_WORDS, limitWords } from './prompts';

export interface FeedbackDeps {
  router: LlmRouter;
  features: () => { answerSuggestions: boolean; feedback: boolean };
  emit: <K extends keyof CopilotEvents>(event: K, payload: CopilotEvents[K]) => void;
  log: (msg: string, data?: Record<string, unknown>) => void;
}

/** Enforce the field limits on model output (≤ 35 words; issue/better empty when good). */
export function normalizeFeedback(f: Feedback): Feedback {
  const good = f.verdict === 'good';
  return {
    verdict: f.verdict,
    youSaid: limitWords(f.youSaid, FEEDBACK_FIELD_MAX_WORDS),
    issue: good ? '' : limitWords(f.issue, FEEDBACK_FIELD_MAX_WORDS),
    better: good ? '' : limitWords(f.better, FEEDBACK_FIELD_MAX_WORDS),
  };
}

export async function runFeedback(d: FeedbackDeps, pair: QaPair, signal?: AbortSignal): Promise<Feedback | null> {
  if (!d.features().feedback) return null;
  const questionId = pair.question.id;
  const built = buildFeedbackPrompt({
    question: pair.question.text,
    reply: pair.reply.text,
    suggested: pair.suggestedAnswer,
  });

  let feedback: Feedback;
  try {
    const res = await d.router.generateObject({
      system: built.system,
      prompt: built.prompt,
      maxOutputTokens: built.maxOutputTokens,
      schema: FeedbackSchema,
      signal,
    });
    feedback = normalizeFeedback(res.object);
    d.log('feedback.done', { questionId, verdict: feedback.verdict, ms: res.ms, provider: res.provider, model: res.model });
  } catch (err) {
    // parse failure or provider failure: no card, just a log line (doc §6.3)
    d.log('feedback.failed', { questionId, error: err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 200) : String(err) });
    return null;
  }

  d.emit('feedback', { pair, feedback });
  return feedback;
}
