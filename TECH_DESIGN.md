
# GhostPilot — Technical Design Doc
> **Changed 2026-12-19 (DECISIONS X4):** call history, session summaries, file search and the SQLite database were
> removed. Ignore them wherever they appear below (D3, D9, §2–§5, §6.4, §7 data model, §10.3, §11.3 feedback set, M4, M5).
> Question detection now works in 5 s windows, with Hinglish and code answers (DECISIONS X6, replaces §6.1).

2026-12-09 · 

## 1. Summary and key decisions
GhostPilot is a Tauri v2 desktop app with a Next.js + TypeScript UI and engine. About 95% of the code is TypeScript. Rust is used only for the parts a webview cannot do: capturing system audio, setting the no-focus window flag, and storing API keys in Windows Credential Manager.
GhostPilot is a hidden overlay for work calls on Google Meet, Zoom, Teams and Discord. It hears both sides of the call (A = the other person, B = the user), shows a short suggested answer when A asks a question, and after B replies, says what B got wrong and gives a better line.

### Decisions

|#
 |Decision
 |Why
 |
|D1
 |Tauri v2 as the desktop shell
 |Tiny (about 10 MB) and light on RAM, so it runs smoothly next to Zoom or Meet. Capture hiding is built in (`contentProtected`).
 |
|D2
 |Next.js (App Router, `output: 'export'`) + React + Tailwind + shadcn/ui for the UI
 |The stack the team knows. Tauri officially supports Next.js static export.
 |
|D3
 |All app logic in TypeScript inside the webview: STT client, turn manager, question detector, answers, feedback, file search
 |One familiar language; Rust stays small and stable.
 |
|D4
 |Rust only for: mic + system-audio capture (WASAPI loopback), `WS_EX_NOACTIVATE`, keyring
 |These need Windows APIs the webview cannot reach. Patterns are proven in OpenCluely V2.
 |
|D5
 |New project, not a fork; OpenCluely V2 used as the reference for the Rust audio and window code
 |OpenCluely V2's UI is Svelte, and we want Next.js. Its Rust parts show exactly how to do dual capture and no-focus windows.
 |
|D6
 |Windows 10 (2004+) and 11 only for V1
 |Capture hiding is reliable there; macOS hiding is unreliable from macOS 15.
 |
|D7
 |Deepgram streaming STT, one WebSocket per speaker
 |Partial text in about 300 ms; fast enough for live answers.
 |
|D8
 |Vercel AI SDK with Groq (Llama) or Gemini Flash for live answers, with failover; requests go through `@tauri-apps/plugin-http`
 |Lowest time to first token; plugin-http avoids browser CORS limits.
 |
|D9
 |SQLite with FTS5 through `@tauri-apps/plugin-sql` for file search
 |Keyword search in under 20 ms; no embedding model to ship.
 |
|D10
 |No interview features (code sidebar, auto-type, screenshot solving)
 |GhostPilot is for work calls, not interviews or exams.
 |
|D11
 |User's own API keys (BYOK) in V1; no backend server
 |Fastest path to a working product. A hosted Node.js backend can come later.
 |Reference projects: TechyCSR/OpenCluely V2 (Tauri v2 + Rust + Svelte 5) for dual audio capture, Silero VAD, `WDA_EXCLUDEFROMCAPTURE` and `WS_EX_NOACTIVATE`; iamsrikanthnani/pluely (Tauri + React, MIT). If we copy any code from them, we keep their license notice. OpenCluely's README says MIT, while GitHub's sidebar shows Apache-2.0, so check its `LICENSE` file first.

## 2. MVP scope
The MVP does five things well on Windows: stay hidden, hear both sides, answer A's questions fast, give feedback on B's replies, and use the user's files.

### In scope

|Feature
 |Done when
 |
|Hidden overlay
 |Overlay is absent from shares on Meet, Zoom, Teams and Discord; never steals focus from the meeting app
 |
|Two-side live transcript
 |Mic (B) and system audio (A) transcribed as two labelled streams; partial text in ≤ 500 ms
 |
|Fast answers
 |When A finishes a question, a suggested answer starts in ≤ 1.5 s; user can also type a question
 |
