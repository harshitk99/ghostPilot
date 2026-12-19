// Fallback STT: Groq Whisper over HTTP. A simple energy VAD splits the audio into utterances
// (silence >= 600 ms), each utterance is encoded as a WAV in memory (never written to disk) and
// POSTed to Groq. Emits one final segment (speechFinal) then an utteranceEnd per utterance.
// No partials: this path is slower than Deepgram and only used when Deepgram is unavailable.

import type { Speaker, SttSegment } from '@/shared/types';
import type { SttOptions, SttStream, SttStreamEvents } from '../contracts';
import { TypedEmitter } from '../emitter';

export const GROQ_TRANSCRIBE_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
export const GROQ_WHISPER_MODEL = 'whisper-large-v3-turbo';
const SAMPLE_RATE = 16000;
const SAMPLES_PER_MS = SAMPLE_RATE / 1000;

export interface GroqWhisperOptions extends Omit<SttOptions, 'WebSocketImpl' | 'model' | 'endpointingMs' | 'utteranceEndMs'> {
  /** plugin-http fetch in the app, mocked in tests */
  fetch: typeof globalThis.fetch;
  /** Groq key getter (SttOptions.getKey is the Groq key here) */
  model?: string;
  /** silence that ends an utterance, default 600 ms */
  minSilenceMs?: number;
  /** RMS (Int16 units) above which a 20 ms window counts as speech, default 500 */
  energyThreshold?: number;
  /** utterances shorter than this much speech are dropped as noise, default 250 ms */
  minSpeechMs?: number;
  /** force a split after this long, default 20 s */
  maxUtteranceMs?: number;
  /** audio kept before speech onset, default 200 ms */
  preRollMs?: number;
  /** session time (ms) of the first sample this stream receives; added to every timestamp.
   *  Set when taking over from Deepgram mid-session so the session clock stays continuous. */
  startOffsetMs?: number;
}

/** 16 kHz mono 16-bit PCM WAV. */
export function encodeWav(samples: Int16Array, sampleRate = SAMPLE_RATE): ArrayBuffer {
  const dataBytes = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buf);
  const str = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  str(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, dataBytes, true);
  new Int16Array(buf, 44).set(samples);
  return buf;
}

const WINDOW = 320; // 20 ms

export function createGroqWhisperStream(opts: GroqWhisperOptions): SttStream {
  const speaker: Speaker = opts.speaker;
  const emitter = new TypedEmitter<SttStreamEvents>();
  const minSilenceMs = opts.minSilenceMs ?? 600;
  const threshold = opts.energyThreshold ?? 500;
  const minSpeechMs = opts.minSpeechMs ?? 250;
  const maxUtteranceMs = opts.maxUtteranceMs ?? 20000;
  const preRollWindows = Math.round((opts.preRollMs ?? 200) / 20);
  const language = opts.language.split('-')[0] || 'en';
  const offsetMs = opts.startOffsetMs ?? 0;

  let open = false;
  /** samples processed since the stream started (stream clock) */
  let clock = 0;
  /** leftover samples (< 1 window) from the last send */
  let carry = new Int16Array(0);
  let preRoll: Int16Array[] = [];
  let utter: Int16Array[] | null = null;
  let utterStart = 0;
  let speechWindows = 0;
  let silenceWindows = 0;
  let lastSpeechEnd = 0;
  let chain: Promise<void> = Promise.resolve();

  const status = (state: SttStreamEvents['status']['state'], detail?: string) =>
    emitter.emit('status', detail === undefined ? { speaker, state } : { speaker, state, detail });

  const transcribe = async (samples: Int16Array, startMs: number, endMs: number) => {
    let key: string | null = null;
    try {
      key = await opts.getKey();
    } catch {
      key = null;
    }
    if (!key) {
      emitter.emit('error', { speaker, message: 'No Groq API key for Whisper fallback' });
      return;
    }
    const form = new FormData();
    form.append('file', new Blob([encodeWav(samples)], { type: 'audio/wav' }), 'audio.wav');
    form.append('model', opts.model ?? GROQ_WHISPER_MODEL);
    if (language !== 'multi') form.append('language', language); // multi: let Whisper detect it
    form.append('response_format', 'json');
    form.append('temperature', '0');
    try {
      const res = await opts.fetch(GROQ_TRANSCRIBE_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}` },
        body: form,
      });
      if (!res.ok) {
        emitter.emit('error', { speaker, message: `Groq Whisper HTTP ${res.status}` });
        return;
      }
      const body = (await res.json()) as { text?: string };
      const text = (body.text ?? '').trim();
      if (text) {
        const seg: SttSegment = { speaker, text, isFinal: true, startMs, endMs, speechFinal: true };
        emitter.emit('segment', seg);
      }
      emitter.emit('utteranceEnd', { speaker, lastWordEndMs: endMs });
    } catch (err) {
      emitter.emit('error', { speaker, message: `Groq Whisper request failed: ${err instanceof Error ? err.message : String(err)}` });
    }
  };

  const finishUtterance = () => {
    if (!utter) return;
    const parts = utter;
    utter = null;
    const speechMs = speechWindows * 20;
    speechWindows = 0;
    silenceWindows = 0;
    if (speechMs < minSpeechMs) return;
    let total = 0;
    for (const p of parts) total += p.length;
    const samples = new Int16Array(total);
    let o = 0;
    for (const p of parts) {
      samples.set(p, o);
      o += p.length;
    }
    const startMs = Math.round(offsetMs + utterStart / SAMPLES_PER_MS);
    const endMs = Math.round(offsetMs + lastSpeechEnd / SAMPLES_PER_MS);
    chain = chain.then(() => transcribe(samples, startMs, endMs));
  };

  const processWindow = (w: Int16Array) => {
    let sum = 0;
    for (let i = 0; i < w.length; i++) {
      const s = w[i] as number;
      sum += s * s;
    }
    const rms = Math.sqrt(sum / w.length);
    const isSpeech = rms >= threshold;
    const winStart = clock;
    clock += w.length;
    if (utter) {
      utter.push(w);
      if (isSpeech) {
        speechWindows++;
        silenceWindows = 0;
        lastSpeechEnd = clock;
      } else {
        silenceWindows++;
      }
      if (silenceWindows * 20 >= minSilenceMs || (clock - utterStart) / SAMPLES_PER_MS >= maxUtteranceMs) {
        finishUtterance();
      }
    } else if (isSpeech) {
      utter = [...preRoll, w];
      utterStart = winStart - preRoll.reduce((n, p) => n + p.length, 0);
      preRoll = [];
      speechWindows = 1;
      silenceWindows = 0;
      lastSpeechEnd = clock;
    } else {
      preRoll.push(w);
      if (preRoll.length > preRollWindows) preRoll.shift();
    }
  };

  return {
    speaker,
    on: emitter.on.bind(emitter),
    async connect() {
      open = true;
      status('open', 'groq-whisper');
    },
    send(pcm: ArrayBuffer) {
      if (!open) return;
      const incoming = new Int16Array(pcm);
      let data: Int16Array;
      if (carry.length) {
        data = new Int16Array(carry.length + incoming.length);
        data.set(carry);
        data.set(incoming, carry.length);
      } else {
        data = incoming;
      }
      let i = 0;
      for (; i + WINDOW <= data.length; i += WINDOW) processWindow(data.slice(i, i + WINDOW));
      carry = data.slice(i);
    },
    async close() {
      if (!open) return;
      open = false;
      finishUtterance();
      await chain;
      status('closed');
    },
  };
}
