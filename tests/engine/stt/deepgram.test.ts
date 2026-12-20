import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SttOptions, SttStreamEvents } from '@/engine/contracts';
import { backoffMs, buildDeepgramUrl, createDeepgramStream, MAX_BUFFER_BYTES } from '@/engine/stt/deepgram';
import type { SttSegment } from '@/shared/types';
import { FakeWebSocket, results } from './fakeWebSocket';

const KEY = 'dg-secret-key-123';

function make(over: Partial<SttOptions> = {}) {
  const opts: SttOptions & { random: () => number } = {
    speaker: 'A',
    language: 'en-IN',
    model: 'nova-3',
    endpointingMs: 300,
    utteranceEndMs: 1000,
    getKey: async () => KEY,
    WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
    random: () => 0,
    ...over,
  };
  const s = createDeepgramStream(opts);
  const segs: SttSegment[] = [];
  const ends: SttStreamEvents['utteranceEnd'][] = [];
  const statuses: SttStreamEvents['status'][] = [];
  const errors: SttStreamEvents['error'][] = [];
  s.on('segment', (x) => segs.push(x));
  s.on('utteranceEnd', (x) => ends.push(x));
  s.on('status', (x) => statuses.push(x));
  s.on('error', (x) => errors.push(x));
  return { s, segs, ends, statuses, errors };
}

const pcm = (ms: number) => new ArrayBuffer(ms * 32);

async function openStream(h: ReturnType<typeof make>) {
  const p = h.s.connect();
  await vi.advanceTimersByTimeAsync(0);
  FakeWebSocket.last().serverOpen();
  await p;
  return FakeWebSocket.last();
}

describe('buildDeepgramUrl', () => {
  it('sets all live params and clamps utterance_end_ms to >= 1000', () => {
    const u = new URL(buildDeepgramUrl({ model: 'nova-3', language: 'en-IN', endpointingMs: 300, utteranceEndMs: 700 }));
    expect(u.origin + u.pathname).toBe('wss://api.deepgram.com/v1/listen');
    const p = Object.fromEntries(u.searchParams);
    expect(p).toEqual({
      model: 'nova-3',
      language: 'en-IN',
      encoding: 'linear16',
      sample_rate: '16000',
      channels: '1',
      interim_results: 'true',
      punctuate: 'true',
      smart_format: 'true',
      endpointing: '300',
      utterance_end_ms: '1000',
      vad_events: 'true',
    });
    const hinglish = new URL(buildDeepgramUrl({ model: 'nova-3', language: 'multi', endpointingMs: 300, utteranceEndMs: 1000 }));
    expect(hinglish.searchParams.getAll('language_hint')).toEqual(['en', 'hi']);
    expect(new URL(buildDeepgramUrl({ model: 'm', language: 'multi', endpointingMs: 300, utteranceEndMs: 1500 })).searchParams.get('utterance_end_ms')).toBe('1500');
  });

  it('backoff grows 250 ms → 4 s with bounded jitter', () => {
    expect([0, 1, 2, 3, 4, 5].map((n) => backoffMs(n, () => 0))).toEqual([250, 500, 1000, 2000, 4000, 4000]);
    expect(backoffMs(0, () => 1)).toBe(313);
    expect(backoffMs(9, () => 1)).toBe(5000);
  });
});

