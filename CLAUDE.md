# GhostPilot — notes for Claude

Hidden overlay copilot for work calls. Tauri v2 (Rust, thin) + Next.js static export (TypeScript, everything else).
Spec: `TECH_DESIGN.md`. Decisions and drafted gaps: `DECISIONS.md` (read before changing contracts).

## Commands
| Command | Does |
|---|---|
| `pnpm tauri dev` | next dev + Tauri app with hot reload |
| `pnpm tauri build --bundles nsis` | static export to `out/` + Rust release build → NSIS installer |
| `pnpm test` | Vitest (engine) |
| `pnpm typecheck` / `pnpm lint` | `tsc --noEmit` / ESLint |
| `cargo clippy --all-targets` / `cargo test` (in `src-tauri`) | Rust lint and tests |
| `pnpm board` | agent status board at http://localhost:4321 |

Windows only (10 build 19041+ / 11). Rust toolchain `stable-x86_64-pc-windows-msvc`, VS C++ build tools.

## Rules
- Rust stays small: audio capture, screen text, window flags, keyring, Windows build check. Everything else is TypeScript.
- Contracts are fixed: `src/shared/types.ts`, `src/shared/native.ts`, `src/shared/schemas.ts`, `src/engine/contracts.ts`.
  Changing one = update both languages + a line in `DECISIONS.md`.
- Engine modules (`src/engine/**`) never import `@tauri-apps/*`; Tauri things are injected (fetch, key getters). Only `src/lib/**` and `src/engine/session.ts` touch Tauri.
- Never log API keys. Never write audio or transcripts to disk: there is no database, calls live in memory only (X4).
- Every engine module has Vitest tests in `tests/engine/`.
- No interview / exam / proctoring-evasion features (D10). The screen hotkey must keep refusing tests and hiring assessments (X8).

## Multi-agent build protocol
Each agent reports progress with `node ops/status.mjs <agent-id> --state working --task "..." --progress N --log "..."`
(see the header of `ops/status.mjs` for all flags). Report at least at every step change. Only edit files in your own
area; if you need a contract change, stop and report `--state blocked` with the reason.

## Build output
Rust builds go to `%LOCALAPPDATA%\ghostpilot-target` (see `src-tauri/.cargo/config.toml`), not `src-tauri/target`:
the repo lives in OneDrive and the target dir is several GB. The NSIS installer ends up in
`%LOCALAPPDATA%\ghostpilot-target\release\bundle\nsis\`.

## Branches
- `main`: stable branch. Only merge `dev` into it once something is tested and working. Never commit to it directly.
- `dev`: all day-to-day work and testing. Commit and push here.
