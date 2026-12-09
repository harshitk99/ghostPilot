-- GhostPilot schema v1 (TECH_DESIGN.md §7, DECISIONS.md R1).
-- Runs as one script on tauri-plugin-sql (sqlx sqlite) and better-sqlite3 (tests).
-- Times are unix ms. JSON columns hold serialized objects.

CREATE TABLE IF NOT EXISTS sessions (
  id           TEXT PRIMARY KEY,
  started_at   INTEGER NOT NULL,
  ended_at     INTEGER,
  title        TEXT,
  summary_json TEXT
);

CREATE TABLE IF NOT EXISTS turns (
  id         TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  speaker    TEXT NOT NULL CHECK (speaker IN ('A', 'B')),
  text       TEXT NOT NULL,
  start_ms   INTEGER NOT NULL,
  end_ms     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_id, start_ms);

CREATE TABLE IF NOT EXISTS questions (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id     TEXT,
  text        TEXT NOT NULL,
  source      TEXT NOT NULL,
  asked_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_questions_session ON questions(session_id, asked_at_ms);

CREATE TABLE IF NOT EXISTS answers (
  id             INTEGER PRIMARY KEY,
  question_id    TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  text           TEXT NOT NULL,
  sources_json   TEXT NOT NULL DEFAULT '[]',
  provider       TEXT,
  model          TEXT,
  first_token_ms INTEGER,
  total_ms       INTEGER,
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_answers_question ON answers(question_id);

CREATE TABLE IF NOT EXISTS feedback (
  id            INTEGER PRIMARY KEY,
  question_id   TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  reply_turn_id TEXT,
  verdict       TEXT NOT NULL CHECK (verdict IN ('good', 'improve', 'wrong')),
  you_said      TEXT NOT NULL DEFAULT '',
  issue         TEXT NOT NULL DEFAULT '',
  better        TEXT NOT NULL DEFAULT '',
  source        TEXT,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feedback_question ON feedback(question_id);

CREATE TABLE IF NOT EXISTS files (
  id          INTEGER PRIMARY KEY,
  path        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  hash        TEXT NOT NULL,
  size        INTEGER NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('pdf', 'docx', 'txt', 'md')),
  indexed_at  INTEGER NOT NULL,
  chunk_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS chunks (
  id      INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  page    INTEGER,
  ord     INTEGER NOT NULL,
  text    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_file ON chunks(file_id, ord);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  text,
  content='chunks',
  content_rowid='id',
  -- M* keeps combining marks inside words so Devanagari/Indic words stay whole tokens.
  tokenize='porter unicode61 categories ''L* N* Co M*'''
);

CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
END;

CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;

CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
  INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
END;
