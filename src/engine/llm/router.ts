// LLM router (tech doc D8, §5.1–5.4): live model with failover to the fallback model.
// AI SDK v7: `streamText` (read through `fullStream` so provider errors surface as parts, not silent ends),
// `generateText` + `Output.object` for structured output (`generateObject` is deprecated in v7).
import { generateText, Output, streamText as aiStreamText, type LanguageModel } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogle } from '@ai-sdk/google';
import { createGroq } from '@ai-sdk/groq';
import { createOpenAI } from '@ai-sdk/openai';
import { z } from 'zod';
import type { ModelRef, ProviderId } from '@/shared/schemas';
import type { LlmRouter, LlmRouterOptions, LlmStreamResult, StreamTextRequest } from '../contracts';
import { YES_NO_SYSTEM } from '../copilot/prompts';

/** Builds a language model for one call. Injectable so tests can use `MockLanguageModelV4` from `ai/test`. */
export type ModelFactory = (ref: ModelRef, apiKey: string, fetch: typeof globalThis.fetch) => LanguageModel;

export interface LlmRouterDeps {
  modelFactory?: ModelFactory;
  /** monotonic-ish clock in ms; default performance.now */
  now?: () => number;
  /** max gap between tokens after the first one (default 4000 ms) */
  idleTimeoutMs?: number;
  /** first-token timeout for the last candidate, which has nothing to fail over to (default 2× firstTokenTimeoutMs) */
  lastFirstTokenTimeoutMs?: number;
}

export interface LlmRouterInstance extends LlmRouter {
  /** forget cached API keys (keys are cached in memory for the router's lifetime) */
  clearKeyCache(): void;
}

export const DEFAULT_IDLE_TIMEOUT_MS = 4000;

export const defaultModelFactory: ModelFactory = (ref, apiKey, fetch) => {
  switch (ref.provider) {
    case 'groq':
      return createGroq({ apiKey, fetch })(ref.model);
    case 'google':
      return createGoogle({ apiKey, fetch })(ref.model);
    case 'anthropic':
      return createAnthropic({ apiKey, fetch })(ref.model);
    case 'openai':
      return createOpenAI({ apiKey, fetch })(ref.model);
  }
};

/** Cheap authenticated GETs that open the TLS connection (and validate the key) without spending tokens. */
const WARM_UP: Record<ProviderId, (key: string) => { url: string; headers: Record<string, string> }> = {
  groq: (key) => ({ url: 'https://api.groq.com/openai/v1/models', headers: { authorization: `Bearer ${key}` } }),
  google: (key) => ({
    url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
    headers: { 'x-goog-api-key': key },
  }),
  anthropic: (key) => ({
    url: 'https://api.anthropic.com/v1/models?limit=1',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
  }),
  openai: (key) => ({ url: 'https://api.openai.com/v1/models', headers: { authorization: `Bearer ${key}` } }),
};

/**
 * Groq only supports `json_schema` response formats on a few models; Llama/Gemma/Mixtral reject it, which would cost a
 * failed round trip. For those we use JSON-object mode and put the schema in the instructions.
 */
export function needsJsonObjectMode(ref: ModelRef): boolean {
  return ref.provider === 'groq' && /llama|gemma|mixtral|qwen|deepseek/i.test(ref.model);
}

interface Candidate {
  ref: ModelRef;
  key: string;
}

export class NoLlmKeyError extends Error {
  constructor(refs: ModelRef[]) {
    super(`No API key set for ${[...new Set(refs.map((r) => r.provider))].join(' or ')}. Add one in Settings.`);
    this.name = 'NoLlmKeyError';
  }
}

export class LlmTimeoutError extends Error {
  constructor(kind: 'first-token' | 'idle', ms: number) {
    super(kind === 'first-token' ? `No answer from the model within ${ms} ms` : `The model stopped responding for ${ms} ms`);
    this.name = 'LlmTimeoutError';
  }
}

function abortError(): Error {
  const e = new Error('The operation was aborted');
  e.name = 'AbortError';
  return e;
}

