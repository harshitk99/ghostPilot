// Controllable fakes for the copilot tests: a router whose streams the test drives token by token.
import { vi } from 'vitest';
import type { KnowledgeService, LlmRouter, LlmStreamResult, StreamTextRequest } from '@/engine/contracts';
import type { KnowledgeChunk, Question, Turn } from '@/shared/types';
import type { ProviderId } from '@/shared/schemas';
import type { ZodType } from 'zod';

const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });

export class ControlledStream {
  private buffer: string[] = [];
  private ended = false;
  private failure: unknown = null;
  private wake: (() => void) | null = null;

  constructor(readonly req: StreamTextRequest) {
    req.signal?.addEventListener('abort', () => this.fail(abortError()), { once: true });
  }
  push(...tokens: string[]) {
    this.buffer.push(...tokens);
    this.poke();
  }
  end() {
    this.ended = true;
    this.poke();
  }
  fail(err: unknown) {
    this.failure = err;
    this.poke();
  }
  private poke() {
    const w = this.wake;
    this.wake = null;
    w?.();
  }
  async *iterate(): AsyncGenerator<string> {
    for (;;) {
      if (this.failure) throw this.failure;
      if (this.buffer.length) {
        yield this.buffer.shift()!;
        continue;
      }
      if (this.ended) return;
      await new Promise<void>((r) => (this.wake = r));
    }
  }
}

export class FakeRouter implements LlmRouter {
  streams: ControlledStream[] = [];
  /** when set, every new stream gets these tokens and ends immediately */
  autoTokens: string[] | null = null;
  streamError: Error | null = null;
  generateObjectMock = vi.fn<(req: StreamTextRequest) => Promise<{ object: unknown; provider: ProviderId; model: string; ms: number }>>();
  generateObject<T>(req: StreamTextRequest & { schema: ZodType<T> }): Promise<{ object: T; provider: ProviderId; model: string; ms: number }> {
    return this.generateObjectMock(req) as Promise<{ object: T; provider: ProviderId; model: string; ms: number }>;
  }
  yesNo = vi.fn(async () => null);
  warmUp = vi.fn(async () => {});

  async streamText(req: StreamTextRequest): Promise<LlmStreamResult> {
    if (this.streamError) throw this.streamError;
    const s = new ControlledStream(req);
    this.streams.push(s);
    if (this.autoTokens) {
      s.push(...this.autoTokens);
      s.end();
    }
    return { textStream: s.iterate(), provider: 'groq', model: 'fake-model', firstTokenMs: Promise.resolve(5) };
  }
}

export const tick = () => new Promise((r) => setImmediate(r));
/** let promise chains settle */
export async function settle(n = 5) {
  for (let i = 0; i < n; i++) await tick();
}

export function fakeKnowledge(chunks: KnowledgeChunk[] = []): Pick<KnowledgeService, 'search'> & { search: ReturnType<typeof vi.fn> } {
  return { search: vi.fn(async () => chunks) };
}

export function fakeTurns(turns: Turn[] = []) {
  return { recent: vi.fn(() => turns), setSuggestedAnswer: vi.fn() };
}

export const question = (id: string, text: string, askedAtMs: number, source: Question['source'] = 'detected'): Question => ({
  id,
  sessionId: 's1',
  text,
  source,
  askedAtMs,
});
