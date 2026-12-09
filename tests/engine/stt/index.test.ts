import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SttOptions, SttStream, SttStreamEvents } from '@/engine/contracts';
import { TypedEmitter } from '@/engine/emitter';
import { createSttStream, PROBE_INTERVAL_MS, PROBE_STABLE_MS } from '@/engine/stt';

class StubStream extends TypedEmitter<SttStreamEvents> implements SttStream {
  sent: ArrayBuffer[] = [];
  closed = false;
  constructor(
    public speaker: 'A' | 'B',
    private onConnect: (s: StubStream) => void = () => undefined,
  ) {
    super();
  }
  async connect() {
    this.onConnect(this);
  }
  send(pcm: ArrayBuffer) {
    this.sent.push(pcm);
  }
  async close() {
    this.closed = true;
    this.emit('status', { speaker: this.speaker, state: 'closed' });
  }
}

const base: SttOptions = {
  speaker: 'A',
  language: 'en-IN',
  model: 'nova-3',
  endpointingMs: 300,
  utteranceEndMs: 1000,
  getKey: async () => 'dg',
};

function setup(over: Partial<SttOptions> = {}, dgOnConnect?: (s: StubStream) => void) {
  const made: { dg?: StubStream; groq?: StubStream } = {};
  const s = createSttStream(
    { ...base, ...over },
    {
      fetch: vi.fn() as unknown as typeof fetch,
      getGroqKey: async () => 'gsk',
      createDeepgram: (o) => (made.dg = new StubStream(o.speaker, dgOnConnect)),
      createGroq: (o) => (made.groq = new StubStream(o.speaker)),
    },
  );
  const statuses: SttStreamEvents['status'][] = [];
  const texts: string[] = [];
  s.on('status', (x) => statuses.push(x));
  s.on('segment', (x) => texts.push(x.text));
  return { s, made, statuses, texts };
}

describe('createSttStream', () => {
  it('uses Deepgram when a key exists and forwards its events', async () => {
    const h = setup({}, (dg) => dg.emit('status', { speaker: 'A', state: 'open' }));
    await h.s.connect();
    expect(h.made.dg).toBeDefined();
    expect(h.made.groq).toBeUndefined();
    h.s.send(new ArrayBuffer(4));
    expect(h.made.dg!.sent).toHaveLength(1);
    h.made.dg!.emit('segment', { speaker: 'A', text: 'hi', isFinal: true, startMs: 0, endMs: 1 });
    expect(h.texts).toEqual(['hi']);
    await h.s.close();
    expect(h.made.dg!.closed).toBe(true);
    expect(h.statuses.map((x) => x.state)).toEqual(['open', 'closed']);
  });

  it('goes straight to Groq Whisper without a Deepgram key', async () => {
    const h = setup({ getKey: async () => null });
    await h.s.connect();
    expect(h.made.dg).toBeUndefined();
    expect(h.made.groq).toBeDefined();
    expect(h.statuses[0]).toMatchObject({ state: 'fallback' });
    h.s.send(new ArrayBuffer(4));
    expect(h.made.groq!.sent).toHaveLength(1);
  });

  it('switches to Groq Whisper when Deepgram reports fallback', async () => {
    const h = setup({}, (dg) => dg.emit('status', { speaker: 'A', state: 'open' }));
    await h.s.connect();
    h.made.dg!.emit('status', { speaker: 'A', state: 'fallback', detail: 'gave up' });
    await Promise.resolve();
    expect(h.made.dg!.closed).toBe(true);
    expect(h.made.groq).toBeDefined();
    expect(h.statuses.filter((x) => x.state === 'fallback')).toHaveLength(1);
    // the old stream's late events are no longer forwarded
    h.made.dg!.emit('segment', { speaker: 'A', text: 'stale', isFinal: true, startMs: 0, endMs: 1 });
    h.made.groq!.emit('segment', { speaker: 'A', text: 'fresh', isFinal: true, startMs: 0, endMs: 1 });
    expect(h.texts).toEqual(['fresh']);
    h.s.send(new ArrayBuffer(4));
    expect(h.made.groq!.sent).toHaveLength(1);
  });

  it('Groq takeover at 15 min keeps the session clock (startOffsetMs)', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ text: 'Can you hear me now?' }), { status: 200 }));
    let dg: StubStream | undefined;
    const s = createSttStream(base, {
      fetch: fetchMock as unknown as typeof fetch,
      getGroqKey: async () => 'gsk',
      createDeepgram: (o) => (dg = new StubStream(o.speaker)),
      // real Groq Whisper stream
    });
    const segs: { startMs: number; endMs: number }[] = [];
    const ends: number[] = [];
    s.on('segment', (x) => segs.push(x));
    s.on('utteranceEnd', (x) => ends.push(x.lastWordEndMs));
    await s.connect();
    // 15 minutes of audio through Deepgram (the default clock counts bytes sent)
    s.send(new ArrayBuffer(15 * 60_000 * 32));
    dg!.emit('status', { speaker: 'A', state: 'fallback', detail: 'gave up' });
    await new Promise((r) => setTimeout(r, 0));
    const speech = new Int16Array(500 * 16).fill(3000);
    s.send(new Int16Array(300 * 16).buffer); // 300 ms silence
    s.send(speech.buffer); // 500 ms speech
    s.send(new Int16Array(700 * 16).buffer); // split
    await s.close();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(segs).toHaveLength(1);
    // 15:00.100 (200 ms pre-roll before speech at 15:00.300) → 15:00.800
    expect(segs[0]).toMatchObject({ startMs: 900_100, endMs: 900_800 });
    expect(ends).toEqual([900_800]);
  });

  it('uses deps.sessionNowMs as the takeover offset when given', async () => {
    const offsets: (number | undefined)[] = [];
    const s = createSttStream(
      { ...base, getKey: async () => null },
      {
        fetch: vi.fn() as unknown as typeof fetch,
        getGroqKey: async () => 'gsk',
        sessionNowMs: () => 123_456,
        createGroq: (o) => {
          offsets.push(o.startOffsetMs);
          return new StubStream(o.speaker);
        },
      },
    );
    await s.connect();
    expect(offsets).toEqual([123_456]);
  });
});

