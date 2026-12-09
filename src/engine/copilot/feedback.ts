// Feedback flow (tech doc §5.2, §6.3): A's question + B's reply -> FeedbackSchema object -> FeedbackCard.
import type { Feedback, QaPair } from '@/shared/types';
import { FeedbackSchema } from '@/shared/schemas';
import type { CopilotEvents, KnowledgeService, LlmRouter, Repo } from '../contracts';
import { buildFeedbackPrompt, FEEDBACK_FIELD_MAX_WORDS, limitWords, MAX_CHUNKS } from './prompts';

export interface FeedbackDeps {
  router: LlmRouter;
  knowledge: Pick<KnowledgeService, 'search'>;
  repo?: Partial<Repo>;
  features: () => { answerSuggestions: boolean; feedback: boolean };
  emit: <K extends keyof CopilotEvents>(event: K, payload: CopilotEvents[K]) => void;
  log: (msg: string, data?: Record<string, unknown>) => void;
}

/** Enforce the field limits on model output (≤ 35 words; issue/better empty when good). */
export function normalizeFeedback(f: Feedback): Feedback {
  const good = f.verdict === 'good';
  const source = f.source?.trim() ? f.source.trim() : null;
  return {
    verdict: f.verdict,
    youSaid: limitWords(f.youSaid, FEEDBACK_FIELD_MAX_WORDS),
    issue: good ? '' : limitWords(f.issue, FEEDBACK_FIELD_MAX_WORDS),
    better: good ? '' : limitWords(f.better, FEEDBACK_FIELD_MAX_WORDS),
    source: source && source.toLowerCase() !== 'null' ? source : null,
  };
}

export async function runFeedback(d: FeedbackDeps, pair: QaPair, signal?: AbortSignal): Promise<Feedback | null> {
  if (!d.features().feedback) return null;
  const questionId = pair.question.id;
  let chunks: Awaited<ReturnType<FeedbackDeps['knowledge']['search']>> = [];
  try {
    chunks = await d.knowledge.search(pair.question.text, MAX_CHUNKS);
  } catch (err) {
    d.log('feedback.retrieval_failed', { questionId, error: String(err) });
  }
  const built = buildFeedbackPrompt({
    question: pair.question.text,
    reply: pair.reply.text,
    suggested: pair.suggestedAnswer,
    chunks,
  });

  let feedback: Feedback;
  try {
    const res = await d.router.generateObject({
      system: built.system,
      prompt: built.prompt,
      maxOutputTokens: built.maxOutputTokens,
      schema: FeedbackSchema,
      tier: 'live',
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
  if (d.repo?.saveFeedback) {
    d.repo.saveFeedback({ questionId, replyTurnId: pair.reply.id, feedback }).catch((err: unknown) => {
      d.log('feedback.persist_failed', { questionId, error: String(err) });
    });
  }
  return feedback;
}