describe('createDeepgramStream', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.reset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('opens with the token subprotocol and never puts the key in the URL', async () => {
    const h = make();
    const ws = await openStream(h);
    expect(ws.protocols).toEqual(['token', KEY]);
    expect(ws.url).not.toContain(KEY);
    expect(ws.binaryType).toBe('arraybuffer');
    expect(h.statuses.map((x) => x.state)).toEqual(['connecting', 'open']);
  });

  it('parses partial and final Results with ms timings and speech_final', async () => {
    const h = make();
    const ws = await openStream(h);
    ws.serverMessage(results('what is the', { start: 1.2, duration: 0.5 }));
    ws.serverMessage(results('', { start: 1.7, duration: 0.1 })); // empty partial ignored
    ws.serverMessage(results('What is the ETA?', { isFinal: true, speechFinal: true, start: 1.2, duration: 1.05, confidence: 0.97 }));
    expect(h.segs).toEqual([
      { speaker: 'A', text: 'what is the', isFinal: false, startMs: 1200, endMs: 1700, confidence: 0.9 },
      { speaker: 'A', text: 'What is the ETA?', isFinal: true, startMs: 1200, endMs: 2250, confidence: 0.97, speechFinal: true },
    ]);
  });

  it('passes an empty speech_final final through so the turn can close', async () => {
    const h = make();
    const ws = await openStream(h);
    ws.serverMessage(results('', { isFinal: true, speechFinal: true, start: 3, duration: 0.3 }));
    expect(h.segs).toHaveLength(1);
    expect(h.segs[0]).toMatchObject({ text: '', isFinal: true, speechFinal: true });
  });

  it('emits utteranceEnd with last_word_end in ms and surfaces Error messages', async () => {
    const h = make({ speaker: 'B' });
    const ws = await openStream(h);
    ws.serverMessage({ type: 'UtteranceEnd', channel: [0, 1], last_word_end: 2.345 });
    ws.serverMessage({ type: 'SpeechStarted', timestamp: 1 });
    ws.serverMessage({ type: 'Error', description: 'bad audio' });
    expect(h.ends).toEqual([{ speaker: 'B', lastWordEndMs: 2345 }]);
    expect(h.errors).toEqual([{ speaker: 'B', message: 'bad audio' }]);
  });

  it('sends audio when open and buffers while connecting', async () => {
    const h = make();
    const p = h.s.connect();
    await vi.advanceTimersByTimeAsync(0);
    h.s.send(pcm(40));
    h.s.send(pcm(40));
    const ws = FakeWebSocket.last();
    expect(ws.binary()).toHaveLength(0);
    ws.serverOpen();
    await p;
    expect(ws.binary()).toHaveLength(2);
    h.s.send(pcm(40));
    expect(ws.binary()).toHaveLength(3);
  });

  it('sends KeepAlive every 5 s only when no audio was sent', async () => {
    const h = make();
    const ws = await openStream(h);
    await vi.advanceTimersByTimeAsync(5000);
    expect(ws.json().filter((m) => m.type === 'KeepAlive')).toHaveLength(1);
    // audio during the next interval suppresses the keepalive
    await vi.advanceTimersByTimeAsync(2000);
    h.s.send(pcm(40));
    await vi.advanceTimersByTimeAsync(3000);
    expect(ws.json().filter((m) => m.type === 'KeepAlive')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(ws.json().filter((m) => m.type === 'KeepAlive')).toHaveLength(2);
  });

  it('reconnects with backoff, buffers <= 2 s of audio and offsets timestamps', async () => {
    const h = make();
    const ws1 = await openStream(h);
    h.s.send(pcm(1000)); // 1 s sent on the first socket
    ws1.serverClose(1006, 'network');
    expect(h.statuses.at(-1)?.state).toBe('reconnecting');
    // 3 s of audio while down: only the last 2 s are kept
    for (let i = 0; i < 75; i++) h.s.send(pcm(40));
    await vi.advanceTimersByTimeAsync(249);
    expect(FakeWebSocket.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWebSocket.instances).toHaveLength(2);
    const ws2 = FakeWebSocket.last();
    ws2.serverOpen();
    const bytes = ws2.binary().reduce((n, b) => n + b.byteLength, 0);
    expect(bytes).toBeLessThanOrEqual(MAX_BUFFER_BYTES);
    expect(bytes).toBeGreaterThan(MAX_BUFFER_BYTES - 40 * 32 - 1);
    expect(h.statuses.at(-1)?.state).toBe('open');
    // new socket's t=0 = 1 s (first socket) + 1 s of dropped audio
    ws2.serverMessage(results('hello there', { isFinal: true, start: 0.5, duration: 0.5 }));
    expect(h.segs.at(-1)).toMatchObject({ startMs: 2500, endMs: 3000 });
  });

  it('gives up after 6 retries and reports fallback', async () => {
    const h = make();
    const ws1 = await openStream(h);
    ws1.serverClose(1006);
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(4000);
      FakeWebSocket.last().serverClose(1006);
    }
    expect(FakeWebSocket.instances).toHaveLength(7);
    const states = h.statuses.map((x) => x.state);
    expect(states.filter((x) => x === 'reconnecting')).toHaveLength(6);
    expect(states.at(-1)).toBe('fallback');
    await vi.advanceTimersByTimeAsync(10000);
    expect(FakeWebSocket.instances).toHaveLength(7);
  });

  it('resets the retry budget only after a socket stayed open ~10 s', async () => {
    const h = make();
    const ws1 = await openStream(h);
    ws1.serverClose(1006);
    await vi.advanceTimersByTimeAsync(250);
    FakeWebSocket.last().serverOpen();
    await vi.advanceTimersByTimeAsync(10_000);
    FakeWebSocket.last().serverClose(1006);
    expect(h.statuses.at(-1)?.detail).toContain('attempt 1 in 250 ms');
  });

  it('accept-then-close loops still reach fallback', async () => {
    const h = make();
    const ws1 = await openStream(h);
    ws1.serverClose(1006);
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(4000);
      const ws = FakeWebSocket.last();
      ws.serverOpen();
      await vi.advanceTimersByTimeAsync(2000); // open, but not for 10 s
      ws.serverClose(1011, 'internal');
    }
    expect(h.statuses.filter((x) => x.state === 'reconnecting')).toHaveLength(6);
    expect(h.statuses.at(-1)?.state).toBe('fallback');
  });

  it('falls back after 2 failures with 1006 before the socket ever opened (WebView2 401)', async () => {
    const h = make();
    const p = h.s.connect();
    await vi.advanceTimersByTimeAsync(0);
    FakeWebSocket.last().serverClose(1006);
    expect(h.statuses.at(-1)?.state).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(250);
    FakeWebSocket.last().serverClose(1006);
    await p;
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(h.statuses.at(-1)).toMatchObject({ state: 'fallback', detail: 'handshake rejected' });
    expect(h.errors.at(-1)?.message).toContain('check the key');
  });

  it('falls back immediately without a key', async () => {
    const h = make({ getKey: async () => null });
    await h.s.connect();
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(h.statuses.map((x) => x.state)).toEqual(['connecting', 'fallback']);
  });

  it('falls back when Deepgram rejects the key', async () => {
    const h = make();
    const p = h.s.connect();
    await vi.advanceTimersByTimeAsync(0);
    FakeWebSocket.last().serverClose(1008, 'unauthorized');
    await p;
    expect(h.statuses.at(-1)?.state).toBe('fallback');
  });

  it('close() sends CloseStream, keeps late finals, and does not reconnect', async () => {
    const h = make();
    const ws = await openStream(h);
    ws.autoCloseOnCloseStream = false;
    const closing = h.s.close();
    expect(ws.json().at(-1)).toEqual({ type: 'CloseStream' });
    ws.serverMessage(results('last words', { isFinal: true, speechFinal: true }));
    ws.serverClose(1000);
    await closing;
    expect(h.segs.at(-1)?.text).toBe('last words');
    expect(h.statuses.at(-1)?.state).toBe('closed');
    await vi.advanceTimersByTimeAsync(10000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    h.s.send(pcm(40));
    expect(ws.binary()).toHaveLength(0);
  });

  it('never logs the key', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const h = make();
    const ws = await openStream(h);
    ws.serverClose(1006);
    await vi.advanceTimersByTimeAsync(300);
    await h.s.close();
    for (const sp of spies) {
      for (const call of sp.mock.calls) expect(JSON.stringify(call)).not.toContain(KEY);
      sp.mockRestore();
    }
    for (const st of h.statuses) expect(JSON.stringify(st)).not.toContain(KEY);
  });
});
