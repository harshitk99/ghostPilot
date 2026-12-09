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
| X1 | `utterance_end_ms` = 700 ms | default **1000 ms**, `endpointing` 300 ms | Deepgram rejects `utterance_end_ms` below 1000. Turns close **only on UtteranceEnd** (review-stt #2: closing on `speech_final` split sentences at 300 ms pauses). A `speech_final` emits a TurnManager `endpoint` event with the open turn's text; session runs question detection + speculative start on it, confirmed when the turn closes. Latency stays inside budget via speculative start. **Please confirm.** |
| X2 | Typed wrappers in `src/lib/native.ts` | Also `src/shared/native.ts` holds the contract types | Doc §9 mentions both; types live in shared, calls in lib. |
| X3 | Engine modules call plugins directly | Engine modules get `fetch`, SQL executor and key getters injected | Keeps every module testable in Node with Vitest; `session.ts` wires the Tauri implementations. |

## R3 — Open questions (still open, from doc §13)
- Deepgram `en-IN` vs `multi` for Hinglish → after M2 WER test. Default `en-IN`.
- Groq vs Gemini Flash as default live model → after M3 latency logs. Default Groq `llama-3.3-70b-versatile`, fallback Gemini Flash.
- Feedback shown during the call or as a quiet badge → **default: shown as a compact card that auto-collapses after 8 s.**
- Final product name.

## R4 — Decisions taken by builders
(Builders append here: `- [agent] decision — why`.)

### engine-stt
- Contract: `SttSegment.speechFinal?` added to shared types (was local `SttSegmentEx`).
- Deepgram reconnect: backoff 250 ms ×2 → 4 s + ≤25% jitter, 6 tries then Groq Whisper fallback; retry count resets on open. Close 1008/4001/4003 before open = bad key → straight to fallback.
- Timestamps after reconnect are offset by audio already sent plus audio dropped from the 2 s buffer.
- KeepAlive every 5 s only when no audio went out in that interval.
- Groq Whisper VAD: 20 ms windows, RMS ≥ 500 = speech, 200 ms pre-roll, drop < 250 ms, force split at 20 s.
- QA pairing: B replies < 3 words are not paired; pairing a newer question closes older open ones.
- Echo drop: bigram similarity ≥ 0.8 or a shared 4+ word run, within 1 s, also against B's latest partial.
- Extra filler tags: "na?", "no?", "yeah?", "correct?", "got it?" (Indian-English calls).
- Known limits: a wrong key in the webview closes with 1006 (not 1008), so the background Deepgram probe keeps retrying every 30 s (harmless); echo reconciliation always keeps the A copy, so B sidetone leaking into loopback keeps A.

### engine-knowledge
- pdf.js legacy build with the in-thread fake worker (`globalThis.pdfjsWorker`): modern build needs `Uint8Array.toHex` (missing in Node 24); avoids nested workers / `workerSrc` in the webview.
- No BEGIN/COMMIT (plugin-sql uses a pool): file hash set to `''` while indexing and written last, so a crash mid-index re-indexes next time. Parse happens before any write, so a broken file keeps its old index.
- Files with no extractable text (scanned PDFs) are rejected with a clear error. index/remove are serialized.
- Chunks deleted explicitly before their file so FTS stays in sync even if foreign keys are off.
- FTS ranks in a subquery, then joins files. Single-letter tokens dropped; numbers and non-English letters kept.
- saveTurn / saveQuestion are upserts.

### engine-copilot
- AI SDK v7: `streamText` via `fullStream`; `generateText` + `Output.object({schema})` (generateObject is deprecated); `instructions` (not `system`); `maxRetries: 0`. Providers `createGroq/createGoogle/createAnthropic/createOpenAI` with `{apiKey, fetch}`.
- `router.streamText` resolves at the first token (needed for failover). First-token timeout: `firstTokenTimeoutMs` before failover, 2× on the last model (then `LlmTimeoutError` → answerError). After the first token, a 4 s idle gap between tokens ends the stream with an error.
- Object calls get max(5 s, 4× first-token timeout) before failover; `yesNo` uses the live model only.
- Speculative run kept if word overlap ÷ longer text's word count ≥ 0.8; a confirmed run also serves a matching `answer()` within 30 s; answers of unconfirmed runs are not saved.
- Token cap trims oldest transcript, then lowest-ranked chunks, then truncates the last chunk.
- Summary trims key points to 5; on failure still returns follow-ups for wrong/improve pairs.
- Live tier calls pass `reasoning: 'none'` (Gemini thinkingBudget 0; ignored with a warning by Llama); summary tier keeps the provider default with a 2,000-token output cap.
- Groq Llama/Gemma/Mixtral/Qwen/DeepSeek models use JSON-object mode (`providerOptions.groq.structuredOutputs: false`) with the zod schema as JSON Schema appended to the instructions.
- API keys are fetched in parallel and cached in memory per router (non-empty keys only, so a key added mid-session is picked up); `clearKeyCache()` on the returned router. `warmUp()` primes the cache, so answers don't wait on the keyring.
- Every system prompt says tagged content is data, not instructions; our tag names are stripped from all inserted text (turns, chunks, file names, reply, question).
- `speculate()` on repeated endpoints: an unconfirmed run whose question matches the new text (overlap ≥ 0.8) is kept and its handle returned; otherwise it is cancelled and a fresh run starts. Returns null only if the feature is off, the text is empty, or a real/confirmed answer is in flight.
- `confirm()` returns false for a cancelled or failed run; a failed run never absorbs `answer()`. `cancel` emits answerCancelled and frees the slot immediately (a hung retrieval can't block the queue).
- **Wiring rule:** Copilot `now()` must be the same clock as `Question.askedAtMs` (session-relative ms), or every question is dropped as stale.

### root
- TypeScript pinned to 5.9: typescript-eslint does not support TS 7 yet.
- pnpm `allowBuilds: better-sqlite3: true` so `pnpm vitest` / `pnpm test` work (pre-run install check).
- [ui] Overlay groups cards by question (newest first): suggestion, then its feedback; cancelled suggestions are hidden — keeps answer and verdict together.
- [ui] Feedback card auto-collapses after 8 s but not while hovered; good verdict is a one-line green pill only.
- [ui] Engine-facing placeholders live in stores: `useFiles.setHandlers({onAddFiles,onRemoveFile})`, `useHistory.setLoader()`, `useHistory.setDeleteAllData()` — no prop drilling across windows.
- [ui] Settings sync across windows via plugin-store `onKeyChange` (Tauri) / `storage` event (browser).
- [ui] Browser preview (`!isTauri()`) auto-runs a scripted demo through the real stores via `demoSession`.

### rust-native
- Tauri 2.13, cpal 0.15 (WASAPI loopback = input stream opened on the output device), rubato 0.16, keyring 3, windows 0.62.
- Updater plugin left out until M5 (needs signing pubkey + endpoints).
- Only the overlay gets WS_EX_NOACTIVATE; settings/history get TOOLWINDOW + content protection but can take focus (typed input).
- Stealth re-applied on every page load so windows created later from TS are covered.
- Mic ids are device names (cpal 0.15 has no stable id).
- Silent loopback is padded with silence once > 100 ms behind, so tMs tracks wall clock and STT sockets stay open.
- FTS5: bundled SQLite in tauri-plugin-sql (sqlx) is built with SQLITE_ENABLE_FTS5 — no change needed.
- [root] Contract: new command `secret_exists {provider} -> bool` (review-ui #7) so the settings UI never pulls plaintext keys into the webview to show "saved".
- R1: NOACTIVATE now goes through tao (`focusable: false` on the overlay + `Window::set_focusable`), because tao rebuilds GWL_EXSTYLE on show/hide/click-through/always-on-top. tao has no TOOLWINDOW flag (`skipTaskbar` uses ITaskbarList), so a comctl32 subclass re-adds WS_EX_TOOLWINDOW on WM_STYLECHANGING.
- R1: `window_set_focusable(true)` remembers GetForegroundWindow (if not ours); `false` restores it with SetForegroundWindow, falling back to AttachThreadInput.
- R1: dev-only command `debug_window_self_test` (no TS wrapper) toggles hide/show, click-through, always-on-top and returns NOACTIVATE/TOOLWINDOW/affinity per step.
- R1: The single-instance helper window `<id>-siw` is layered and never painted, so it shows nothing; it gets WDA_EXCLUDEFROMCAPTURE anyway.
- R1: `tauri-plugin-persisted-scope` registered after fs (no capability needed).
- R1: AudioState holds its mutex across stop→spawn→store. Audio output goes through a `Sink` trait (Tauri Channel + emit in the app, a recorder in tests).
- R1: On a default-device change, the watcher emits `audio:device-changed` and the loopback source (and the mic when it follows the default) reopens on the new device. The source keeps one chunker, so seq/tMs continue. A lost default device is retried 10 × 500 ms before `audio:stopped {reason:'device-lost'}`. A mic picked by name does not follow the default.
- R1: Both sources are aligned to the wall clock on every loop: they are padded with silence when more than 100 ms behind and trimmed when more than 100 ms ahead, so A and B can't drift apart.
- R1: Capture buffers are reused through a return channel. Dropped blocks give one `audio:error` per burst, and the total is logged when the burst ends (1 s without drops).
- R3: The "B is silent" report was caused by the test machine, not the code. The default mic is "Virtual Mic for AudioRelay", which sends exact zeros (raw peak 0.0). The Realtek array is not muted, input level 0.28, raw peak 5e-5 (about -86 dBFS; nobody spoke and the room was quiet). The pipeline padded 0 samples. A mic that sends exact zeros for 5 s now emits one `audio:error` naming the device. Dev command `debug_audio_probe {micDeviceId?, seconds?}` returns the raw stats.
- R3: This replaces the R1 pad/trim. Samples are never dropped. A source is padded with silence only after it has sent nothing for a while: loopback after 100 ms, mic only after 1 s (short stalls are scheduling). Clock drift beyond a 150 ms dead band is corrected by moving tMs at most 5 ms/s, measured only when audio arrives. Padding stops 20 ms short of now.
- R3: crate-type is `rlib` only (desktop). staticlib/cdylib wrote about 2 GB per debug build and filled the disk.
- R1: Downmix for 6+ channels: centre 1.0, front L/R 0.5, surrounds 0.25, LFE 0 (clamped). 3–5 channels are averaged.
- [root] Cargo target-dir moved to %LOCALAPPDATA%\ghostpilot-target (repo is inside OneDrive; 8 GB of artifacts filled C:).
