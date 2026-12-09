// Test SqlExecutor over better-sqlite3 (in-memory), with the real migration applied.
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SqlExecutor } from '@/engine/contracts';
import { applyMigrationSql, MIGRATION_FILES } from '@/engine/db/migrate';

export function readMigrations(): string[] {
  return MIGRATION_FILES.map((f) => readFileSync(join(process.cwd(), f), 'utf8'));
}

export function wrap(raw: Database.Database): SqlExecutor {
  return {
    async execute(sql, params = []) {
      const info = raw.prepare(sql).run(...(params as unknown[]));
      return { rowsAffected: info.changes, lastInsertId: Number(info.lastInsertRowid) };
    },
    async select<T>(sql: string, params: unknown[] = []) {
      return raw.prepare(sql).all(...params) as T[];
    },
  };
}

export async function openTestDb(): Promise<{ raw: Database.Database; db: SqlExecutor }> {
  const raw = new Database(':memory:');
  raw.pragma('foreign_keys = ON');
  const db = wrap(raw);
  for (const sql of readMigrations()) await applyMigrationSql(db, sql);
  return { raw, db };
}