|Answer feedback
 |After B replies to A's question, a verdict (good / improve / wrong) and a better line appear in ≤ 2 s
 |
|User files
 |PDF, DOCX, TXT and MD files are indexed locally and used first in answers and feedback, with the source shown
 |
|Two toggles
 |"Answer suggestions" and "Feedback on my answers" can each be turned on or off at any time
 |
|Session summary
 |Key points, decisions and to-dos when the session ends
 |
|Settings
 |API keys, audio devices, toggles, hotkeys, stealth self-test
 |
### Out of scope (V1)

- macOS and Linux builds.

- Hosted backend, accounts and billing.

- Embeddings / vector search.

- Code sidebar, auto-typing. (Reading slides and documents on screen was added later for work calls, see DECISIONS X8.)

- Per-person speaker diarization inside A's stream (A is "everyone else").

## 3. Tech stack
The TypeScript side holds the UI and every piece of product logic; the Rust side is a thin native layer of about 400–600 lines.

### TypeScript (UI and engine, runs in the Tauri webview)

|Layer
 |Choice
 |Notes
 |
|Language
 |TypeScript (strict)
 |Shared types for engine, UI and Rust command payloads
 |
|UI framework
 |Next.js (App Router) with `output: 'export'`, React 19
 |Static build loaded by Tauri; `next dev` in development
 |
|Styling
 |Tailwind CSS + shadcn/ui
 |Overlay cards, toggles, settings
 |
|UI state
 |Zustand
 |Stores for transcript, cards, files, settings
 |
|Tauri bridge
 |`@tauri-apps/api` (`invoke`, `listen`, `Channel`)
 |Typed wrappers in `src/lib/native.ts`
 |
|Speech-to-text
 |Deepgram streaming over WebSocket (`@deepgram/sdk` or raw WebSocket with token subprotocol), Nova model
 |One socket per speaker; `interim_results`, `endpointing`, `utterance_end_ms`; language `en-IN` or `multi`
 |
|STT fallback
 |Groq Whisper (per-utterance upload)
 |If Deepgram fails or no key
 |
|LLM
 |Vercel AI SDK (`ai`) + `@ai-sdk/groq`, `@ai-sdk/google`, `@ai-sdk/anthropic`, `@ai-sdk/openai`
 |`streamText` for answers, `generateObject` + Zod for feedback; providers get `fetch` from `@tauri-apps/plugin-http` (no CORS)
 |
|Default models
 |Live: Groq Llama 3.3 70B or Gemini Flash; summary: a larger model
 |Tuned for time to first token
 |
|File parsing
 |`pdfjs-dist` (PDF), `mammoth` (DOCX), plain text for TXT/MD
 |Runs in a Web Worker
 |
|Database
 |SQLite with FTS5 via `@tauri-apps/plugin-sql`
 |Sessions, turns, Q&A, feedback, file chunks
 |
|Settings
 |`@tauri-apps/plugin-store`
 |JSON settings file in app data
 |
|Hotkeys
 |`@tauri-apps/plugin-global-shortcut`
 |Work while Zoom or Meet has focus
 |
|Files
 |`@tauri-apps/plugin-dialog` + `@tauri-apps/plugin-fs`
 |Pick and read user files
 |
|Tests
 |Vitest (engine), Playwright (UI in dev mode)
 | |
|Tooling
 |pnpm, ESLint, Prettier
 | |
### Rust (native layer, `src-tauri`)

|Job
 |Crates / APIs
 |Notes
 |
|Mic + system-audio capture
 |`wasapi` (or `cpal`) for WASAPI capture and loopback; `rubato` for resampling to 16 kHz mono
 |Two streams, A (loopback) and B (mic); 20 ms PCM frames sent to TypeScript over a Tauri `Channel`
 |
|No-focus overlay
 |`windows` crate: add `WS_EX_NOACTIVATE` (and `WS_EX_TRANSPARENT` for click-through) to the window style
 |Same approach as OpenCluely V2
 |
|Capture hiding
 |Tauri window option `contentProtected: true` (calls `WDA_EXCLUDEFROMCAPTURE`)
 |Set in config and again at runtime
 |
|Windows build check
 |`windows` crate / `RtlGetVersion`
 |Block stealth below build 19041
 |
