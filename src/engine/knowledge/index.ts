// KnowledgeService: index user files (parse + chunk, ideally in a Web Worker) into SQLite and run
// FTS5 search. File bytes come from an injected reader (plugin-fs in the app, fs in tests).
import type { KnowledgeService, SqlExecutor } from '@/engine/contracts';
import {
  deleteFile,
  finishFile,
  getFileByPath,
  insertPendingFile,
  listFiles,
  replaceChunks,
} from '@/engine/db/files';
import { chunkPages } from './chunk';
import { parseDocument } from './parse';
import { searchChunks } from './search';
import type { Chunk, FileKind, IndexedFileStatus } from './types';
import { kindFromName, UnsupportedFileError } from './types';

export type ParseFn = (name: string, kind: FileKind, bytes: Uint8Array) => Promise<Chunk[]>;

export interface KnowledgeServiceOptions {
  db: SqlExecutor;
  readFile: (path: string) => Promise<Uint8Array>;
  /** parse + chunk off the UI thread (see worker-client.ts); default: in-process */
  parseInWorker?: ParseFn;
  now?: () => number;
}

export const parseAndChunk: ParseFn = async (name, kind, bytes) => chunkPages((await parseDocument(name, kind, bytes)).pages);

export function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  let hex = '';
  for (const b of new Uint8Array(digest)) hex += b.toString(16).padStart(2, '0');
  return hex;
}

/** KnowledgeService whose file results carry an `indexing` flag (assignable to the contract). */
export interface KnowledgeServiceWithStatus extends KnowledgeService {
  indexFile(path: string): Promise<IndexedFileStatus>;
  listFiles(): Promise<IndexedFileStatus[]>;
}

export function createKnowledgeService(opts: KnowledgeServiceOptions): KnowledgeServiceWithStatus {
  const { db, readFile } = opts;
  const parse = opts.parseInWorker ?? parseAndChunk;
  const now = opts.now ?? Date.now;
  // Serialize writes so two indexFile calls never interleave their chunk replacement.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
  };

  async function indexFileNow(path: string): Promise<IndexedFileStatus> {
    const name = baseName(path);
    const kind = kindFromName(name);
    if (!kind) throw new UnsupportedFileError(name);

    const bytes = await readFile(path);
    const hash = await sha256Hex(bytes);
    const existing = await getFileByPath(db, path);
    if (existing && existing.hash === hash) return existing; // unchanged: skip (doc §7)

    // Parse before touching the DB so a broken file leaves the previous index intact.
    let chunks: Chunk[];
    try {
      chunks = await parse(name, kind, bytes);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(`Could not read "${name}": ${msg}`, { cause: e });
    }
    if (chunks.length === 0) {
      throw new Error(`No text found in "${name}". Scanned PDFs (images only) are not supported.`);
    }

    const indexedAt = now();
    const done = { name, hash, size: bytes.byteLength, kind, indexedAt, chunkCount: chunks.length };
    if (existing) {
      // Old chunks and old hash stay live until the new chunks are fully in (replaceChunks rolls
      // back a partial insert), so a failed re-index keeps the previous index searchable.
      await replaceChunks(db, existing.id, chunks);
      await finishFile(db, existing.id, done);
      return { id: existing.id, path, ...done, indexing: false };
    }
    // New file: hash '' (indexing) hides it from search until every chunk is in.
    const fileId = await insertPendingFile(db, { path, name, size: bytes.byteLength, kind, indexedAt });
    try {
      await replaceChunks(db, fileId, chunks);
    } catch (e) {
      await deleteFile(db, fileId).catch(() => undefined);
      throw e;
    }
    await finishFile(db, fileId, done);
    return { id: fileId, path, ...done, indexing: false };
  }

  return {
    search: (question, limit = 4) => searchChunks(db, question, limit),
    indexFile: (path) => serial(() => indexFileNow(path)),
    removeFile: (fileId) => serial(() => deleteFile(db, fileId)),
    listFiles: () => listFiles(db),
  };
}

export { buildFtsQuery, searchChunks } from './search';
export { chunkPages } from './chunk';
export { parseDocument } from './parse';
export { kindFromName, UnsupportedFileError } from './types';
export type { Chunk, FileKind, IndexedFileStatus } from './types';
