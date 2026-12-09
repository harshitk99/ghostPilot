# GhostPilot — decisions and drafted gaps

Things the tech doc (TECH_DESIGN.md) left blank or that we had to decide while building. **Review these.**
Each entry: what, why, and who owns it.

## R1 — Drafted sections that were blank in the doc

### §6.2 Answer prompt (owner: engine-copilot, `src/engine/copilot/prompts.ts`)
- **System:** "You are GhostPilot, a silent assistant for B (the user) on a live work call. Write what B could say
  next, in first person, as B would say it aloud. At most 40 words, plain sentences, no preamble, no markdown, no
  lists. Use the FILES first and stay faithful to them. If the files don't cover it, use general knowledge but never
  invent specific numbers, names, dates or commitments. If you can't answer, give a short honest holding line
  (e.g. "Let me check and get back to you on that")."
- **User message:** `<files>` numbered chunks `[1] name p.N: text` (≤ 4) `</files>`, `<transcript>` last 2 minutes as
  `A: …` / `B: …` lines `</transcript>`, `<question>…</question>`.
- Budget: ~1,500 input tokens; `maxOutputTokens` ≈ 80.

### §6.3 Feedback prompt (owner: engine-copilot)
- **System:** "You check B's reply to A's question on a live work call. verdict: `good` if it is accurate and answers
  the question; `improve` if vague, incomplete or off-tone; `wrong` if it contradicts the FILES or well-known facts.
  youSaid: B's key claim in ≤ 35 words. issue: what is missing or wrong, ≤ 35 words (empty when good). better: one
  line B could say now, ≤ 35 words (empty when good). source: 'file name p.N' of a supporting chunk or null. Never
  invent facts; if unsure prefer `improve` over `wrong`."
- **User message:** `<question>`, `<reply>`, `<suggested>` (if any), `<files>`.
- Validated with `FeedbackSchema` (`src/shared/schemas.ts`). Parse failure → skip the card, log.

### §7 SQL schema (owner: engine-knowledge, `src-tauri/migrations/0001_init.sql`)
```
sessions(id TEXT PK, started_at INT, ended_at INT, title TEXT, summary_json TEXT)
turns(id TEXT PK, session_id FK, speaker TEXT CHECK(A|B), text, start_ms INT, end_ms INT)
questions(id TEXT PK, session_id FK, turn_id TEXT NULL, text, source TEXT, asked_at_ms INT)
answers(id INTEGER PK, question_id FK, text, sources_json, provider, model, first_token_ms, total_ms, created_at)
feedback(id INTEGER PK, question_id FK, reply_turn_id TEXT, verdict TEXT CHECK, you_said, issue, better, source, created_at)
files(id INTEGER PK, path UNIQUE, name, hash, size, kind CHECK(pdf|docx|txt|md), indexed_at, chunk_count)
chunks(id INTEGER PK, file_id FK ON DELETE CASCADE, page INT NULL, ord INT, text)
chunks_fts = fts5(text, content='chunks', content_rowid='id', tokenize='porter unicode61') + insert/delete/update triggers
```
Foreign keys cascade from sessions and files. Rust registers it with `tauri_plugin_sql::Migration` via `include_str!`.

### §7 Settings type
Defined as a Zod schema in `src/shared/schemas.ts` (`SettingsSchema`, `DEFAULT_SETTINGS`); stored by plugin-store in
`settings.json`. API keys are never in settings.

### §9 Rust events
`audio:device-changed {kind}`, `audio:error {speaker|null, message}`, `audio:stopped {reason}`,
`stealth:changed StealthStatus` — see `src/shared/native.ts`.

### §9 Extra commands (M0)
`ping {msg} -> string` and `channel_test {count, onValue: Channel<number>}` for the M0 round-trip checks.
`audio_start` also accepts `mode: 'fixture'` with `fixtureA`/`fixtureB` WAV paths (dev builds only, §11.2).

### §10.1 Windows
- `overlay` window in `tauri.conf.json`: transparent, no decorations, always on top, skip taskbar,
  `contentProtected: true`, `focus: false`, `visible: false` until set up, 420×640, top-right.
- Settings and history are routes (`/settings/`, `/history/`) opened in a second window created at runtime with
  `contentProtected: true`. Overlay route is `/`.
- Next.js uses `trailingSlash: true` so the static export produces `settings/index.html` that Tauri can load.

## R2 — Deviations from the doc

| # | Doc says | We did | Why |
|---|---|---|---|
| X1 | `utterance_end_ms` = 700 ms | default **1000 ms**, `endpointing` 300 ms | Deepgram rejects `utterance_end_ms` below 1000. The turn manager also closes a turn on a final segment with `speech_final=true` (endpointing, 300 ms of silence), which is usually faster than UtteranceEnd. Net latency budget is unchanged or better. **Please confirm.** |
| X2 | Typed wrappers in `src/lib/native.ts` | Also `src/shared/native.ts` holds the contract types | Doc §9 mentions both; types live in shared, calls in lib. |
| X3 | Engine modules call plugins directly | Engine modules get `fetch`, SQL executor and key getters injected | Keeps every module testable in Node with Vitest; `session.ts` wires the Tauri implementations. |

## R3 — Open questions (still open, from doc §13)
- Deepgram `en-IN` vs `multi` for Hinglish → after M2 WER test. Default `en-IN`.
- Groq vs Gemini Flash as default live model → after M3 latency logs. Default Groq `llama-3.3-70b-versatile`, fallback Gemini Flash.
- Feedback shown during the call or as a quiet badge → **default: shown as a compact card that auto-collapses after 8 s.**
- Final product name.

## R4 — Decisions taken by builders
(Builders append here: `- [agent] decision — why`.)
