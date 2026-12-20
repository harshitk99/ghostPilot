# GhostPilot

A hidden overlay copilot for work calls on Google Meet, Zoom, Teams and Discord (Windows 10 2004+ / 11).
It hears both sides of the call (A = the other people, B = you), suggests a short answer when A asks a question,
and after you reply, tells you what you missed and gives a better line.

- **Hidden:** the overlay is excluded from screen shares and recordings (`WDA_EXCLUDEFROMCAPTURE`) and never takes focus from the meeting app.
- **Reads your screen:** Ctrl+Alt+S reads the text on the monitor under your mouse (slides, docs, errors) and suggests what to say, answering up to 5 questions at once. The picture stays on your PC; the text goes to your answer model. It refuses tests, exams and hiring assessments.
- **Fast:** Deepgram streaming STT plus a speculative LLM start; target is first words on screen within 1.5 s of A finishing.
- **Private:** your own API keys stay in Windows Credential Manager. Audio, transcripts and answers are never saved; they live in memory until you close the app.
- **Consent:** GhostPilot records other people's voices, so tell people on the call. The app shows a reminder at session start.

Spec: [`TECH_DESIGN.md`](TECH_DESIGN.md) · Decisions and deviations: [`DECISIONS.md`](DECISIONS.md) · Notes for Claude: [`CLAUDE.md`](CLAUDE.md)

## Stack
Tauri v2 (thin Rust layer: WASAPI mic + loopback capture, window flags, keyring) · Next.js 16 static export ·
React 19 · Tailwind 4 · Zustand · Vercel AI SDK (Groq / Gemini / Anthropic / OpenAI) · Deepgram.

## Run it
Requirements: Node 22+, pnpm, Rust `stable-x86_64-pc-windows-msvc`, Visual Studio C++ build tools, WebView2.

```sh
pnpm install
pnpm tauri dev                       # app with hot reload
pnpm test                            # Vitest (engine, UI stores, session integration)
pnpm typecheck && pnpm lint
cd src-tauri && cargo clippy --all-targets -- -D warnings && cargo test
pnpm tauri build --bundles nsis      # installer
```

Rust build output goes to `%LOCALAPPDATA%\ghostpilot-target` (see `src-tauri/.cargo/config.toml`), so large
artifacts stay out of synced folders.

First run: open Settings → API keys and add a Deepgram key plus a Groq or Gemini key. Then pick your microphone under Audio.

## Layout
```
src/app/          overlay (/) and settings routes
src/components/   overlay cards, settings tabs, ui primitives
src/engine/       stt/, turns/, copilot/, llm/, session.ts (wiring)
src/shared/       contracts shared by TS and Rust
src/stores/       Zustand stores the engine writes to
src-tauri/        Rust: audio/, window.rs, secrets.rs, system.rs
tests/            Vitest suites + fixtures
ops/              agent status board used during the multi-agent build (`pnpm board`)
```

## Status
MVP code for milestones M0–M4 is written. Every area was reviewed and approved by code-review agents. Verified on a real machine:
the overlay is hidden from capture and keeps its no-focus flags, and loopback capture works.
Not yet verified, needs real calls and keys: the stealth matrix across Meet, Zoom, Teams and Discord, live Deepgram and LLM latency, and feedback quality.
M5 (updater, signing) is still to do.
