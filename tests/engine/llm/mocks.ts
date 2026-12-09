// Test helpers: MockLanguageModelV4 factories for the router and copilot tests (no network).
import { MockLanguageModelV4 } from 'ai/test';

type StreamOpts = { firstDelayMs?: number; chunkDelayMs?: number; errorBeforeFirst?: unknown; errorAfter?: number };

export const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      },
      { once: true },
    );
  });
}

export interface StreamModel {
  model: MockLanguageModelV4;
  /** abort signals passed to each doStream call */
  signals: AbortSignal[];
  calls: () => number;
}

/** A model whose doStream yields `tokens`, optionally after a delay or failing. */
export function streamModel(tokens: string[], o: StreamOpts = {}): StreamModel {
  const signals: AbortSignal[] = [];
  const model = new MockLanguageModelV4({
    doStream: async (opts) => {
      const signal = opts.abortSignal;
      if (signal) signals.push(signal);
      if (o.errorBeforeFirst !== undefined && !o.firstDelayMs) throw o.errorBeforeFirst;
      return {
        stream: new ReadableStream({
          async start(c) {
            try {
              c.enqueue({ type: 'stream-start', warnings: [] });
              if (o.firstDelayMs) await sleep(o.firstDelayMs, signal);
              if (o.errorBeforeFirst !== undefined) {
                c.enqueue({ type: 'error', error: o.errorBeforeFirst });
                c.close();
                return;
              }
              c.enqueue({ type: 'text-start', id: '1' });
              for (let i = 0; i < tokens.length; i++) {
                if (o.errorAfter !== undefined && i === o.errorAfter) {
                  c.enqueue({ type: 'error', error: new Error('mid-stream failure') });
                  c.close();
                  return;
                }
                if (i > 0 && o.chunkDelayMs) await sleep(o.chunkDelayMs, signal);
                c.enqueue({ type: 'text-delta', id: '1', delta: tokens[i]! });
              }
              c.enqueue({ type: 'text-end', id: '1' });
              c.enqueue({ type: 'finish', usage, finishReason: { unified: 'stop', raw: undefined } });
              c.close();
            } catch (err) {
              try {
                c.error(err);
              } catch {
                /* already closed */
              }
            }
          },
        }),
      };
    },
  });
  return { model, signals, calls: () => model.doStreamCalls.length };
}

/** A model whose doGenerate returns `text` (or throws / delays). */
export function generateModel(text: string | (() => string), o: { delayMs?: number; error?: unknown } = {}) {
  return new MockLanguageModelV4({
    doGenerate: async (opts) => {
      if (o.delayMs) await sleep(o.delayMs, opts.abortSignal);
      if (o.error !== undefined) throw o.error;
      return {
        content: [{ type: 'text', text: typeof text === 'function' ? text() : text }],
        finishReason: { unified: 'stop', raw: undefined },
        usage,
        warnings: [],
      };
    },
  });
}
