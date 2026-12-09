import { describe, expect, it } from 'vitest';
import type { SttStream, SttStreamEvents } from '@/engine/contracts';
import { TypedEmitter } from '@/engine/emitter';
import { createAudioIn, framesToPcm, rmsOf, type AudioLevel } from '@/engine/audio/audioIn';
import type { AudioFrame } from '@/shared/native';

class Sink extends TypedEmitter<SttStreamEvents> implements SttStream {
  sent: Int16Array[] = [];
  constructor(public speaker: 'A' | 'B') {
    super();
  }
  async connect() {}
  send(pcm: ArrayBuffer) {
    this.sent.push(new Int16Array(pcm));
  }
  async close() {}
}

const frame = (speaker: 'A' | 'B', seq: number, v: number): AudioFrame => ({
  speaker,
  seq,
  tMs: seq * 20,
  pcm: new Array<number>(320).fill(v),
});

describe('audioIn', () => {
  it('packs number[] into little-endian Int16 bytes', () => {
    const buf = framesToPcm([[1, -2], [32767, -32768, 40000]]);
    expect(buf.byteLength).toBe(10);
    expect(Array.from(new Int16Array(buf))).toEqual([1, -2, 32767, -32768, 32767]);
    expect(new DataView(buf).getInt16(2, true)).toBe(-2);
  });

  it('batches N frames per send and routes by speaker', () => {
    const A = new Sink('A');
    const B = new Sink('B');
    const io = createAudioIn({ streams: { A, B }, batchFrames: 3 });
    for (let i = 0; i < 7; i++) io.onFrame(frame('A', i, i));
    io.onFrame(frame('B', 0, 9));
    expect(A.sent).toHaveLength(2);
    expect(A.sent[0]).toHaveLength(960);
    expect(A.sent[1]![0]).toBe(3);
    expect(B.sent).toHaveLength(0);
    io.flush();
    expect(A.sent).toHaveLength(3);
    expect(A.sent[2]).toHaveLength(320);
    expect(B.sent).toHaveLength(1);
    expect(B.sent[0]![0]).toBe(9);
    io.flush();
    expect(A.sent).toHaveLength(3);
  });

  it('defaults to 2 frames (40 ms) per send', () => {
    const A = new Sink('A');
    const io = createAudioIn({ streams: { A, B: undefined } });
    io.onFrame(frame('A', 0, 1));
    expect(A.sent).toHaveLength(0);
    io.onFrame(frame('A', 1, 1));
    expect(A.sent).toHaveLength(1);
    expect(A.sent[0]).toHaveLength(640);
  });

  it('drops frames for a missing or closed stream', () => {
    const A = new Sink('A');
    const io = createAudioIn({ streams: { A, B: undefined }, batchFrames: 1 });
    io.onFrame(frame('B', 0, 1)); // no B stream: ignored
    A.emit('status', { speaker: 'A', state: 'closed' });
    io.onFrame(frame('A', 0, 1));
    expect(A.sent).toHaveLength(0);
    A.emit('status', { speaker: 'A', state: 'open' });
    io.onFrame(frame('A', 1, 1));
    expect(A.sent).toHaveLength(1);
  });

  it('emits an RMS level per batch', () => {
    const A = new Sink('A');
    const io = createAudioIn({ streams: { A, B: undefined }, batchFrames: 1 });
    const levels: AudioLevel[] = [];
    io.on('level', (l) => levels.push(l));
    io.onFrame(frame('A', 0, 16384));
    io.onFrame(frame('A', 1, 0));
    expect(levels[0]!.speaker).toBe('A');
    expect(levels[0]!.rms).toBeCloseTo(0.5, 5);
    expect(levels[0]!.dbfs).toBeCloseTo(-6.02, 1);
    expect(levels[1]).toEqual({ speaker: 'A', rms: 0, dbfs: -100 });
    expect(rmsOf([])).toBe(0);
  });
});
