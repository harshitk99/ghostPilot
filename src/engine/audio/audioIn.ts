// AudioIn: takes 20 ms frames from the Rust audio Channel and hands them to the right STT stream.
// Converts serde Vec<i16> (number[]) to Int16 PCM bytes, batches N frames per send, drops frames
// for a speaker whose stream is closed (or missing), and emits a cheap RMS level per speaker for a UI meter.

import type { AudioFrame } from '@/shared/native';
import type { Speaker } from '@/shared/types';
import type { Emitter, SttStream } from '../contracts';
import { TypedEmitter } from '../emitter';

export interface AudioLevel {
  speaker: Speaker;
  /** RMS of the batch, 0..1 (1 = full scale) */
  rms: number;
  /** RMS in dBFS, -100..0 */
  dbfs: number;
}

export interface AudioInEvents extends Record<string, unknown> {
  level: AudioLevel;
}

export interface AudioInOptions {
  streams: Record<Speaker, SttStream | undefined>;
  /** frames per send (20 ms each). Default 2 = 40 ms. */
  batchFrames?: number;
}

export interface AudioIn extends Emitter<AudioInEvents> {
  onFrame(f: AudioFrame): void;
  /** send any partially filled batch now */
  flush(): void;
  /** unsubscribe from stream status events */
  dispose(): void;
}

interface Lane {
  stream: SttStream | undefined;
  closed: boolean;
  pending: number[][];
  unsub?: () => void;
}

export function rmsOf(samples: ArrayLike<number>): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = (samples[i] as number) / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / samples.length);
}

export function toDbfs(rms: number): number {
  if (rms <= 0) return -100;
  return Math.max(-100, 20 * Math.log10(rms));
}

/** Pack frames of Int16 samples into one little-endian Int16 PCM ArrayBuffer. */
export function framesToPcm(frames: number[][]): ArrayBuffer {
  let total = 0;
  for (const f of frames) total += f.length;
  const out = new Int16Array(total);
  let o = 0;
  for (const f of frames) {
    for (let i = 0; i < f.length; i++) {
      const v = f[i] as number;
      out[o++] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
    }
  }
  return out.buffer;
}

export function createAudioIn({ streams, batchFrames = 2 }: AudioInOptions): AudioIn {
  const n = Math.max(1, Math.floor(batchFrames));
  const emitter = new TypedEmitter<AudioInEvents>();

  const makeLane = (stream: SttStream | undefined): Lane => {
    const lane: Lane = { stream, closed: false, pending: [] };
    if (stream) {
      lane.unsub = stream.on('status', (s) => {
        lane.closed = s.state === 'closed';
        if (lane.closed) lane.pending = [];
      });
    }
    return lane;
  };
  const lanes: Record<Speaker, Lane> = { A: makeLane(streams.A), B: makeLane(streams.B) };

  const send = (speaker: Speaker) => {
    const lane = lanes[speaker];
    if (lane.pending.length === 0) return;
    const frames = lane.pending;
    lane.pending = [];
    let sum = 0;
    let count = 0;
    for (const f of frames) {
      for (let i = 0; i < f.length; i++) {
        const v = (f[i] as number) / 32768;
        sum += v * v;
      }
      count += f.length;
    }
    const rms = count ? Math.sqrt(sum / count) : 0;
    emitter.emit('level', { speaker, rms, dbfs: toDbfs(rms) });
    if (!lane.stream || lane.closed) return;
    lane.stream.send(framesToPcm(frames));
  };

  return {
    on: emitter.on.bind(emitter),
    onFrame(f) {
      const lane = lanes[f.speaker];
      if (!lane || !lane.stream || lane.closed) return;
      lane.pending.push(f.pcm);
      if (lane.pending.length >= n) send(f.speaker);
    },
    flush() {
      send('A');
      send('B');
    },
    dispose() {
      lanes.A.unsub?.();
      lanes.B.unsub?.();
      emitter.removeAll();
    },
  };
}
