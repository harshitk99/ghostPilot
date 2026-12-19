// Deepgram live STT over a raw WebSocket (no SDK). One stream per speaker.
// Auth uses the WebSocket subprotocol ['token', key] since browsers cannot set headers.
// Never log the key.

import type { Speaker, SttSegment } from '@/shared/types';
import type { SttOptions, SttStream, SttStreamEvents } from '../contracts';
import { TypedEmitter } from '../emitter';

export const DEEPGRAM_URL = 'wss://api.deepgram.com/v1/listen';
export const BYTES_PER_MS = 32; // 16 kHz * 2 bytes
export const MAX_BUFFER_BYTES = 2000 * BYTES_PER_MS; // 2 s
export const KEEPALIVE_MS = 5000;
export const BACKOFF_BASE_MS = 250;
export const BACKOFF_MAX_MS = 4000;
export const MAX_RECONNECTS = 6;
/** the retry budget resets only after a socket stayed open this long */
export const STABLE_OPEN_MS = 10_000;
/** a socket that never opened failing this many times in a row = rejected handshake (WebView2 reports 1006) */
export const MAX_PREOPEN_FAILURES = 2;

export interface DeepgramExtraOptions {
  /** 0..1 random source for backoff jitter (tests) */
  random?: () => number;
}

const WS_OPEN = 1;

export function buildDeepgramUrl(opts: Pick<SttOptions, 'model' | 'language' | 'endpointingMs' | 'utteranceEndMs'>): string {
  const p = new URLSearchParams({
    model: opts.model,
    language: opts.language,
    encoding: 'linear16',
    sample_rate: '16000',
    channels: '1',
    interim_results: 'true',
    punctuate: 'true',
    smart_format: 'true',
    endpointing: String(Math.max(10, Math.round(opts.endpointingMs))),
    utterance_end_ms: String(Math.max(1000, Math.round(opts.utteranceEndMs))),
    vad_events: 'true',
  });
  if (opts.language === 'multi' && opts.model.startsWith('nova-3')) {
    // Hinglish: bias detection towards English + Hindi
    p.append('language_hint', 'en');
    p.append('language_hint', 'hi');
  }
  return `${DEEPGRAM_URL}?${p.toString()}`;
}