|API key storage
 |`keyring` crate (Windows Credential Manager)
 |Keys read by TS only when making a call
 |
|App plumbing
 |Tauri plugins: `sql`, `store`, `http`, `global-shortcut`, `fs`, `dialog`, `single-instance`, `updater`
 |Registered in `lib.rs`
 |
|Packaging
 |`tauri build --bundles nsis`
 |About 10 MB installer; code signing later
 |
## 4. Architecture
The Rust core captures audio and keeps the window hidden; the TypeScript engine in the overlay webview does everything else and talks to the cloud directly.
Audio frames cross from Rust to TypeScript over one Tauri Channel; every other arrow is plain TypeScript calling TypeScript or the cloud.

### Parts

|Part
 |Runs in
 |Job
 |
|Rust core
 |Tauri main process
 |Audio capture (A = loopback, B = mic), resample, stream 20 ms frames to TS; window flags; keyring; Windows build check
 |
|Engine
 |TypeScript in the overlay webview (`src/engine/`)
 |STT sockets, turn manager, question detector, copilot (answers, feedback, summary), LLM router, knowledge search, DB access
 |
|UI
 |Next.js React components in the same webview
 |Transcript ticker, suggestion and feedback cards, toggles, files, settings
 |
|Ingest worker
 |Web Worker
 |Parses PDF/DOCX/TXT/MD into chunks without blocking the UI
 |
|Cloud
 |Deepgram + LLM providers
 |Speech-to-text and text generation, called with the user's own keys
 |
### Engine modules (TypeScript)

- AudioIn: subscribes to the Rust audio `Channel` and hands each frame to the right STT stream.

- SttService: one Deepgram WebSocket per speaker; emits partial and final segments; reconnects with backoff; falls back to Groq Whisper.

- TurnManager: joins final segments into turns per speaker; closes a turn on Deepgram `UtteranceEnd` (default 700 ms); keeps a rolling transcript.

- QuestionDetector: decides if A's closed turn is a question worth answering (rules first, LLM check only when unsure).

- Copilot: runs the answer flow and the feedback flow (sections 5 and 6) and pushes results to the UI stores.

- KnowledgeService: indexes files (via the worker) and runs FTS5 search; returns top chunks with file name and page.

- LlmRouter: chooses the provider, applies timeouts and failover (for example, Groq slower than 1.5 s to first token → Gemini), logs timings.

- Db: thin typed layer over `plugin-sql` with migrations.
The engine lives in the overlay window, which is always running during a session, so there is no second webview and no cross-window messaging.

## 5. Real-time pipeline and latency budget
The target is first answer words on screen within 1.5 s of A stopping talking. Every step streams; nothing waits for a full response.

### 5.1 Answer flow (A asks)

- Rust captures A's audio (WASAPI loopback), resamples to 16 kHz mono and sends 20 ms frames over the audio `Channel`.

- The engine writes the frames to A's Deepgram socket; Deepgram returns partial text (shown live) and final segments.

- TurnManager closes A's turn on `UtteranceEnd` (700 ms).

- QuestionDetector checks the turn. If it is a question and "Answer suggestions" is on, Copilot starts.

- KnowledgeService runs an FTS5 search with the question's key words (top 4 chunks, < 20 ms).

- Copilot calls `streamText` with the answer prompt: last 2 minutes of transcript + chunks + the question.

- Tokens stream into the SuggestionCard; sources show when done.
Speed trick (speculative start): when A's partial text already looks like a question (ends with "?", or starts with what / how / when / can / could / is / are / do / does / why), start retrieval and the LLM call before the turn closes. If the final text changes the meaning, cancel with `AbortController` and restart. This can save 300–600 ms.

### 5.2 Feedback flow (B replies)

- B's turn (mic stream) closes the same way.

- If A asked a question in the previous 60 s and "Feedback on my answers" is on, TurnManager pairs them into a `QaPair`.

- Copilot calls `generateObject` with the feedback prompt and the Zod `FeedbackSchema`: A's question + B's reply + the suggested answer (if any) + top chunks.

- The result (`verdict`, `youSaid`, `issue`, `better`, `source`) is saved and shown as a FeedbackCard.

