// Word-window chunker (TECH_DESIGN §7): ~120 words, 20-word overlap, never crosses a page.
import type { Chunk, ParsedPage } from './types';

export const CHUNK_WORDS = 120;
export const OVERLAP_WORDS = 20;

export interface ChunkOptions {
  size?: number;
  overlap?: number;
}

export function chunkPages(pages: ParsedPage[], opts: ChunkOptions = {}): Chunk[] {
  const size = Math.max(1, opts.size ?? CHUNK_WORDS);
  const overlap = Math.min(Math.max(0, opts.overlap ?? OVERLAP_WORDS), size - 1);
  const step = size - overlap;
  const out: Chunk[] = [];
  let ord = 0;
  for (const p of pages) {
    const words = p.text.split(/\s+/).filter(Boolean);
    if (words.length === 0) continue;
    for (let start = 0; start < words.length; start += step) {
      const end = Math.min(start + size, words.length);
      out.push({ page: p.page, ord: ord++, text: words.slice(start, end).join(' ') });
      if (end === words.length) break;
    }
  }
  return out;
}
