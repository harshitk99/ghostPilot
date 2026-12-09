// Session summary (tech doc §6.4): runs once at session end on the `summary` tier.
import type { Feedback, QaPair, SessionSummary, Turn } from '@/shared/types';
import { SummarySchema } from '@/shared/schemas';
import type { LlmRouter } from '../contracts';
import { questionSimilarity } from './answer';
import { buildSummaryPrompt } from './prompts';

export interface SummaryDeps {
  router: LlmRouter;
  log: (msg: string, data?: Record<string, unknown>) => void;
}

/** SummarySchema without the max(5) on keyPoints: a 6th point should be trimmed, not fail the whole call. */
const LenientSummarySchema = SummarySchema.extend({ keyPoints: SummarySchema.shape.keyPoints.element.array() });

const FOLLOW_UP_MATCH = 0.6;

/** Every pair marked wrong/improve must appear in followUps; add the ones the model left out. */
export function mergeFollowUps(
  followUps: SessionSummary['followUps'],
  pairs: { pair: QaPair; feedback: Feedback | null }[],
): SessionSummary['followUps'] {
  const out = [...followUps];
  for (const { pair, feedback } of pairs) {
    if (!feedback || feedback.verdict === 'good') continue;
    const q = pair.question.text.trim();
    if (out.some((f) => questionSimilarity(f.question, q) >= FOLLOW_UP_MATCH)) continue;
    const reason =
      feedback.issue.trim() ||
      (feedback.verdict === 'wrong' ? 'Your reply may have been wrong; confirm the facts.' : 'Your reply could be more complete.');
    out.push({ question: q, reason });
  }
  return out;
}

export async function runSummary(
  d: SummaryDeps,
  turns: Turn[],
  pairs: { pair: QaPair; feedback: Feedback | null }[],
): Promise<SessionSummary> {
  let base: SessionSummary = { keyPoints: [], decisions: [], todos: [], followUps: [] };
  if (turns.length > 0 || pairs.length > 0) {
    const built = buildSummaryPrompt({ turns, pairs });
    try {
      const res = await d.router.generateObject({
        system: built.system,
        prompt: built.prompt,
        maxOutputTokens: built.maxOutputTokens,
        schema: LenientSummarySchema,
        tier: 'summary',
      });
      base = res.object;
      d.log('summary.done', { ms: res.ms, provider: res.provider, model: res.model, turns: built.turnsUsed });
    } catch (err) {
      // still return the follow-ups we know about
      d.log('summary.failed', { error: err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 200) : String(err) });
    }
  }
  return {
    keyPoints: base.keyPoints.slice(0, 5),
    decisions: base.decisions,
    todos: base.todos,
    followUps: mergeFollowUps(base.followUps, pairs),
  };
}
