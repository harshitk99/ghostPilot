// Live feedback eval (tech doc §11.3): 30 labelled question/reply pairs, target ≥ 80% correct verdicts.
// Not part of `pnpm test` (the include glob is *.test.ts). Runs only with GROQ_API_KEY set (GOOGLE_API_KEY optional
// for the fallback):
//   GROQ_API_KEY=... npx vitest run --config tests/engine/copilot/eval.vitest.config.ts
import { describe, expect, it } from 'vitest';
import pairs from '../fixtures/feedback-pairs.json';
import { createLlmRouter } from '@/engine/llm/router';
import { createCopilot } from '@/engine/copilot';
import type { KnowledgeChunk, Verdict } from '@/shared/types';

interface Fixture {
  id: number;
  kind: string;
  expected: Verdict;
  question: string;
  reply: string;
  files: { fileName: string; page: number | null; text: string }[];
}

const GROQ = process.env.GROQ_API_KEY;
const GOOGLE = process.env.GOOGLE_API_KEY ?? process.env.GOOGLE_GENERATIVE_AI_API_KEY;

describe.skipIf(!GROQ)('feedback verdict accuracy (live)', () => {
  it('gets ≥ 80% of verdicts right', { timeout: 180_000 }, async () => {
    const router = createLlmRouter({
      live: { provider: 'groq', model: process.env.EVAL_MODEL ?? 'llama-3.3-70b-versatile' },
      fallback: { provider: 'google', model: 'gemini-flash-latest' },
      summary: { provider: 'google', model: 'gemini-flash-latest' },
      firstTokenTimeoutMs: 3000,
      getKey: async (p) => (p === 'groq' ? (GROQ ?? null) : p === 'google' ? (GOOGLE ?? null) : null),
      fetch: globalThis.fetch,
    });
    let current: Fixture | null = null;
    const copilot = createCopilot({
      router,
      knowledge: {
        search: async () =>
          (current?.files ?? []).map((f, i): KnowledgeChunk => ({ id: i, fileId: i, ...f, score: -1 })),
      },
      turns: { recent: () => [], setSuggestedAnswer: () => {} },
      features: () => ({ answerSuggestions: true, feedback: true }),
    });

    const rows: { id: number; expected: Verdict; got: Verdict | null }[] = [];
    for (const fx of pairs as Fixture[]) {
      current = fx;
      const fb = await copilot.feedback({
        question: { id: `q${fx.id}`, sessionId: 'eval', text: fx.question, source: 'detected', askedAtMs: 0 },
        reply: { id: `r${fx.id}`, sessionId: 'eval', speaker: 'B', text: fx.reply, startMs: 0, endMs: 0 },
      });
      rows.push({ id: fx.id, expected: fx.expected, got: fb?.verdict ?? null });
    }
    const correct = rows.filter((r) => r.got === r.expected).length;
    const misses = rows.filter((r) => r.got !== r.expected);
    console.log(`feedback eval: ${correct}/${rows.length} correct`, misses);
    expect(correct / rows.length).toBeGreaterThanOrEqual(0.8);
  });
});
