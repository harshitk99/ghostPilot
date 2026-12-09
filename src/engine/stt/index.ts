// SttService: Deepgram first; switches to Groq Whisper transparently when there is no Deepgram key
// or Deepgram gives up after its reconnect budget (status 'fallback').
// While on Groq, Deepgram is probed in the background every 30 s; when a probe socket opens and
// stays open for 10 s the stream switches back. No probing after a definite bad-key rejection.

import type { SttOptions, SttStream, SttStreamEvents } from '../contracts';
import { TypedEmitter } from '../emitter';
import { createDeepgramStream, type DeepgramExtraOptions } from './deepgram';
import { createGroqWhisperStream, type GroqWhisperOptions } from './groqWhisper';

export { createDeepgramStream, buildDeepgramUrl } from './deepgram';
export { createGroqWhisperStream, encodeWav } from './groqWhisper';

export const PROBE_INTERVAL_MS = 30_000;
export const PROBE_STABLE_MS = 10_000;
/** Deepgram fallback details that mean the key is bad: never probe again */
const BAD_KEY_DETAILS = ['auth rejected', 'no deepgram key'];

export interface SttDeps {
  fetch: typeof globalThis.fetch;
  /** Groq key for the Whisper fallback */
  getGroqKey: () => Promise<string | null>;
  /** session time in ms (audio clock). Default: ms of audio passed to send() since connect(),
   *  which is the same clock Deepgram timestamps use. Used to offset a takeover stream's timestamps. */
  sessionNowMs?: () => number;
  /** override factories (tests) */
  createDeepgram?: (opts: SttOptions & DeepgramExtraOptions) => SttStream;
  createGroq?: (opts: GroqWhisperOptions) => SttStream;
}

