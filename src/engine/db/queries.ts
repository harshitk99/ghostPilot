// Repo over an injected SqlExecutor (plugin-sql in the app, better-sqlite3 in tests).
// Positional `?` placeholders only: they work in sqlx-sqlite and better-sqlite3.
import type { Repo, SqlExecutor } from '@/engine/contracts';
import type { Feedback, Question, QuestionSource, SessionSummary, Speaker, Turn, Verdict } from '@/shared/types';

function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (text == null || text === '') return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

interface SessionRow {
  id: string;
  started_at: number;
  ended_at: number | null;
  title: string | null;
  summary_json: string | null;
}
interface TurnRow {
  id: string;
  session_id: string;
  speaker: Speaker;
  text: string;
  start_ms: number;
  end_ms: number;
}
interface QuestionRow {
  id: string;
  session_id: string;
  turn_id: string | null;
  text: string;
  source: QuestionSource;
  asked_at_ms: number;
}
interface FeedbackRow {
  question_id: string;
  verdict: Verdict;
  you_said: string;
  issue: string;
  better: string;
  source: string | null;
}

export function createRepo(db: SqlExecutor, now: () => number = Date.now): Repo {
  return {
    async createSession(id, startedAt) {
      await db.execute('INSERT OR IGNORE INTO sessions (id, started_at) VALUES (?, ?)', [id, startedAt]);
    },

    async endSession(id, endedAt, summary) {
      await db.execute('UPDATE sessions SET ended_at = ?, summary_json = ? WHERE id = ?', [
        endedAt,
        summary ? JSON.stringify(summary) : null,
        id,
      ]);
    },

    async saveTurn(t: Turn) {
      await db.execute(
        `INSERT INTO turns (id, session_id, speaker, text, start_ms, end_ms) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET text = excluded.text, start_ms = excluded.start_ms, end_ms = excluded.end_ms`,
        [t.id, t.sessionId, t.speaker, t.text, t.startMs, t.endMs],
      );
    },

    async saveQuestion(q: Question) {
      await db.execute(
        `INSERT INTO questions (id, session_id, turn_id, text, source, asked_at_ms) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET text = excluded.text, source = excluded.source,
           turn_id = COALESCE(excluded.turn_id, questions.turn_id)`,
        [q.id, q.sessionId, q.turnId ?? null, q.text, q.source, q.askedAtMs],
      );
    },

    async saveAnswer(a) {
      await db.execute(
        `INSERT INTO answers (question_id, text, sources_json, provider, model, first_token_ms, total_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [a.questionId, a.text, JSON.stringify(a.sources), a.provider, a.model, a.firstTokenMs, a.totalMs, now()],
      );
    },

    async saveFeedback({ questionId, replyTurnId, feedback }) {
      await db.execute(
        `INSERT INTO feedback (question_id, reply_turn_id, verdict, you_said, issue, better, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          questionId,
          replyTurnId,
          feedback.verdict,
          feedback.youSaid,
          feedback.issue,
          feedback.better,
          feedback.source,
          now(),
        ],
      );
    },

    async listSessions(limit = 50) {
      const rows = await db.select<SessionRow>(
        'SELECT id, started_at, ended_at, title, summary_json FROM sessions ORDER BY started_at DESC LIMIT ?',
        [limit],
      );
      return rows.map((r) => ({
        id: r.id,
        startedAt: r.started_at,
        endedAt: r.ended_at,
        title: r.title,
        summary: parseJson<SessionSummary | null>(r.summary_json, null),
      }));
    },

    async sessionDetail(id) {
      const [turnRows, questionRows, feedbackRows] = await Promise.all([
        db.select<TurnRow>(
          'SELECT id, session_id, speaker, text, start_ms, end_ms FROM turns WHERE session_id = ? ORDER BY start_ms, rowid',
          [id],
        ),
        db.select<QuestionRow>(
          'SELECT id, session_id, turn_id, text, source, asked_at_ms FROM questions WHERE session_id = ? ORDER BY asked_at_ms, rowid',
          [id],
        ),
        db.select<FeedbackRow>(
          `SELECT f.question_id, f.verdict, f.you_said, f.issue, f.better, f.source
           FROM feedback f JOIN questions q ON q.id = f.question_id
           WHERE q.session_id = ? ORDER BY f.created_at, f.id`,
          [id],
        ),
      ]);
      const turns: Turn[] = turnRows.map((r) => ({
        id: r.id,
        sessionId: r.session_id,
        speaker: r.speaker,
        text: r.text,
        startMs: r.start_ms,
        endMs: r.end_ms,
      }));
      const questions: Question[] = questionRows.map((r) => ({
        id: r.id,
        sessionId: r.session_id,
        text: r.text,
        ...(r.turn_id != null ? { turnId: r.turn_id } : {}),
        source: r.source,
        askedAtMs: r.asked_at_ms,
      }));
      const feedback: (Feedback & { questionId: string })[] = feedbackRows.map((r) => ({
        questionId: r.question_id,
        verdict: r.verdict,
        youSaid: r.you_said,
        issue: r.issue,
        better: r.better,
        source: r.source,
      }));
      return { turns, questions, feedback };
    },

    async deleteAll() {
      // Children first so it works whether or not foreign_keys is on for this connection.
      for (const table of ['feedback', 'answers', 'questions', 'turns', 'sessions', 'chunks', 'files']) {
        await db.execute(`DELETE FROM ${table}`);
      }
      // Belt and braces: clear the FTS index even if a trigger was ever bypassed.
      await db.execute("INSERT INTO chunks_fts(chunks_fts) VALUES ('delete-all')");
    },
  };
}
