import type { IndexedFile } from '@/shared/types';

export type FileKind = IndexedFile['kind'];

export interface ParsedPage {
  /** 1-based page number for PDFs; null for formats without pages */
  page: number | null;
  text: string;
}

export interface ParsedDocument {
  pages: ParsedPage[];
}

/** A chunk ready to be stored (no ids yet). */
export interface Chunk {
  page: number | null;
  /** order within the file, 0-based */
  ord: number;
  text: string;
}

export const SUPPORTED_KINDS: readonly FileKind[] = ['pdf', 'docx', 'txt', 'md'];

export class UnsupportedFileError extends Error {
  constructor(name: string) {
    super(`Unsupported file type: "${name}". GhostPilot can index PDF, DOCX, TXT and MD files.`);
    this.name = 'UnsupportedFileError';
  }
}

/** Kind from the file extension (case-insensitive), or null when unsupported. */
export function kindFromName(name: string): FileKind | null {
  const m = /\.([A-Za-z0-9]+)$/.exec(name.trim());
  const ext = m?.[1]?.toLowerCase();
  if (ext === 'markdown') return 'md';
  return (SUPPORTED_KINDS as readonly string[]).includes(ext ?? '') ? (ext as FileKind) : null;
}

/** IndexedFile plus a status flag for the UI. `indexing` is true while a new file is being
 * indexed or when that was interrupted (hash ''); such files are excluded from search. */
export type IndexedFileStatus = IndexedFile & { indexing: boolean };
