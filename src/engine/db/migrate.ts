// Migration helpers. In the app the schema is applied by Rust (tauri_plugin_sql::Migration with
// include_str!("../migrations/0001_init.sql")). Tests read the same .sql file with fs and apply it
// through `applyMigrationSql`, so there is a single source of truth for the schema.
import type { SqlExecutor } from '@/engine/contracts';

/** Migration files, relative to the project root, in order. */
export const MIGRATION_FILES = ['src-tauri/migrations/0001_init.sql'] as const;

/**
 * Split a SQL script into single statements. Handles `--` comments, quoted strings and
 * `CREATE TRIGGER ... BEGIN ...; END;` blocks (semicolons inside the trigger body do not split).
 */
export function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let buf = '';
  let i = 0;
  let depth = 0; // BEGIN ... END nesting inside triggers
  while (i < sql.length) {
    const ch = sql[i]!;
    // line comment
    if (ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i);
      i = nl === -1 ? sql.length : nl + 1;
      buf += '\n';
      continue;
    }
    // quoted string / identifier
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === ch) {
          if (sql[j + 1] === ch) j += 2;
          else break;
        } else j++;
      }
      buf += sql.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    // keywords that change trigger depth
    if (/[A-Za-z_]/.test(ch) && (i === 0 || !/[A-Za-z0-9_]/.test(sql[i - 1]!))) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i, i + 32));
      const word = m ? m[0] : ch;
      const upper = word.toUpperCase();
      if (upper === 'BEGIN' && /\bTRIGGER\b/i.test(buf)) depth++;
      else if (upper === 'CASE' && depth > 0) depth++;
      else if (upper === 'END' && depth > 0) depth--;
      buf += word;
      i += word.length;
      continue;
    }
    if (ch === ';' && depth === 0) {
      const stmt = buf.trim();
      if (stmt) out.push(stmt);
      buf = '';
      i++;
      continue;
    }
    buf += ch;
    i++;
  }
  const tail = buf.trim();
  if (tail) out.push(tail);
  return out;
}

/** Apply a migration script statement by statement (for executors that run one statement per call). */
export async function applyMigrationSql(db: SqlExecutor, sql: string): Promise<void> {
  for (const stmt of splitSqlStatements(sql)) {
    await db.execute(stmt);
  }
}
