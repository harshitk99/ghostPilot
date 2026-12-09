import { describe, expect, it, vi } from 'vitest';
import type { SttStreamEvents } from '@/engine/contracts';
import { createGroqWhisperStream, encodeWav, GROQ_TRANSCRIBE_URL } from '@/engine/stt/groqWhisper';
import type { SttSegment } from '@/shared/types';

/** ms of audio at a constant amplitude (0 = silence) */
function tone(ms: number, amp: number): ArrayBuffer {
  const a = new Int16Array(ms * 16);
  for (let i = 0; i < a.length; i++) a[i] = i % 2 ? amp : -amp;
  return a.buffer;
}

function setup(texts: string[], over: { ok?: boolean; key?: string | null; startOffsetMs?: number } = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const text = texts.shift() ?? '';
    return new Response(JSON.stringify({ text }), { status: over.ok === false ? 500 : 200 });
  });
  const s = createGroqWhisperStream({
    speaker: 'A',
    language: 'en-IN',
    getKey: async () => (over.key === undefined ? 'gsk-test' : over.key),
    fetch: fetchMock as unknown as typeof fetch,
    ...(over.startOffsetMs === undefined ? {} : { startOffsetMs: over.startOffsetMs }),
  });
  const events: (SttSegment | SttStreamEvents['utteranceEnd'] | SttStreamEvents['error'])[] = [];
  const segs: SttSegment[] = [];
  const ends: SttStreamEvents['utteranceEnd'][] = [];
  const errors: SttStreamEvents['error'][] = [];
  s.on('segment', (x) => {
    segs.push(x);
    events.push(x);
  });
  s.on('utteranceEnd', (x) => {
    ends.push(x);
    events.push(x);
  });
  s.on('error', (x) => errors.push(x));
  return { s, calls, fetchMock, segs, ends, errors, events };
}

const settle = () => new Promise<void>((r) => setTimeout(r, 0));

describe('encodeWav', () => {
  it('writes a valid 16 kHz mono 16-bit header', () => {
    const buf = encodeWav(new Int16Array([1, -1, 3]));
    const v = new DataView(buf);
    const str = (o: number, n: number) => String.fromCharCode(...new Uint8Array(buf, o, n));
    expect(str(0, 4)).toBe('RIFF');
    expect(str(8, 4)).toBe('WAVE');
    expect(v.getUint32(24, true)).toBe(16000);
    expect(v.getUint16(22, true)).toBe(1);
    expect(v.getUint16(34, true)).toBe(16);
    expect(v.getUint32(40, true)).toBe(6);
    expect(buf.byteLength).toBe(50);
    expect(v.getInt16(46, true)).toBe(-1);
  });
});

describe('createGroqWhisperStream', () => {
  it('splits utterances on >= 600 ms silence and posts each as multipart WAV', async () => {
    const h = setup(['What is the ETA?', 'And the budget?']);
    await h.s.connect();
    h.s.send(tone(300, 0)); // leading silence
    h.s.send(tone(1000, 3000)); // speech 300..1300
    h.s.send(tone(500, 0)); // short pause: not a split
    h.s.send(tone(400, 3000)); // speech 1800..2200
    expect(h.fetchMock).not.toHaveBeenCalled();
    h.s.send(tone(700, 0)); // split
    await settle();
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    const { url, init } = h.calls[0]!;
    expect(url).toBe(GROQ_TRANSCRIBE_URL);
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer gsk-test');
    const form = init.body as FormData;
    expect(form.get('model')).toBe('whisper-large-v3-turbo');
    expect(form.get('language')).toBe('en');
    const file = form.get('file') as File;
    expect(file.type).toBe('audio/wav');
    // 200 ms pre-roll + 1000 + 500 + 400 + 600 ms of trailing silence until the split
    expect(file.size).toBe(44 + 2700 * 32);

    h.s.send(tone(500, 4000));
    await h.s.close(); // flushes the open utterance
    expect(h.fetchMock).toHaveBeenCalledTimes(2);
    expect(h.segs).toEqual([
      { speaker: 'A', text: 'What is the ETA?', isFinal: true, startMs: 100, endMs: 2200, speechFinal: true },
      { speaker: 'A', text: 'And the budget?', isFinal: true, startMs: 2800, endMs: 3400, speechFinal: true },
    ]);
    expect(h.ends).toEqual([
      { speaker: 'A', lastWordEndMs: 2200 },
      { speaker: 'A', lastWordEndMs: 3400 },
    ]);
    // segment always comes before its utteranceEnd
    expect(h.events.map((e) => ('text' in e ? 'seg' : 'end'))).toEqual(['seg', 'end', 'seg', 'end']);
  });

  it('drops blips shorter than the minimum speech length', async () => {
    const h = setup(['noise']);
    await h.s.connect();
    h.s.send(tone(100, 5000));
    h.s.send(tone(800, 0));
    await h.s.close();
    expect(h.fetchMock).not.toHaveBeenCalled();
  });

  it('handles frames not aligned to the 20 ms window', async () => {
    const h = setup(['hello there team']);
    await h.s.connect();
    for (let i = 0; i < 100; i++) h.s.send(new Int16Array(new Int16Array(150).fill(3000)).buffer);
    h.s.send(tone(700, 0));
    await h.s.close();
    expect(h.segs).toHaveLength(1);
  });

  it('reports HTTP errors and a missing key without throwing', async () => {
    const h = setup(['x'], { ok: false });
    await h.s.connect();
    h.s.send(tone(500, 3000));
    await h.s.close();
    expect(h.errors[0]?.message).toContain('HTTP 500');
    expect(h.segs).toHaveLength(0);

    const k = setup(['x'], { key: null });
    await k.s.connect();
    k.s.send(tone(500, 3000));
    await k.s.close();
    expect(k.fetchMock).not.toHaveBeenCalled();
    expect(k.errors[0]?.message).toContain('No Groq API key');
  });

  it('adds startOffsetMs to every timestamp', async () => {
    const h = setup(['hello again team'], { startOffsetMs: 900_000 });
    await h.s.connect();
    h.s.send(tone(300, 0));
    h.s.send(tone(500, 3000));
    h.s.send(tone(700, 0));
    await h.s.close();
    expect(h.segs[0]).toMatchObject({ startMs: 900_100, endMs: 900_800 });
    expect(h.ends).toEqual([{ speaker: 'A', lastWordEndMs: 900_800 }]);
  });
});
