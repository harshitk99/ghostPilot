// plugin-sql adapter for the engine's SqlExecutor. Schema migrations are applied by Rust
// (tauri_plugin_sql::Migration, src-tauri/migrations/0001_init.sql) before the first load.
import Database from '@tauri-apps/plugin-sql';
import type { SqlExecutor } from '@/engine/contracts';

export const DB_URL = 'sqlite:ghostpilot.db';

let cached: Promise<SqlExecutor> | null = null;

/** Open (once) the app database and return it as a SqlExecutor. */
export function openTauriDb(): Promise<SqlExecutor> {
  cached ??= (async () => {
    const db = await Database.load(DB_URL);
    // sqlx enables foreign keys by default on each pooled connection; set it explicitly anyway.
    await db.execute('PRAGMA foreign_keys = ON');
    const exec: SqlExecutor = {
      async execute(sql, params = []) {
        const r = await db.execute(sql, params);
        return { rowsAffected: r.rowsAffected, lastInsertId: r.lastInsertId };
      },
      async select<T>(sql: string, params: unknown[] = []) {
        return db.select<T[]>(sql, params);
      },
    };
    return exec;
  })().catch((e: unknown) => {
    cached = null;
    throw e;
  });
  return cached;
}