- Good answers get a short green "Good answer"; others get an amber or red card with "You said …, but …" and a better line.

### 5.3 Latency budget (A stops talking → first answer words)

|Step
 |Budget
 |
|End-of-turn detection (`UtteranceEnd`)
 |700 ms
 |
|Final transcript from Deepgram
 |150 ms
 |
|Question check + FTS5 search
 |30 ms
 |
|LLM time to first token (Groq or Gemini Flash)
 |400 ms
 |
|Render
 |20 ms
 |
|Total
 |≈ 1.3 s (≈ 0.8 s with speculative start)
 |Feedback has a 2 s budget: 700 ms end-of-turn + about 1 s for a short JSON response.

### 5.4 Rules that keep it fast

- Keep prompts small: at most 2 minutes of transcript and 4 chunks (about 1,500 input tokens).

- Ask for short output: answers at most 40 words first; feedback fields at most 35 words each.

- Open both Deepgram sockets and warm up the LLM connection when the session starts.

- One answer per question; new questions queue; questions older than 30 s are dropped.

- Log per-step timings for every answer (section 11).

## 6. Question detection, answers and feedback
Three small, fixed prompts drive the product. They live in `src/engine/copilot/prompts.ts` and are unit-tested with sample transcripts.

### 6.1 Question detector (rules first)

- Is a question if: the text ends with "?", or starts with a question word (what, why, how, when, where, who, which, can, could, would, will, is, are, do, does, did, should), or contains "tell me", "walk me through", "any update on".

- Ignore if: fewer than 4 words, or a filler tag ("right?", "you know?", "okay?", "makes sense?").

- If the rules are unsure, ask the fast LLM for a one-word yes/no with a 300 ms timeout; on timeout, treat it as a question.

### 6.2 Answer prompt (streamed text)

```

```

### 6.3 Feedback prompt (JSON object)

```

```
The output is validated with the Zod `FeedbackSchema` through `generateObject`. If parsing fails, the card is skipped and the error is logged.

### 6.4 Session summary prompt
Runs once at session end on the larger model with the full transcript. Output: 5 key points, decisions, to-dos with owners, and the answers B should follow up on (every pair marked "wrong" or "improve").

## 7. Data model and settings
All data lives in one SQLite file in the app data folder (`%APPDATA%/com.ghostpilot.app/ghostpilot.db`), opened with `plugin-sql`. Migrations are registered in Rust (`tauri_plugin_sql::Migration`). Audio is never written to disk.

```sql

```

- Chunks are about 120 words with 20-word overlap; each keeps its page number for citations.

- Search: `SELECT c.* FROM chunks_fts f JOIN chunks c ON c.id = f.rowid WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts) LIMIT 4`, with the query built from the question's non-stop words joined by `OR`.

- Files are re-indexed only if their `hash` changes.

- Verify in M0 that the bundled SQLite in `plugin-sql` has FTS5 enabled; if not, enable the `bundled` feature with FTS5 in `Cargo.toml`.

### Settings (`plugin-store`, `settings.json`)

```ts
<;
  privacy: { saveTranscripts: boolean; showConsentReminder: boolean }; // true, true
};
// API keys are NOT stored here. They live in Windows Credential Manager via the Rust keyring commands.]]>
```

### Default hotkeys

|Action
 |Hotkey
 |
|Show / hide overlay
 |`Ctrl+Shift+H`
 |
|Type a question
 |`Ctrl+Shift+Space`
 |
|Answer the last thing A said
 |`Ctrl+Shift+A`
 |
|Pause / resume listening
 |`Ctrl+Shift+M`
 |
|Toggle click-through
 |`Ctrl+Shift+C`
 |
|Panic: hide everything and stop audio
 |`Ctrl+Alt+Q`
 |
## 8. Repo layout and scripts
One repo, standard Tauri + Next.js layout: the Next.js app at the root and the Rust code in `src-tauri/`.

