import { describe, expect, it } from 'vitest';
import { chunkPages, CHUNK_WORDS, OVERLAP_WORDS } from '@/engine/knowledge/chunk';

const words = (n: number, prefix = 'w') => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(' ');

describe('chunkPages', () => {
  it('makes ~120-word chunks with 20-word overlap', () => {
    const chunks = chunkPages([{ page: null, text: words(300) }]);
    expect(CHUNK_WORDS).toBe(120);
    expect(OVERLAP_WORDS).toBe(20);
    // starts at 0, 100, 200 -> last ends at 300
    expect(chunks.map((c) => c.text.split(' ').length)).toEqual([120, 120, 100]);
    expect(chunks[0]!.text.split(' ').slice(-20)).toEqual(chunks[1]!.text.split(' ').slice(0, 20));
    expect(chunks[1]!.text.startsWith('w100 ')).toBe(true);
    expect(chunks.at(-1)!.text.endsWith('w299')).toBe(true);
    expect(chunks.map((c) => c.ord)).toEqual([0, 1, 2]);
  });

  it('never crosses pages and keeps page numbers and global order', () => {
    const chunks = chunkPages([
      { page: 1, text: words(130, 'a') },
      { page: 2, text: words(10, 'b') },
      { page: 3, text: '' },
      { page: 4, text: words(5, 'd') },
    ]);
    expect(chunks.map((c) => [c.page, c.ord])).toEqual([[1, 0], [1, 1], [2, 2], [4, 3]]);
    expect(chunks[1]!.text).toBe(Array.from({ length: 30 }, (_, i) => `a${i + 100}`).join(' '));
    expect(chunks[2]!.text).toBe(words(10, 'b'));
    for (const c of chunks) expect(c.text.includes('a') && c.text.includes('b')).toBe(false);
  });

  it('normalizes whitespace and handles exact sizes', () => {
    expect(chunkPages([{ page: null, text: '  one\n\n two\tthree  ' }])).toEqual([{ page: null, ord: 0, text: 'one two three' }]);
    expect(chunkPages([{ page: null, text: words(120) }])).toHaveLength(1);
    expect(chunkPages([{ page: null, text: words(121) }])).toHaveLength(2);
    expect(chunkPages([])).toEqual([]);
  });

  it('accepts custom sizes and clamps a bad overlap', () => {
    expect(chunkPages([{ page: null, text: words(10) }], { size: 4, overlap: 1 }).map((c) => c.text)).toEqual([
      'w0 w1 w2 w3', 'w3 w4 w5 w6', 'w6 w7 w8 w9',
    ]);
    expect(chunkPages([{ page: null, text: words(3) }], { size: 2, overlap: 5 })).toHaveLength(2);
  });
});
