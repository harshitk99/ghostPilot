// files + chunks tables. No BEGIN/COMMIT: plugin-sql runs on a connection pool, so a transaction
// cannot be held across calls. Callers order writes so a half-finished index is detected and redone
// (new chunks are inserted before old ones are deleted; a new file keeps hash '' until done).
import type { SqlExecutor } from '@/engine/contracts';
import type { IndexedFile } from '@/shared/types';
import type { Chunk, IndexedFileStatus } from '@/engine/knowledge/types';

interface FileRow {
  id: number;
  path: string;
  name: string;
  hash: string;
  size: number;
  kind: IndexedFile['kind'];
  indexed_at: number;
  chunk_count: number;
}

const FILE_COLS = 'id, path, name, hash, size, kind, indexed_at, chunk_count';
/** 4 params per row; 200 rows = 800 params, under SQLite's old 999 limit. */
const INSERT_BATCH = 200;

function toFile(r: FileRow): IndexedFileStatus {
  return {
    id: r.id,
    path: r.path,
    name: r.name,
    hash: r.hash,
    size: r.size,
    kind: r.kind,
    indexedAt: r.indexed_at,
    chunkCount: r.chunk_count,
    indexing: r.hash === '',
  };
}

export async function getFileByPath(db: SqlExecutor, path: string): Promise<IndexedFileStatus | null> {
  const rows = await db.select<FileRow>(`SELECT ${FILE_COLS} FROM files WHERE path = ?`, [path]);
  return rows[0] ? toFile(rows[0]) : null;
}

export async function getFileById(db: SqlExecutor, id: number): Promise<IndexedFileStatus | null> {
  const rows = await db.select<FileRow>(`SELECT ${FILE_COLS} FROM files WHERE id = ?`, [id]);
  return rows[0] ? toFile(rows[0]) : null;
}

export async function listFiles(db: SqlExecutor): Promise<IndexedFileStatus[]> {
  const rows = await db.select<FileRow>(`SELECT ${FILE_COLS} FROM files ORDER BY name COLLATE NOCASE, id`);
  return rows.map(toFile);
}

/** Insert a file row with an empty hash (marks "indexing in progress"); returns its id. */
export async function insertPendingFile(
  db: SqlExecutor,
  f: { path: string; name: string; size: number; kind: IndexedFile['kind']; indexedAt: number },
): Promise<number> {
  const r = await db.execute(
    `INSERT INTO files (path, name, hash, size, kind, indexed_at, chunk_count) VALUES (?, ?, '', ?, ?, ?, 0)`,
    [f.path, f.name, f.size, f.kind, f.indexedAt],
  );
  if (r.lastInsertId != null && r.lastInsertId > 0) return r.lastInsertId;
  const row = await getFileByPath(db, f.path);
  if (!row) throw new Error(`failed to insert file row for ${f.path}`);
  return row.id;
}

export async function finishFile(
  db: SqlExecutor,
  id: number,
  f: { name: string; hash: string; size: number; kind: IndexedFile['kind']; indexedAt: number; chunkCount: number },
): Promise<void> {
  await db.execute(
    'UPDATE files SET name = ?, hash = ?, size = ?, kind = ?, indexed_at = ?, chunk_count = ? WHERE id = ?',
    [f.name, f.hash, f.size, f.kind, f.indexedAt, f.chunkCount, id],
  );
}

/**
 * Insert the new chunks first, then delete the old ones, so a failed insert leaves the previous
 * index intact. Without AUTOINCREMENT SQLite assigns rowid = max(rowid) + 1, so every new chunk id
 * is greater than every existing one and `id <= oldMax` selects exactly the old generation.
 * FTS stays in sync through the triggers.
 */
export async function replaceChunks(db: SqlExecutor, fileId: number, chunks: Chunk[]): Promise<void> {
  const rows = await db.select<{ maxId: number | null }>('SELECT max(id) AS maxId FROM chunks WHERE file_id = ?', [fileId]);
  const oldMax = rows[0]?.maxId ?? null;
  try {
    for (let i = 0; i < chunks.length; i += INSERT_BATCH) {
      const batch = chunks.slice(i, i + INSERT_BATCH);
      const params: unknown[] = [];
      for (const c of batch) params.push(fileId, c.page, c.ord, c.text);
      await db.execute(
        `INSERT INTO chunks (file_id, page, ord, text) VALUES ${batch.map(() => '(?, ?, ?, ?)').join(', ')}`,
        params,
      );
    }
  } catch (e) {
    // Roll back the partial new generation; keep the old one.
    if (oldMax == null) await db.execute('DELETE FROM chunks WHERE file_id = ?', [fileId]);
    else await db.execute('DELETE FROM chunks WHERE file_id = ? AND id > ?', [fileId, oldMax]);
    throw e;
  }
  if (oldMax != null) await db.execute('DELETE FROM chunks WHERE file_id = ? AND id <= ?', [fileId, oldMax]);
}

export async function deleteFile(db: SqlExecutor, id: number): Promise<void> {
  // Chunks first so the FTS delete trigger fires even if foreign_keys is off on this connection.
  await db.execute('DELETE FROM chunks WHERE file_id = ?', [id]);
  await db.execute('DELETE FROM files WHERE id = ?', [id]);
}