```
 STT
│  │  ├─ stt/                          # SttProvider, deepgram.ts, groqWhisper.ts
│  │  ├─ turns/                        # turnManager.ts, questionDetector.ts
│  │  ├─ copilot/                      # answer.ts, feedback.ts, summary.ts, prompts.ts
│  │  ├─ llm/router.ts                 # AI SDK providers + plugin-http fetch + failover
│  │  ├─ knowledge/                    # ingest.worker.ts, parse.ts, search.ts
│  │  ├─ db/                           # client.ts (plugin-sql), queries.ts
│  │  └─ session.ts                    # start/stop, wires everything together
│  ├─ stores/                         # Zustand: session, cards, files, settings
│  ├─ lib/native.ts                   # typed invoke/listen/Channel wrappers
│  └─ shared/                         # types, Zod schemas (Feedback, Settings)
├─ src-tauri/                        # Rust (keep it small)
│  ├─ src/
│  │  ├─ lib.rs                        # builder, plugins, commands, migrations
│  │  ├─ audio/                        # mod.rs, capture.rs (WASAPI mic + loopback), resample.rs
│  │  ├─ window.rs                     # content protection, WS_EX_NOACTIVATE, click-through
│  │  ├─ secrets.rs                    # keyring get/set/delete
│  │  └─ system.rs                     # Windows build check
│  ├─ capabilities/default.json        # plugin permissions (http allow-list, fs scope)
│  ├─ migrations/                      # SQL files
│  ├─ tauri.conf.json
│  └─ Cargo.toml
├─ tests/
│  ├─ fixtures/audio/                  # recorded sample calls (A.wav, B.wav) + expected questions
│  └─ engine/                          # Vitest tests
├─ next.config.ts  package.json  tsconfig.json
└─ CLAUDE.md                          # commands and rules for Claude]]>
```

### Key scripts

|Command
 |Does
 |
|`pnpm tauri dev`
 |Runs `next dev` and the Tauri app with hot reload
 |
|`pnpm tauri build --bundles nsis`
 |`next build` (static export to `out/`) + Rust release build → installer in `src-tauri/target/release/bundle/nsis/`
 |
|`pnpm test`
 |Vitest for the engine (detector, turn manager, prompts, search, router)
 |
|`pnpm lint` / `pnpm typecheck`
 |ESLint + `tsc --noEmit`
 |
|`cargo clippy` / `cargo test` (in `src-tauri`)
 |Rust lint and tests
 |
### Windows dev requirements
Node.js 22+, pnpm, Rust (`stable-x86_64-pc-windows-msvc`), Visual Studio 2022 Build Tools with "Desktop development with C++", and WebView2 (preinstalled on Windows 11).

## 9. Rust ↔ TypeScript contracts
Rust exposes a small set of Tauri commands and one audio channel; everything else stays in TypeScript. Types are mirrored in `src/shared/native.ts` and `src-tauri/src/*` (use `serde` with `camelCase`).

### Commands (TypeScript → Rust, `invoke`)

|Command
 |Input
 |Returns
 |
|`audio_start`
 |`{ mode: 'dual' | 'mic' | 'system', micDeviceId?: string, onFrame: Channel<AudioFrame> }`
 |`{ sampleRate: 16000 }`
 |
|`audio_stop`
 |`{}`
 |`void`
 |
|`audio_list_devices`
 |`{}`
 |`{ mics: { id, name }[], defaultOutput: string }`
 |
|`window_set_click_through`
 |`{ enabled: boolean }`
 |`void`
 |
|`window_set_focusable`
 |`{ enabled: boolean }`
 |`void` — turned on only while the user types a question
 |
|`stealth_status`
 |`{}`
 |`{ protected: boolean, windowsBuild: number, supported: boolean }`
 |
|`secret_set`
 |`{ provider: string, value: string }`
 |`void`
 |
|`secret_get`
 |`{ provider: string }`
 |`string | null`
 |
|`secret_delete`
 |`{ provider: string }`
 |`void`
 |
### Audio channel

```ts
<();
onFrame.onmessage = (f) => stt[f.speaker].send(Int16Array.from(f.pcm).buffer);
await invoke('audio_start', { mode: 'dual', onFrame });]]>
```
At 50 frames per second per speaker this is about 100 small messages a second, which a Tauri `Channel` handles easily. If profiling shows overhead, switch `pcm` to a base64 string or batch 2 frames per message.

