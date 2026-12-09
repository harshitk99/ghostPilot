// Shared fakes for the session integration test (tests/engine/session.test.ts).
// One mutable `env` object the vi.mock factories read, reset by the test before each case.
import { vi } from 'vitest';
import type Database from 'better-sqlite3';
import type { SqlExecutor, SttStream, SttStreamEvents, SttOptions, StreamTextRequest } from '@/engine/contracts';
import type { AudioFrame, AudioStartArgs } from '@/shared/native';
import { TypedEmitter } from '@/engine/emitter';

/* ---------------- STT ---------------- */

export class FakeSttStream extends TypedEmitter<SttStreamEvents> implements SttStream {
  bytes = 0;
  closed = false;
  connected = false;
  constructor(readonly speaker: SttOptions['speaker']) {
    super();
  }
  async connect() {
    this.connected = true;
    this.emit('status', { speaker: this.speaker, state: 'open' });
  }
  send(pcm: ArrayBuffer) {
    if (!this.closed) this.bytes += pcm.byteLength;
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.emit('status', { speaker: this.speaker, state: 'closed' });
  }
  /** a final segment (speechFinal = Deepgram endpointing pause) */
  say(text: string, startMs: number, endMs: number, speechFinal = true) {
    this.emit('segment', { speaker: this.speaker, text, isFinal: true, speechFinal, startMs, endMs });
  }
  utteranceEnd(lastWordEndMs: number) {
    this.emit('utteranceEnd', { speaker: this.speaker, lastWordEndMs });
  }
}

/* ---------------- LLM ---------------- */

export const FEEDBACK = { verdict: 'improve', youSaid: 'next Friday', issue: 'It is this Friday.', better: 'Say this Friday.', source: null } as const;
export const SUMMARY = { keyPoints: ['Q3 report deadline discussed'], decisions: [], todos: [], followUps: [] };

export function makeFakeRouter(tokens: string[], ctl: { failStreams: number } = { failStreams: 0 }) {
  const calls = { streamText: [] as StreamTextRequest[], generateObject: [] as string[], objectPrompts: [] as string[], clearKeyCache: 0 };
  const router = {
    calls,
    async streamText(req: StreamTextRequest) {
      calls.streamText.push(req);
      if (ctl.failStreams > 0) {
        ctl.failStreams--;
        throw new Error('model down');
      }
      const signal = req.signal;
      async function* gen() {
        for (const t of tokens) {
          await new Promise((r) => setTimeout(r, 1));
          if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          yield t;
        }
      }
      return { textStream: gen(), provider: 'groq' as const, model: 'fake-live', firstTokenMs: Promise.resolve(1) };
    },
    async generateObject(req: StreamTextRequest & { schema: { safeParse: (v: unknown) => { success: boolean; data?: unknown } } }) {
      calls.generateObject.push(req.tier ?? '');
      calls.objectPrompts.push(`${req.system ?? ''}\n${req.prompt ?? ''}`);
      // match by shape: vi.resetModules() gives the code under test its own schema instances
      const fb = req.schema.safeParse({ ...FEEDBACK });
      const object = fb.success ? fb.data : req.schema.safeParse({ ...SUMMARY }).data;
      if (object === undefined) throw new Error('fake router: unknown schema');
      return { object, provider: 'groq' as const, model: 'fake', ms: 5 };
    },
    async yesNo() {
      return true;
    },
    async warmUp() {},
    clearKeyCache() {
      calls.clearKeyCache++;
    },
  };
  return router;
}

/* ---------------- shared env read by the vi.mock factories ---------------- */

export interface Env {
  raw: Database.Database | null;
  db: SqlExecutor | null;
  streams: FakeSttStream[];
  onFrame: ((f: AudioFrame) => void) | null;
  audioStartArgs: AudioStartArgs[];
  audioStop: number;
  listeners: { event: string; unlistened: boolean }[];
  hidden: number;
  router: ReturnType<typeof makeFakeRouter> | null;
  routers: ReturnType<typeof makeFakeRouter>[];
  tokens: string[];
  /** the next N streamText calls reject */
  failStreams: number;
}

export function freshEnv(): Env {
  return {
    raw: null,
    db: null,
    streams: [],
    onFrame: null,
    audioStartArgs: [],
    audioStop: 0,
    listeners: [],
    hidden: 0,
    router: null,
    routers: [],
    tokens: ['The deadline ', 'is this ', 'Friday.'],
    failStreams: 0,
  };
}

export function makeListen(env: () => Env) {
  return vi.fn(async (event: string) => {
    const rec = { event, unlistened: false };
    env().listeners.push(rec);
    return () => {
      rec.unlistened = true;
    };
  });
}

/** n frames of 20 ms for a speaker */
export function pushFrames(env: Env, speaker: 'A' | 'B', n: number, startSeq = 0) {
  for (let i = 0; i < n; i++) {
    env.onFrame?.({ speaker, seq: startSeq + i, tMs: (startSeq + i) * 20, pcm: new Array(320).fill(100) });
  }
}
