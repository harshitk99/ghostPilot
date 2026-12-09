import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { splitSqlStatements } from '@/engine/db/migrate';
import { openTestDb, readMigrations } from './sqlite';

describe('migration 0001_init.sql', () => {
  it('runs in one go (exec, like sqlx raw_sql) and is idempotent', () => {
    const raw = new Database(':memory:');
    const sql = readMigrations()[0]!;
    raw.exec(sql);
    raw.exec(sql);
    const names = raw
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','trigger','index') ORDER BY name")
      .all()
      .map((r) => (r as { name: string }).name);
    for (const n of ['sessions', 'turns', 'questions', 'answers', 'feedback', 'files', 'chunks', 'chunks_fts']) {
      expect(names).toContain(n);
    }
    for (const n of ['chunks_ai', 'chunks_ad', 'chunks_au', 'idx_turns_session', 'idx_questions_session', 'idx_chunks_file']) {
      expect(names).toContain(n);
    }
  });

  it('splits statements without breaking trigger bodies', () => {
    const stmts = splitSqlStatements(readMigrations()[0]!);
    const triggers = stmts.filter((s) => /^CREATE TRIGGER/i.test(s));
    expect(triggers).toHaveLength(3);
    for (const t of triggers) expect(t).toMatch(/END$/);
    expect(splitSqlStatements("SELECT ';' ; -- c;\nSELECT 2")).toEqual(["SELECT ';'", 'SELECT 2']);
  });

  it('applies statement by statement through a SqlExecutor', async () => {
    const { raw } = await openTestDb();
    expect(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'chunks_fts'").get()).toEqual({ n: 1 });
  });

  it('enforces CHECK constraints', async () => {
    const { db } = await openTestDb();
    await db.execute('INSERT INTO sessions (id, started_at) VALUES (?, ?)', ['s', 1]);
    await expect(
      db.execute('INSERT INTO turns (id, session_id, speaker, text, start_ms, end_ms) VALUES (?,?,?,?,?,?)', ['t', 's', 'C', 'x', 0, 1]),
    ).rejects.toThrow(/CHECK/);
    await expect(
      db.execute("INSERT INTO files (path, name, hash, size, kind, indexed_at) VALUES ('p','n','h',1,'xls',1)"),
    ).rejects.toThrow(/CHECK/);
  });
});

describe('chunks_fts triggers', () => {
  const ftsCount = async (db: Awaited<ReturnType<typeof openTestDb>>['db'], term: string) =>
    (await db.select<{ n: number }>('SELECT count(*) AS n FROM chunks_fts WHERE chunks_fts MATCH ?', [term]))[0]!.n;

  it('keeps the index in sync on insert, update, delete and cascade', async () => {
    const { db } = await openTestDb();
    await db.execute("INSERT INTO files (id, path, name, hash, size, kind, indexed_at) VALUES (1,'p','n','h',1,'txt',1)");
    await db.execute('INSERT INTO chunks (id, file_id, page, ord, text) VALUES (?,?,?,?,?)', [10, 1, null, 0, 'kubernetes clusters scale']);
    await db.execute('INSERT INTO chunks (id, file_id, page, ord, text) VALUES (?,?,?,?,?)', [11, 1, 2, 1, 'pricing is monthly']);
    expect(await ftsCount(db, '"kubernetes"')).toBe(1);
    expect(await ftsCount(db, '"scaling"')).toBe(1); // porter stemming

    await db.execute('UPDATE chunks SET text = ? WHERE id = 10', ['docker swarm']);
    expect(await ftsCount(db, '"kubernetes"')).toBe(0);
    expect(await ftsCount(db, '"docker"')).toBe(1);

    await db.execute('DELETE FROM chunks WHERE id = 10');
    expect(await ftsCount(db, '"docker"')).toBe(0);

    await db.execute('DELETE FROM files WHERE id = 1'); // ON DELETE CASCADE -> chunks -> trigger
    expect(await db.select('SELECT * FROM chunks')).toEqual([]);
    expect(await ftsCount(db, '"pricing"')).toBe(0);
  });
});