### Rust events (Rust → TypeScript, `emit`)

```ts

```

### Engine → UI
The engine and UI run in the same webview, so they share Zustand stores directly (no IPC): `useSession` (status, transcript turns, partial text), `useCards` (suggestions and feedback by `questionId`), `useFiles`, `useSettings`.

## 10. Stealth, security, privacy and consent

### 10.1 Stealth window setup

```json

```

```rust
 tauri::Result]]>< {
    let hwnd = HWND(win.hwnd()?.0);
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex | WS_EX_NOACTIVATE.0 as isize | WS_EX_TOOLWINDOW.0 as isize);
    }
    win.set_content_protected(true)?;   // WDA_EXCLUDEFROMCAPTURE
    Ok(())
}]]>
```

- Typing: the "type a question" hotkey calls `window_set_focusable(true)` and focuses the input; Enter or Esc sets it back to `false` so focus returns to the meeting app.

- Every window (overlay, settings, toasts) is created with `contentProtected: true`.

- Old Windows: if the build is below 19041, show a red "Visible in share" banner and keep stealth off.

- Self-test: at session start the Rust side calls `GetWindowDisplayAffinity` on each window and reports `protected` in `stealth_status`. The manual stealth matrix (section 11.1) is the real proof.

### 10.2 Security

- Tauri capabilities allow only the plugins and commands we use; `plugin-http` is limited to the Deepgram, Groq, Google, Anthropic and OpenAI API hosts.

- Strict Content Security Policy in `tauri.conf.json`; no remote content is loaded.

- API keys live in Windows Credential Manager; the engine reads a key only when opening a connection and never logs it.

- Signed builds before public release.

### 10.3 Privacy

- Audio goes only to the STT provider as a stream; it is never saved.

- Files and transcripts stay on the PC in SQLite. Each LLM call sends only the top chunks and the last 2 minutes of transcript.

- "Delete all data" in settings wipes the database, settings and stored keys.

### 10.4 Consent

- GhostPilot records other people's voices, so the user must tell people on the call. At session start the app shows a reminder with a one-click copy of: "I'm using an AI assistant to take notes during this call."

- The product is for work calls. It has no features for interviews, exams or getting around monitoring tools.

## 11. Testing plan
Three things must be proven before beta: the overlay never shows in a share, answers are fast, and feedback is correct.

### 11.1 Stealth matrix (manual, every release)

|Platform
 |Client
 |Share modes
 |
|Google Meet
 |Chrome, Edge
 |Entire screen, window, tab
 |
|Zoom
 |Desktop app
 |Screen, window, portion of screen
 |
|Microsoft Teams
 |New Teams desktop
 |Screen, window
 |
|Discord
 |Desktop app
 |Go Live screen and application
 |
|Recording
 |OBS, Snipping Tool, PrtSc
 |Display capture, screenshot
 |Pass = the overlay is absent from the remote view or recording in every case, on Windows 10 22H2 and Windows 11.

### 11.2 Latency harness (automated)

- `tests/fixtures/audio/` holds recorded sample calls as two WAV files (A and B) plus a list of expected questions.

- A dev-only `audio_start` mode (`mode: 'fixture'`) streams the WAVs through the same `Channel` in real time instead of live capture.

- Each answer logs: end-of-turn time, final transcript time, first token time, done time. The test fails if p50 first-word latency > 1.5 s or p95 > 2.5 s over 20 questions.

### 11.3 Quality checks

- Question detector: 100 labelled turns (questions, fillers, statements); target ≥ 90% correct.

- Feedback: 30 question / reply pairs with known good, vague and wrong replies; target ≥ 80% correct verdicts and no invented facts.

- Transcription: word error rate on Indian English sample calls; compare Deepgram `en-IN` and `multi`.

### 11.4 Unit tests

- Vitest (TypeScript): turn manager, question detector, FTS query builder, prompt builders (token limits), Zod schemas, LLM router failover with mocked providers.

- cargo test (Rust): resampler output length and format, frame chunking (exactly 320 samples per frame), Windows build check.

## 12. Build plan for Claude
Build in this order. Each milestone ends with something you can run and check. Claude should finish and verify one milestone before starting the next, and keep `CLAUDE.md` updated with commands and decisions.