function errMsg(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`.slice(0, 200);
  return String(err).slice(0, 200);
}

/** Link an internal controller to the caller's signal. Returns a cleanup function. */
function link(controller: AbortController, signal?: AbortSignal): () => void {
  if (!signal) return () => {};
  if (signal.aborted) {
    controller.abort();
    return () => {};
  }
  const onAbort = () => controller.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  return () => signal.removeEventListener('abort', onAbort);
}

/** Race a promise against a timer; resolves to 'timeout' when the timer wins. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), ms)));
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

type StreamPart = { type: string; text?: string; error?: unknown };

export function createLlmRouter(opts: LlmRouterOptions, deps: LlmRouterDeps = {}): LlmRouterInstance {
  const modelFactory = deps.modelFactory ?? defaultModelFactory;
  const now = deps.now ?? (() => performance.now());
  const idleTimeoutMs = deps.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const lastFirstTokenTimeoutMs = deps.lastFirstTokenTimeoutMs ?? opts.firstTokenTimeoutMs * 2;
  const log = (msg: string, data?: Record<string, unknown>) => {
    try {
      opts.log?.(msg, data);
    } catch {
      /* logging never breaks the flow */
    }
  };

  /* ---------- keys: fetched in parallel, cached in memory (non-empty keys only) ---------- */
  const keyCache = new Map<ProviderId, Promise<string | null>>();
  function getKey(provider: ProviderId): Promise<string | null> {
    let p = keyCache.get(provider);
    if (!p) {
      p = Promise.resolve()
        .then(() => opts.getKey(provider))
        .then((k) => {
          const key = k?.trim() || null;
          if (!key) keyCache.delete(provider); // a key added later is picked up on the next call
          return key;
        })
        .catch((err: unknown) => {
          keyCache.delete(provider);
          log('llm.key_error', { provider, error: errMsg(err) });
          return null;
        });
      keyCache.set(provider, p);
    }
    return p;
  }

  const refsFor = (tier: 'live' | 'summary'): ModelRef[] => {
    const first = tier === 'summary' ? opts.summary : opts.live;
    const list = [first, opts.fallback];
    return list.filter((r, i) => list.findIndex((o) => o.provider === r.provider && o.model === r.model) === i);
  };

  /** Candidates in order, skipping models whose provider has no key. Throws when none is usable. */
  async function candidates(tier: 'live' | 'summary'): Promise<Candidate[]> {
    const refs = refsFor(tier);
    const keys = await Promise.all(refs.map((r) => getKey(r.provider)));
    const out: Candidate[] = [];
    refs.forEach((ref, i) => {
      const key = keys[i];
      if (key) out.push({ ref, key });
      else log('llm.no_key', { provider: ref.provider, model: ref.model });
    });
    if (out.length === 0) throw new NoLlmKeyError(refs);
    return out;
  }

  /** live tier: no thinking, so reasoning models can't spend maxOutputTokens before the answer */
  const reasoningFor = (tier: 'live' | 'summary') => (tier === 'live' ? ('none' as const) : undefined);

  async function streamText(req: StreamTextRequest): Promise<LlmStreamResult> {
    const tier = req.tier ?? 'live';
    const t0 = now();
    if (req.signal?.aborted) throw abortError();
    const list = await candidates(tier);
    let lastError: unknown = null;

    for (let i = 0; i < list.length; i++) {
      const { ref, key } = list[i]!;
      const isLast = i === list.length - 1;
      const firstTimeout = isLast ? lastFirstTokenTimeoutMs : opts.firstTokenTimeoutMs;
      const controller = new AbortController();
      const unlink = link(controller, req.signal);
      if (req.signal?.aborted) {
        unlink();
        throw abortError();
      }
      const attemptStart = now();
      const result = aiStreamText({
        model: modelFactory(ref, key, opts.fetch),
        instructions: req.system,
        prompt: req.prompt,
        maxOutputTokens: req.maxOutputTokens,
        reasoning: reasoningFor(tier),
        abortSignal: controller.signal,
        maxRetries: 0, // failover replaces retries: a retry on a slow provider costs more than switching
        onError: () => {}, // errors are read from fullStream below
      });
      const iter = (result.fullStream as AsyncIterable<StreamPart>)[Symbol.asyncIterator]();

      // Wait for the first non-empty text delta, bounded by the first-token timeout.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), firstTimeout);
      });
      let first: string | null = null;
      let failure: string | null = null;
      try {
        for (;;) {
          const pending = iter.next();
          pending.catch(() => {}); // a stalled attempt may reject after we abandon it
          const step = await Promise.race([pending, timeout]);
          if (step === 'timeout') {
            failure = 'first-token-timeout';
            lastError = new LlmTimeoutError('first-token', firstTimeout);
            break;
          }
          if (step.done) {
            failure = 'empty-response';
            break;
          }
          const part = step.value;
          if (part.type === 'text-delta' && part.text) {
            first = part.text;
            break;
          }
          if (part.type === 'error') {
            lastError = part.error;
            failure = errMsg(part.error);
            break;
          }
          if (part.type === 'abort') {
            failure = 'aborted';
            break;
          }
        }
      } catch (err) {
        lastError = err;
        failure = errMsg(err);
      } finally {
        if (timer) clearTimeout(timer);
      }

      if (req.signal?.aborted) {
        controller.abort();
        unlink();
        throw abortError();
      }

      if (first === null) {
        controller.abort();
        unlink();
        log('llm.attempt_failed', {
          provider: ref.provider,
          model: ref.model,
          reason: failure,
          ms: Math.round(now() - attemptStart),
          failover: !isLast,
        });
        if (!lastError || failure === 'empty-response') lastError = new Error(failure ?? 'no output');
        continue;
      }

      const firstTokenMs = Math.round(now() - t0);
      log('llm.first_token', { provider: ref.provider, model: ref.model, tier, firstTokenMs, attempt: i + 1 });
      const firstText = first;
      const signal = req.signal;

      async function* textStream(): AsyncGenerator<string> {
        try {
          yield firstText;
          for (;;) {
            const pending = iter.next();
            pending.catch(() => {});
            const step = await withTimeout(pending, idleTimeoutMs);
            if (step === 'timeout') {
              if (signal?.aborted) throw abortError();
              log('llm.stalled', { provider: ref.provider, model: ref.model, idleTimeoutMs });
              throw new LlmTimeoutError('idle', idleTimeoutMs);
            }
            if (step.done) break;
            const part = step.value;
            if (part.type === 'text-delta' && part.text) yield part.text;
            else if (part.type === 'error') throw part.error instanceof Error ? part.error : new Error(errMsg(part.error));
            else if (part.type === 'abort') throw abortError();
          }
          if (signal?.aborted) throw abortError();
          log('llm.done', { provider: ref.provider, model: ref.model, totalMs: Math.round(now() - t0) });
        } finally {
          unlink();
          if (!controller.signal.aborted) controller.abort(); // no-op on a finished request; stops an abandoned one
        }
      }

      return {
        textStream: textStream(),
        provider: ref.provider,
        model: ref.model,
        firstTokenMs: Promise.resolve(firstTokenMs),
      };
    }

    log('llm.all_failed', { tier, error: errMsg(lastError) });
    throw lastError instanceof Error ? lastError : new Error(`All LLM providers failed: ${errMsg(lastError)}`);
  }

  async function generateObject<T>(
    req: StreamTextRequest & { schema: import('zod').ZodType<T> },
  ): Promise<{ object: T; provider: ProviderId; model: string; ms: number }> {
    const tier = req.tier ?? 'live';
    const t0 = now();
    if (req.signal?.aborted) throw abortError();
    const list = await candidates(tier);
    // Structured calls can't be judged by first token; give a non-final attempt a bounded time instead.
    const attemptTimeoutMs = Math.max(5000, opts.firstTokenTimeoutMs * 4);
    let lastError: unknown = null;

    for (let i = 0; i < list.length; i++) {
      const { ref, key } = list[i]!;
      const isLast = i === list.length - 1;
      const controller = new AbortController();
      const unlink = link(controller, req.signal);
      const timer = isLast ? undefined : setTimeout(() => controller.abort(), attemptTimeoutMs);
      const attemptStart = now();
      const jsonObjectMode = needsJsonObjectMode(ref);
      let instructions = req.system;
      if (jsonObjectMode) {
        let schemaText = '';
        try {
          schemaText = JSON.stringify(z.toJSONSchema(req.schema));
        } catch {
          /* non-zod schema: rely on the prompt's own field description */
        }
        instructions += `\nRespond with only a JSON object${schemaText ? ` matching this JSON schema: ${schemaText}` : ''}`;
      }
      try {
        const res = await generateText({
          model: modelFactory(ref, key, opts.fetch),
          instructions,
          prompt: req.prompt,
          maxOutputTokens: req.maxOutputTokens,
          reasoning: reasoningFor(tier),
          abortSignal: controller.signal,
          maxRetries: 0,
          output: Output.object({ schema: req.schema }),
          ...(jsonObjectMode ? { providerOptions: { groq: { structuredOutputs: false } } } : {}),
        });
        const ms = Math.round(now() - t0);
        log('llm.object_done', { provider: ref.provider, model: ref.model, tier, ms, attempt: i + 1 });
        return { object: res.output as T, provider: ref.provider, model: ref.model, ms };
      } catch (err) {
        if (req.signal?.aborted) throw abortError();
        lastError = err;
        log('llm.attempt_failed', {
          provider: ref.provider,
          model: ref.model,
          kind: 'object',
          reason: controller.signal.aborted ? 'timeout' : errMsg(err),
          ms: Math.round(now() - attemptStart),
          failover: !isLast,
        });
      } finally {
        if (timer) clearTimeout(timer);
        unlink();
      }
    }
    throw lastError instanceof Error ? lastError : new Error(`All LLM providers failed: ${errMsg(lastError)}`);
  }

  async function yesNo(prompt: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean | null> {
    const t0 = now();
    const controller = new AbortController();
    const unlink = link(controller, signal);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let provider: ProviderId | null = null;
    try {
      // the key lookup counts against the timeout too
      const list = await withTimeout(candidates('live'), timeoutMs);
      if (list === 'timeout' || controller.signal.aborted) return null;
      const { ref, key } = list[0]!; // fastest model only: there is no time for failover inside 300 ms
      provider = ref.provider;
      const res = await generateText({
        model: modelFactory(ref, key, opts.fetch),
        instructions: YES_NO_SYSTEM,
        prompt,
        maxOutputTokens: 3,
        temperature: 0,
        reasoning: 'none',
        abortSignal: controller.signal,
        maxRetries: 0,
      });
      const word = /\b(yes|no)\b/i.exec(res.text)?.[1]?.toLowerCase();
      log('llm.yes_no', { provider, ms: Math.round(now() - t0), result: word ?? null });
      return word === 'yes' ? true : word === 'no' ? false : null;
    } catch (err) {
      log('llm.yes_no', {
        provider,
        ms: Math.round(now() - t0),
        result: null,
        reason: controller.signal.aborted ? 'timeout' : errMsg(err),
      });
      return null;
    } finally {
      clearTimeout(timer);
      unlink();
    }
  }

  /** Fetches and caches the keys, then opens TLS to each provider in parallel. */
  async function warmUp(): Promise<void> {
    const providers = [...new Set([opts.live.provider, opts.fallback.provider, opts.summary.provider])];
    await Promise.all(
      providers.map(async (provider) => {
        const t0 = now();
        try {
          const key = await getKey(provider);
          // the summary provider's key is cached, but its TLS is not opened: it is only used at session end
          const live = provider === opts.live.provider || provider === opts.fallback.provider;
          if (!key || !live) return;
          const { url, headers } = WARM_UP[provider](key);
          const res = await opts.fetch(url, { method: 'GET', headers });
          await res.arrayBuffer().catch(() => undefined); // drain so the connection goes back to the pool
          log('llm.warm_up', { provider, status: res.status, ms: Math.round(now() - t0) });
        } catch (err) {
          log('llm.warm_up', { provider, error: errMsg(err), ms: Math.round(now() - t0) });
        }
      }),
    );
  }

  return { streamText, generateObject, yesNo, warmUp, clearKeyCache: () => keyCache.clear() };
}
