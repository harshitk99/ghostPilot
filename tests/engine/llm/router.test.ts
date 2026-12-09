import { describe, expect, it, vi } from 'vitest';
import type { LanguageModel } from 'ai';
import { z } from 'zod';
import { createLlmRouter, LlmTimeoutError, NoLlmKeyError, needsJsonObjectMode, type LlmRouterDeps, type ModelFactory } from '@/engine/llm/router';
import type { LlmRouterOptions } from '@/engine/contracts';
import type { ProviderId } from '@/shared/schemas';
import { generateModel, streamModel } from './mocks';

const KEY = 'sk-test-secret-123';

function setup(models: Partial<Record<ProviderId, LanguageModel>>, over: Partial<LlmRouterOptions> = {}, deps: LlmRouterDeps = {}) {
  const logs: { msg: string; data?: Record<string, unknown> }[] = [];
  const opts: LlmRouterOptions = {
    live: { provider: 'groq', model: 'llama-live' },
    fallback: { provider: 'google', model: 'gemini-fallback' },
    summary: { provider: 'anthropic', model: 'claude-summary' },
    firstTokenTimeoutMs: 60,
    getKey: async () => KEY,
    fetch: vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
    log: (msg, data) => logs.push({ msg, data }),
    ...over,
  };
  const used: ProviderId[] = [];
  const modelFactory: ModelFactory = (ref, apiKey) => {
    expect(apiKey).toBe(KEY);
    used.push(ref.provider);
    const m = models[ref.provider];
    if (!m) throw new Error(`no mock for ${ref.provider}`);
    return m;
  };
  return { router: createLlmRouter(opts, { modelFactory, ...deps }), logs, used, opts };
}

async function collect(it: AsyncIterable<string>): Promise<string> {
  let s = '';
  for await (const t of it) s += t;
  return s;
}