describe('createSttStream: Deepgram recovery from fallback', () => {
  afterEach(() => vi.useRealTimers());

  function recovery() {
    vi.useFakeTimers();
    const dgs: StubStream[] = [];
    let groq: StubStream | undefined;
    let now = 0;
    const s = createSttStream(base, {
      fetch: vi.fn() as unknown as typeof fetch,
      getGroqKey: async () => 'gsk',
      sessionNowMs: () => now,
      createDeepgram: (o) => {
        const d = new StubStream(o.speaker);
        dgs.push(d);
        return d;
      },
      createGroq: (o) => (groq = new StubStream(o.speaker)),
    });
    const statuses: SttStreamEvents['status'][] = [];
    const segs: { text: string; startMs: number; endMs: number }[] = [];
    const ends: number[] = [];
    s.on('status', (x) => statuses.push(x));
    s.on('segment', (x) => segs.push(x));
    s.on('utteranceEnd', (x) => ends.push(x.lastWordEndMs));
    return { s, dgs, groq: () => groq!, statuses, segs, ends, setNow: (n: number) => (now = n) };
  }

  it('probes every 30 s while on Groq and switches back after 10 s stable, keeping the clock', async () => {
    const h = recovery();
    await h.s.connect();
    h.setNow(60_000);
    h.dgs[0]!.emit('status', { speaker: 'A', state: 'fallback', detail: 'handshake rejected' });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.dgs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS);
    expect(h.dgs).toHaveLength(2);
    const probe = h.dgs[1]!;
    // probe gets no audio while Groq is live
    h.s.send(new ArrayBuffer(64));
    expect(probe.sent).toHaveLength(0);
    expect(h.groq().sent).toHaveLength(1);
    probe.emit('status', { speaker: 'A', state: 'open' });
    expect(h.statuses.at(-1)?.state).toBe('fallback'); // probe status is not forwarded
    await vi.advanceTimersByTimeAsync(PROBE_STABLE_MS - 1);
    expect(h.groq().closed).toBe(false);
    h.setNow(100_000);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.groq().closed).toBe(true);
    expect(h.statuses.at(-1)).toMatchObject({ state: 'open', detail: 'deepgram restored' });
    h.s.send(new ArrayBuffer(64));
    expect(probe.sent).toHaveLength(1);
    // Deepgram restarts at t=0 on the new socket: shifted to session time at switch-back
    probe.emit('segment', { speaker: 'A', text: 'back on deepgram', isFinal: true, startMs: 500, endMs: 1500 });
    probe.emit('utteranceEnd', { speaker: 'A', lastWordEndMs: 1500 });
    expect(h.segs.at(-1)).toMatchObject({ startMs: 100_500, endMs: 101_500 });
    expect(h.ends).toEqual([101_500]);
    // no more probes once back on Deepgram
    await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS * 3);
    expect(h.dgs).toHaveLength(2);
  });

  it('a failed probe is closed and retried 30 s later', async () => {
    const h = recovery();
    await h.s.connect();
    h.dgs[0]!.emit('status', { speaker: 'A', state: 'fallback', detail: 'gave up' });
    await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS);
    h.dgs[1]!.emit('status', { speaker: 'A', state: 'open' });
    await vi.advanceTimersByTimeAsync(5_000);
    h.dgs[1]!.emit('status', { speaker: 'A', state: 'reconnecting' }); // dropped before 10 s
    expect(h.dgs[1]!.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(PROBE_STABLE_MS);
    expect(h.groq().closed).toBe(false);
    await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS);
    expect(h.dgs).toHaveLength(3);
  });

  it('never probes after a definite bad-key rejection', async () => {
    const h = recovery();
    await h.s.connect();
    h.dgs[0]!.emit('status', { speaker: 'A', state: 'fallback', detail: 'auth rejected' });
    await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS * 4);
    expect(h.dgs).toHaveLength(1);
  });

  it('stops probing when a probe hits a bad-key close, and on close()', async () => {
    const h = recovery();
    await h.s.connect();
    h.dgs[0]!.emit('status', { speaker: 'A', state: 'fallback', detail: 'gave up' });
    await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS);
    h.dgs[1]!.emit('status', { speaker: 'A', state: 'fallback', detail: 'auth rejected' });
    await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS * 4);
    expect(h.dgs).toHaveLength(2);

    const g = recovery();
    await g.s.connect();
    g.dgs[0]!.emit('status', { speaker: 'A', state: 'fallback', detail: 'gave up' });
    await g.s.close();
    await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS * 4);
    expect(g.dgs).toHaveLength(1);
  });
});