/** Backoff for attempt n (0-based): 250 ms doubling to 4 s, plus up to 25% jitter. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt);
  return Math.round(base * (1 + 0.25 * random()));
}

interface DgAlternative {
  transcript?: string;
  confidence?: number;
}
interface DgMessage {
  type?: string;
  is_final?: boolean;
  speech_final?: boolean;
  start?: number;
  duration?: number;
  last_word_end?: number;
  channel?: { alternatives?: DgAlternative[] } | number[];
  description?: string;
  message?: string;
}

export function createDeepgramStream(opts: SttOptions & DeepgramExtraOptions): SttStream {
  const speaker: Speaker = opts.speaker;
  const WS = opts.WebSocketImpl ?? globalThis.WebSocket;
  const random = opts.random ?? Math.random;
  const emitter = new TypedEmitter<SttStreamEvents>();

  let ws: WebSocket | null = null;
  let closing = false;
  let fellBack = false;
  let attempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  let sentSinceTick = false;
  /** audio waiting for an open socket (connecting / reconnecting), capped at 2 s */
  let buffer: ArrayBuffer[] = [];
  let bufferBytes = 0;
  /** Deepgram timestamps restart at 0 on every socket; offset maps them to stream time */
  let socketOffsetMs = 0;
  let sentOnSocketMs = 0;
  let firstOpen: { resolve: () => void } | null = null;
  /** true once any socket of this stream has opened */
  let everOpened = false;
  let preOpenFailures = 0;
  let stableTimer: ReturnType<typeof setTimeout> | null = null;
  const clearStable = () => {
    if (stableTimer) clearTimeout(stableTimer);
    stableTimer = null;
  };

  const status = (state: SttStreamEvents['status']['state'], detail?: string) =>
    emitter.emit('status', detail === undefined ? { speaker, state } : { speaker, state, detail });

  const pushBuffer = (pcm: ArrayBuffer) => {
    buffer.push(pcm);
    bufferBytes += pcm.byteLength;
    while (bufferBytes > MAX_BUFFER_BYTES && buffer.length > 0) {
      const dropped = buffer.shift() as ArrayBuffer;
      bufferBytes -= dropped.byteLength;
      // dropped audio still advances the stream clock
      socketOffsetMs += dropped.byteLength / BYTES_PER_MS;
    }
  };

  const rawSend = (pcm: ArrayBuffer) => {
    ws?.send(pcm);
    sentOnSocketMs += pcm.byteLength / BYTES_PER_MS;
    sentSinceTick = true;
  };

  const stopKeepAlive = () => {
    if (keepAliveTimer) clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  };

  const startKeepAlive = () => {
    stopKeepAlive();
    sentSinceTick = false;
    keepAliveTimer = setInterval(() => {
      if (ws && ws.readyState === WS_OPEN && !sentSinceTick) {
        ws.send(JSON.stringify({ type: 'KeepAlive' }));
      }
      sentSinceTick = false;
    }, KEEPALIVE_MS);
  };

  const resolveFirst = () => {
    firstOpen?.resolve();
    firstOpen = null;
  };

  const goFallback = (detail: string) => {
    if (fellBack) return;
    fellBack = true;
    stopKeepAlive();
    clearStable();
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    status('fallback', detail);
    resolveFirst();
  };

  const handleMessage = (data: unknown) => {
    if (typeof data !== 'string') return;
    let msg: DgMessage;
    try {
      msg = JSON.parse(data) as DgMessage;
    } catch {
      return;
    }
    if (msg.type === 'Results') {
      const ch = msg.channel;
      const alt = ch && !Array.isArray(ch) ? ch.alternatives?.[0] : undefined;
      const text = (alt?.transcript ?? '').trim();
      const isFinal = msg.is_final === true;
      const speechFinal = msg.speech_final === true;
      if (!text && !(isFinal && speechFinal)) return;
      const startMs = Math.round(socketOffsetMs + (msg.start ?? 0) * 1000);
      const endMs = Math.round(socketOffsetMs + ((msg.start ?? 0) + (msg.duration ?? 0)) * 1000);
      const seg: SttSegment = { speaker, text, isFinal, startMs, endMs };
      if (alt?.confidence !== undefined) seg.confidence = alt.confidence;
      if (isFinal) seg.speechFinal = speechFinal;
      emitter.emit('segment', seg);
    } else if (msg.type === 'UtteranceEnd') {
      emitter.emit('utteranceEnd', {
        speaker,
        lastWordEndMs: Math.round(socketOffsetMs + (msg.last_word_end ?? 0) * 1000),
      });
    } else if (msg.type === 'Error' || msg.type === 'error') {
      emitter.emit('error', { speaker, message: msg.description ?? msg.message ?? 'Deepgram error' });
    }
    // SpeechStarted / Metadata: ignored
  };

  const scheduleReconnect = (reason: string) => {
    if (closing || fellBack) return;
    if (attempt >= MAX_RECONNECTS) {
      goFallback(`deepgram unavailable after ${MAX_RECONNECTS} retries: ${reason}`);
      return;
    }
    const delay = backoffMs(attempt, random);
    attempt++;
    status('reconnecting', `attempt ${attempt} in ${delay} ms: ${reason}`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void open();
    }, delay);
  };

  const open = async (): Promise<void> => {
    if (closing || fellBack) return;
    let key: string | null;
    try {
      key = await opts.getKey();
    } catch {
      key = null;
    }
    if (!key) {
      emitter.emit('error', { speaker, message: 'No Deepgram API key' });
      goFallback('no deepgram key');
      return;
    }
    if (closing || fellBack) return;
    let sock: WebSocket;
    try {
      sock = new WS(buildDeepgramUrl(opts), ['token', key]);
    } catch (err) {
      scheduleReconnect(err instanceof Error ? err.message : 'socket create failed');
      return;
    }
    ws = sock;
    sock.binaryType = 'arraybuffer';
    let opened = false;

    sock.onopen = () => {
      if (ws !== sock) return;
      opened = true;
      everOpened = true;
      preOpenFailures = 0;
      clearStable();
      stableTimer = setTimeout(() => {
        stableTimer = null;
        attempt = 0;
      }, STABLE_OPEN_MS);
      sentOnSocketMs = 0;
      status('open');
      // flush audio buffered while connecting
      const pending = buffer;
      buffer = [];
      bufferBytes = 0;
      for (const b of pending) rawSend(b);
      startKeepAlive();
      resolveFirst();
    };
    sock.onmessage = (ev: MessageEvent) => {
      if (ws === sock) handleMessage(ev.data);
    };
    sock.onerror = () => {
      if (ws === sock) emitter.emit('error', { speaker, message: 'Deepgram socket error' });
    };
    sock.onclose = (ev: CloseEvent) => {
      if (ws !== sock) return;
      ws = null;
      stopKeepAlive();
      clearStable();
      socketOffsetMs += sentOnSocketMs;
      sentOnSocketMs = 0;
      if (closing) return;
      // 1008 = policy violation / 4xx-ish auth failure → retrying with the same key is pointless
      if (!opened && (ev.code === 1008 || ev.code === 4001 || ev.code === 4003)) {
        emitter.emit('error', { speaker, message: `Deepgram rejected the connection (${ev.code})` });
        goFallback('auth rejected');
        return;
      }
      if (!everOpened) {
        preOpenFailures++;
        if (preOpenFailures >= MAX_PREOPEN_FAILURES) {
          emitter.emit('error', { speaker, message: `Deepgram connection failed ${preOpenFailures} times before opening (${ev.code}); check the key` });
          goFallback('handshake rejected');
          return;
        }
      }
      scheduleReconnect(`closed ${ev.code}${ev.reason ? ` ${ev.reason}` : ''}`);
    };
  };

  return {
    speaker,
    on: emitter.on.bind(emitter),
    connect() {
      closing = false;
      fellBack = false;
      attempt = 0;
      everOpened = false;
      preOpenFailures = 0;
      status('connecting');
      return new Promise<void>((resolve) => {
        firstOpen = { resolve };
        void open();
      });
    },
    send(pcm: ArrayBuffer) {
      if (closing || fellBack) return;
      if (ws && ws.readyState === WS_OPEN) rawSend(pcm);
      else pushBuffer(pcm);
    },
    async close() {
      if (closing) return;
      closing = true;
      stopKeepAlive();
      clearStable();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      buffer = [];
      bufferBytes = 0;
      resolveFirst();
      const sock = ws;
      if (sock && sock.readyState === WS_OPEN) {
        // CloseStream makes Deepgram flush final results, then it closes the socket itself
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1500);
          const prev = sock.onclose;
          sock.onclose = (ev: CloseEvent) => {
            clearTimeout(t);
            if (prev) prev.call(sock, ev);
            resolve();
          };
          try {
            sock.send(JSON.stringify({ type: 'CloseStream' }));
          } catch {
            clearTimeout(t);
            resolve();
          }
        });
        try {
          if (sock.readyState === WS_OPEN) sock.close(1000);
        } catch {
          /* ignore */
        }
      } else if (sock) {
        try {
          sock.close(1000);
        } catch {
          /* ignore */
        }
      }
      ws = null;
      status('closed');
    },
  };
}