describe('LlmRouter.streamText', () => {
  it('streams from the live model when it is fast', async () => {
    const live = streamModel(['Hello', ' there']);
    const fb = streamModel(['nope']);
    const { router } = setup({ groq: live.model, google: fb.model });
    const res = await router.streamText({ system: 's', prompt: 'p', maxOutputTokens: 80 });
    expect(res.provider).toBe('groq');
    expect(res.model).toBe('llama-live');
    expect(await collect(res.textStream)).toBe('Hello there');
    expect(await res.firstTokenMs).toBeGreaterThanOrEqual(0);
    expect(fb.calls()).toBe(0);
    expect(live.model.doStreamCalls[0]?.maxOutputTokens).toBe(80);
  });

  it('fails over when the first token is slower than firstTokenTimeoutMs, and aborts the slow request', async () => {
    const live = streamModel(['late'], { firstDelayMs: 2000 });
    const fb = streamModel(['fast', ' answer']);
    const { router, logs } = setup({ groq: live.model, google: fb.model });
    const res = await router.streamText({ system: 's', prompt: 'p' });
    expect(res.provider).toBe('google');
    expect(await collect(res.textStream)).toBe('fast answer');
    expect(live.signals[0]?.aborted).toBe(true);
    expect(logs.some((l) => l.msg === 'llm.attempt_failed' && l.data?.reason === 'first-token-timeout')).toBe(true);
    expect(await res.firstTokenMs).toBeGreaterThanOrEqual(60);
  });

  it('fails over on an error before the first token (thrown or streamed)', async () => {
    for (const live of [
      streamModel([], { errorBeforeFirst: new Error('429 rate limited') }),
      streamModel([], { errorBeforeFirst: new Error('503'), firstDelayMs: 5 }),
    ]) {
      const fb = streamModel(['ok']);
      const { router } = setup({ groq: live.model, google: fb.model });
      const res = await router.streamText({ system: 's', prompt: 'p' });
      expect(res.provider).toBe('google');
      expect(await collect(res.textStream)).toBe('ok');
    }
  });

  it('throws a mid-stream error to the consumer (no silent truncation)', async () => {
    const live = streamModel(['a', 'b', 'c'], { errorAfter: 2 });
    const { router } = setup({ groq: live.model, google: streamModel(['x']).model });
    const res = await router.streamText({ system: 's', prompt: 'p' });
    await expect(collect(res.textStream)).rejects.toThrow(/mid-stream/);
  });

  it('goes straight to the fallback when the live key is missing', async () => {
    const live = streamModel(['live']);
    const fb = streamModel(['fallback']);
    const { router, used } = setup(
      { groq: live.model, google: fb.model },
      { getKey: async (p) => (p === 'groq' ? null : KEY) },
    );
    const res = await router.streamText({ system: 's', prompt: 'p' });
    expect(res.provider).toBe('google');
    expect(used).toEqual(['google']);
    expect(live.calls()).toBe(0);
  });

  it('throws a clear error when no key is set for either model', async () => {
    const { router } = setup({}, { getKey: async () => null });
    await expect(router.streamText({ system: 's', prompt: 'p' })).rejects.toBeInstanceOf(NoLlmKeyError);
    await expect(router.streamText({ system: 's', prompt: 'p' })).rejects.toThrow(/groq or google/);
  });

  it('gives the last candidate 2x the first-token timeout, then fails with a timeout error', async () => {
    const onlyGroq = { getKey: async (p: ProviderId) => (p === 'groq' ? KEY : null) };
    const ok = streamModel(['slow but only'], { firstDelayMs: 90 }); // > 60, < 120
    const res = await setup({ groq: ok.model }, onlyGroq).router.streamText({ system: 's', prompt: 'p' });
    expect(await collect(res.textStream)).toBe('slow but only');

    const hung = streamModel(['never'], { firstDelayMs: 5000 });
    const t0 = Date.now();
    await expect(setup({ groq: hung.model }, onlyGroq).router.streamText({ system: 's', prompt: 'p' })).rejects.toBeInstanceOf(
      LlmTimeoutError,
    );
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(hung.signals[0]?.aborted).toBe(true);
  });

  it('ends a stream that stalls between tokens (idle timeout)', async () => {
    const live = streamModel(['a', 'b'], { chunkDelayMs: 5000 });
    const { router } = setup({ groq: live.model, google: streamModel(['x']).model }, {}, { idleTimeoutMs: 50 });
    const res = await router.streamText({ system: 's', prompt: 'p' });
    const t0 = Date.now();
    await expect(collect(res.textStream)).rejects.toBeInstanceOf(LlmTimeoutError);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(live.signals[0]?.aborted).toBe(true);
  });

  it('asks for no reasoning on the live tier only', async () => {
    const live = streamModel(['x']);
    const sum = streamModel(['y']);
    const { router } = setup({ groq: live.model, anthropic: sum.model, google: streamModel(['z']).model });
    await collect((await router.streamText({ system: 's', prompt: 'p' })).textStream);
    await collect((await router.streamText({ system: 's', prompt: 'p', tier: 'summary' })).textStream);
    expect(live.model.doStreamCalls[0]?.reasoning).toBe('none');
    expect(sum.model.doStreamCalls[0]?.reasoning).toBeUndefined();
  });

  it('fetches keys in parallel once and caches them until clearKeyCache()', async () => {
    const getKey = vi.fn(async () => KEY);
    const { router } = setup({ groq: streamModel(['a']).model, google: streamModel(['b']).model }, { getKey });
    await router.warmUp();
    await collect((await router.streamText({ system: 's', prompt: 'p' })).textStream);
    expect(getKey).toHaveBeenCalledTimes(3); // groq, google, anthropic (summary), each once
    router.clearKeyCache();
    await collect((await router.streamText({ system: 's', prompt: 'p' })).textStream);
    expect(getKey).toHaveBeenCalledTimes(5);
  });

  it('does not cache a missing key', async () => {
    let groqKey: string | null = null;
    const live = streamModel(['live']);
    const { router } = setup({ groq: live.model, google: streamModel(['fb']).model }, { getKey: async (p) => (p === 'groq' ? groqKey : KEY) });
    expect((await router.streamText({ system: 's', prompt: 'p' })).provider).toBe('google');
    groqKey = KEY;
    expect((await router.streamText({ system: 's', prompt: 'p' })).provider).toBe('groq');
  });

  it('propagates caller abort before the first token and does not fail over', async () => {
    const live = streamModel(['late'], { firstDelayMs: 2000 });
    const fb = streamModel(['fb']);
    const { router } = setup({ groq: live.model, google: fb.model }, { firstTokenTimeoutMs: 1000 });
    const ac = new AbortController();
    const p = router.streamText({ system: 's', prompt: 'p', signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(live.signals[0]?.aborted).toBe(true);
    expect(fb.calls()).toBe(0);
  });

  it('propagates caller abort mid-stream', async () => {
    const live = streamModel(['a', 'b', 'c', 'd'], { chunkDelayMs: 30 });
    const { router } = setup({ groq: live.model, google: streamModel(['x']).model });
    const ac = new AbortController();
    const res = await router.streamText({ system: 's', prompt: 'p', signal: ac.signal });
    let got = '';
    const consume = (async () => {
      for await (const t of res.textStream) {
        got += t;
        if (got === 'a') ac.abort();
      }
    })();
    await expect(consume).rejects.toMatchObject({ name: 'AbortError' });
    expect(got).toBe('a');
    expect(live.signals[0]?.aborted).toBe(true);
  });

  it('uses the summary model on the summary tier', async () => {
    const sum = streamModel(['summary']);
    const { router } = setup({ anthropic: sum.model, google: streamModel(['x']).model });
    const res = await router.streamText({ system: 's', prompt: 'p', tier: 'summary' });
    expect(res.provider).toBe('anthropic');
  });

  it('never logs the key or the prompt', async () => {
    const live = streamModel(['x'], { errorBeforeFirst: new Error('boom') });
    const { router, logs } = setup({ groq: live.model, google: streamModel(['y']).model });
    await collect((await router.streamText({ system: 'SYSTEM-SECRET', prompt: 'PROMPT-SECRET' })).textStream);
    const dump = JSON.stringify(logs);
    expect(dump).not.toContain(KEY);
    expect(dump).not.toContain('PROMPT-SECRET');
    expect(dump).not.toContain('SYSTEM-SECRET');
  });
});

describe('LlmRouter.generateObject', () => {
  const schema = z.object({ verdict: z.enum(['good', 'bad']) });

  it('returns a validated object', async () => {
    const { router } = setup({ groq: generateModel('{"verdict":"good"}'), google: generateModel('{}') });
    const res = await router.generateObject({ system: 's', prompt: 'p', schema });
    expect(res).toMatchObject({ object: { verdict: 'good' }, provider: 'groq', model: 'llama-live' });
  });

  it('uses JSON-object mode with the schema in the instructions for Groq Llama models', async () => {
    const groq = generateModel('{"verdict":"good"}');
    const { router } = setup({ groq, google: generateModel('{}') });
    await router.generateObject({ system: 'SYS', prompt: 'p', schema });
    const call = groq.doGenerateCalls[0]!;
    expect(call.providerOptions?.groq).toEqual({ structuredOutputs: false });
    expect(JSON.stringify(call.prompt)).toContain('JSON schema');
    expect(call.reasoning).toBe('none');
    expect(needsJsonObjectMode({ provider: 'groq', model: 'llama-3.3-70b-versatile' })).toBe(true);
    expect(needsJsonObjectMode({ provider: 'groq', model: 'openai/gpt-oss-120b' })).toBe(false);
    expect(needsJsonObjectMode({ provider: 'google', model: 'gemini-flash-latest' })).toBe(false);
  });

  it('fails over on provider error', async () => {
    const { router } = setup({
      groq: generateModel('', { error: new Error('500') }),
      google: generateModel('{"verdict":"bad"}'),
    });
    const res = await router.generateObject({ system: 's', prompt: 'p', schema });
    expect(res).toMatchObject({ object: { verdict: 'bad' }, provider: 'google' });
  });

  it('throws when every model returns unparsable output', async () => {
    const { router } = setup({ groq: generateModel('not json'), google: generateModel('{"verdict":"maybe"}') });
    await expect(router.generateObject({ system: 's', prompt: 'p', schema })).rejects.toThrow();
  });

  it('propagates abort without failing over', async () => {
    const fb = generateModel('{"verdict":"good"}');
    const { router } = setup({ groq: generateModel('{"verdict":"good"}', { delayMs: 1000 }), google: fb });
    const ac = new AbortController();
    const p = router.generateObject({ system: 's', prompt: 'p', schema, signal: ac.signal });
    setTimeout(() => ac.abort(), 10);
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(fb.doGenerateCalls.length).toBe(0);
  });
});

describe('LlmRouter.yesNo', () => {
  it('parses yes / no', async () => {
    expect(await setup({ groq: generateModel('Yes.') }).router.yesNo('q', 300)).toBe(true);
    expect(await setup({ groq: generateModel('no') }).router.yesNo('q', 300)).toBe(false);
    expect(await setup({ groq: generateModel('maybe') }).router.yesNo('q', 300)).toBeNull();
  });

  it('returns null on timeout', async () => {
    const { router } = setup({ groq: generateModel('yes', { delayMs: 500 }) });
    const t0 = Date.now();
    expect(await router.yesNo('q', 30)).toBeNull();
    expect(Date.now() - t0).toBeLessThan(400);
  });

  it('returns null with no keys', async () => {
    expect(await setup({}, { getKey: async () => null }).router.yesNo('q', 300)).toBeNull();
  });
});

describe('LlmRouter.warmUp', () => {
  it('GETs the models endpoint of live and fallback providers and ignores errors', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('googleapis')) throw new Error('offline');
      return new Response('{}', { status: 200 });
    });
    const { router, logs } = setup({}, { fetch: fetchMock as unknown as typeof fetch });
    await expect(router.warmUp()).resolves.toBeUndefined();
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls).toEqual(
      expect.arrayContaining(['https://api.groq.com/openai/v1/models', expect.stringContaining('generativelanguage')]),
    );
    expect(JSON.stringify(logs)).not.toContain(KEY);
  });
});