### M0 — Scaffold (day 1–2)

- `pnpm create tauri-app` style setup by hand: Next.js App Router at the root with `output: 'export'`, `images.unoptimized: true`; Tauri v2 in `src-tauri` with `frontendDist: '../out'` and `devUrl: 'http://localhost:3000'`

- Tailwind + shadcn/ui; folder layout from section 8

- Register plugins: sql (with FTS5 check), store, http, global-shortcut, fs, dialog, single-instance

- One working `invoke` round trip and one `Channel` test (Rust sends a counter to the UI)

- `CLAUDE.md` with dev, build, test commands

### M1 — Hidden overlay (week 1)

- Overlay window config and `window.rs` (content protection, `WS_EX_NOACTIVATE`, click-through), show/hide and panic hotkeys

- `window_set_focusable` flow for typing a question

- Windows build check + `stealth_status`

- Manually pass the stealth matrix (section 11.1)

### M2 — Two-side live transcript (week 2)

- `audio/capture.rs`: WASAPI mic + loopback capture on separate threads, resample to 16 kHz mono, 20 ms frames to the `Channel` (use OpenCluely V2's dual capture as the reference)

- Fixture mode that streams WAV files through the same `Channel`

- `engine/stt/deepgram.ts`: one socket per speaker, partial + final, reconnect

- TurnManager and the live transcript ticker (A and B labelled)

### M3 — Fast answers (week 3)

- Keyring commands + API key screen in settings

- LLM router (AI SDK + `plugin-http` fetch, Groq + Gemini, failover, timing logs)

- Question detector (rules + LLM fallback) with unit tests

- Answer flow with streaming SuggestionCard, typed questions and "answer last"

- Speculative start with abort; latency harness reaches p50 ≤ 1.5 s

### M4 — Feedback and files (week 4)

- Ingest worker (PDF, DOCX, TXT, MD), chunks + FTS5 search, FilesPanel

- Answers use file chunks and show sources

- QaPair matching and feedback flow with `generateObject` + Zod; FeedbackCard (green / amber / red)

- Both toggles wired to settings and hotkeys

- Feedback quality set (30 pairs) passing

### M5 — Polish and ship beta (week 5–6)

- Session summary and history page

- Settings page: keys, devices, toggles, hotkeys, privacy, delete-all

- Consent reminder at session start

- NSIS installer + `plugin-updater` with GitHub Releases

- Full stealth matrix and latency tests on clean Windows 10 and Windows 11 machines

### First prompt to give Claude

```

```

## 13. Risks, open questions and sources

### Risks

|Risk
 |Mitigation
 |
|Rust audio code is new to the team
 |Keep it in one module with a tiny interface; follow OpenCluely V2's dual capture; Claude writes it with tests
 |
|Loopback capture fails on some drivers or Bluetooth headsets
 |Test early in M2; let the user pick the output device; restart capture on `audio:device-changed`
 |
|Echo: B's voice leaks into A's stream through speakers
 |Recommend headphones; drop A segments that match a B segment in the same 1 s window
 |
|CORS or streaming issues calling LLMs from the webview
 |All LLM calls go through `plugin-http` fetch; test streaming in M3 day 1
 |
|Latency over 1.5 s on slow networks
 |Speculative start, small prompts, failover to the faster provider, timing logs
 |
|A meeting app or Windows update breaks capture hiding
 |Stealth matrix every release; `stealth_status` check at session start
 |
|SmartScreen warns on the unsigned installer
 |Buy a code-signing certificate before public release
 |
### Open questions

- Deepgram `en-IN` or `multi` for Hinglish calls? Decide after the M2 word-error-rate test.

- Groq or Gemini Flash as the default live model? Decide from M3 latency logs.

- Should feedback show during the call, or only as a quiet badge until B opens it?

- Final product name.

### Sources

- OpenCluely V2 repository (TechyCSR): reference for Tauri v2 stealth flags, dual audio capture and provider failover

- OpenCluely blog: mic and system audio captions

- Pluely (Tauri + React)

- SetWindowDisplayAffinity, Microsoft Learn

- GhostPilot PRD v2.0 (simplified), 9 Dec 2026