export function createSttStream(opts: SttOptions, deps: SttDeps): SttStream {
  const emitter = new TypedEmitter<SttStreamEvents>();
  const makeDeepgram = deps.createDeepgram ?? createDeepgramStream;
  const makeGroq = deps.createGroq ?? createGroqWhisperStream;
  const speaker = opts.speaker;
  let inner: SttStream | null = null;
  let innerUnsub: (() => void) | null = null;
  let mode: 'idle' | 'deepgram' | 'groq' | 'closed' = 'idle';
  let switching: Promise<void> | null = null;
  /** bytes of 16 kHz Int16 audio passed through send() */
  let sentBytes = 0;
  const sessionNow = deps.sessionNowMs ?? (() => Math.round(sentBytes / 32));

  // background Deepgram probe while on Groq
  let probe: SttStream | null = null;
  let probeUnsub: (() => void) | null = null;
  let probeTimer: ReturnType<typeof setTimeout> | null = null;
  let probeStableTimer: ReturnType<typeof setTimeout> | null = null;
  let probing = false;

  /** forward a stream's events, shifting its timestamps by `offsetMs` (session time of its t=0) */
  const attach = (s: SttStream, kind: 'deepgram' | 'groq', offsetMs = 0): (() => void) => {
    const unsubs = [
      s.on('segment', (p) => emitter.emit('segment', offsetMs ? { ...p, startMs: p.startMs + offsetMs, endMs: p.endMs + offsetMs } : p)),
      s.on('utteranceEnd', (p) => emitter.emit('utteranceEnd', offsetMs ? { ...p, lastWordEndMs: p.lastWordEndMs + offsetMs } : p)),
      s.on('error', (p) => emitter.emit('error', p)),
      s.on('status', (p) => {
        if (kind === 'deepgram' && p.state === 'fallback') {
          switching = toGroq(p.detail ?? 'deepgram unavailable');
          return;
        }
        // groq's own 'open' is reported as part of the fallback, not a fresh open
        if (kind === 'groq' && p.state === 'open') return;
        // the wrapper reports 'closed' itself, once
        if (p.state === 'closed') return;
        emitter.emit('status', p);
      }),
    ];
    return () => unsubs.forEach((u) => u());
  };

  const stopProbe = () => {
    probing = false;
    if (probeTimer) clearTimeout(probeTimer);
    probeTimer = null;
    endProbeAttempt();
  };

  const endProbeAttempt = () => {
    if (probeStableTimer) clearTimeout(probeStableTimer);
    probeStableTimer = null;
    probeUnsub?.();
    probeUnsub = null;
    const p = probe;
    probe = null;
    if (p) void p.close().catch(() => undefined);
  };

  const scheduleProbe = () => {
    if (!probing || mode !== 'groq') return;
    if (probeTimer) clearTimeout(probeTimer);
    probeTimer = setTimeout(() => {
      probeTimer = null;
      startProbe();
    }, PROBE_INTERVAL_MS);
  };

  const startProbe = () => {
    if (!probing || mode !== 'groq') return;
    const p = makeDeepgram(opts);
    probe = p;
    probeUnsub = p.on('status', (st) => {
      if (probe !== p) return;
      if (st.state === 'open') {
        if (probeStableTimer) clearTimeout(probeStableTimer);
        probeStableTimer = setTimeout(() => {
          probeStableTimer = null;
          if (probe === p) void backToDeepgram(p);
        }, PROBE_STABLE_MS);
      } else if (st.state === 'reconnecting' || st.state === 'fallback' || st.state === 'closed') {
        const badKey = st.state === 'fallback' && BAD_KEY_DETAILS.includes(st.detail ?? '');
        endProbeAttempt();
        if (badKey) stopProbe();
        else scheduleProbe();
      }
    });
    void p.connect().catch(() => undefined);
  };

  const backToDeepgram = async (dg: SttStream) => {
    if (mode !== 'groq') return;
    // hand the probe over: it becomes the live stream
    probeUnsub?.();
    probeUnsub = null;
    probe = null;
    stopProbe();
    const oldGroq = inner;
    const oldUnsub = innerUnsub;
    mode = 'deepgram';
    // the probe got no audio, so its t=0 is now
    inner = dg;
    innerUnsub = attach(dg, 'deepgram', sessionNow());
    emitter.emit('status', { speaker, state: 'open', detail: 'deepgram restored' });
    // let Groq finish its open utterance (its events still flow), then detach it
    if (oldGroq) await oldGroq.close().catch(() => undefined);
    oldUnsub?.();
  };

  const toGroq = async (reason: string) => {
    if (mode === 'groq' || mode === 'closed') return;
    const old = inner;
    innerUnsub?.();
    mode = 'groq';
    if (old) void old.close().catch(() => undefined);
    const g = makeGroq({
      speaker,
      language: opts.language,
      getKey: deps.getGroqKey,
      fetch: deps.fetch,
      startOffsetMs: sessionNow(),
    });
    inner = g;
    innerUnsub = attach(g, 'groq');
    emitter.emit('status', { speaker, state: 'fallback', detail: `groq-whisper (${reason})` });
    if (!BAD_KEY_DETAILS.includes(reason)) {
      probing = true;
      scheduleProbe();
    }
    await g.connect();
  };

  return {
    speaker,
    on: emitter.on.bind(emitter),
    async connect() {
      if (mode !== 'idle') return;
      let key: string | null = null;
      try {
        key = await opts.getKey();
      } catch {
        key = null;
      }
      if (!key) {
        await toGroq('no deepgram key');
        return;
      }
      mode = 'deepgram';
      const dg = makeDeepgram(opts);
      inner = dg;
      innerUnsub = attach(dg, 'deepgram');
      await dg.connect();
      if (switching) await switching;
    },
    send(pcm) {
      sentBytes += pcm.byteLength;
      inner?.send(pcm);
    },
    async close() {
      if (mode === 'closed') return;
      mode = 'closed';
      stopProbe();
      const s = inner;
      inner = null;
      if (s) await s.close();
      innerUnsub?.();
      innerUnsub = null;
      emitter.emit('status', { speaker, state: 'closed' });
    },
  };
}
