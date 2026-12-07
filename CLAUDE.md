# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is a **live translation application** for presentations/talks. It provides AI-powered translation into multiple languages, displayed in configurable layouts. The system uses:

- **Real-time collaboration**: Y-Sweet/Yjs for shared state across viewers
- **Translation**: Google Gemini for AI-powered translation
- **Text-to-Speech**: ElevenLabs for audio playback of translations
- **Proclaim integration**: Python service reading Proclaim and POSTing what it shows to the
  server, which publishes the slides into Yjs and translates ahead ([ADR-001](docs/adr-001-server-owned-slide-sync.md))
- **Frontend**: React + TypeScript + Vite + Tailwind CSS
- **Backend**: Express server
- **Live speech translation**: LiveKit rooms + Gemini Live ([live-audio/](live-audio/)) — a broadcaster publishes mic audio; per-language translator bots stream it through Gemini Live and publish translated audio + live transcripts
- **macOS Audio Feeder** ([macos-audio-feeder/](macos-audio-feeder/)): a **native Swift/SwiftUI menu-bar app** — the only non-web, non-Python component in the repo. It takes one channel off the sound board and publishes it to the LiveKit room on a schedule, as an unattended alternative to the browser broadcast page. Built and tested with `swift test` / Xcode, **not** `npm test`

**Start with [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** for the component map (what runs where, who writes what into the shared Yjs doc). [docs/README.md](docs/README.md) is the docs index; [docs/SMOKE_TEST.md](docs/SMOKE_TEST.md) is the manual pre-service smoke checklist — PR descriptions should declare which of its sections they touch.

## Development Commands

### Setup
```bash
# Copy environment template and fill in API keys
cp template-.env .env

# Install dependencies
npm install
```

Environment variables: [docs/ENVIRONMENT.md](docs/ENVIRONMENT.md).

### Development
```bash
# Run backend server (port 8000 by default)
npm run dev:server

# Run frontend dev server (in separate terminal)
npm run dev

# OPTIONAL: Run Proclaim integration service (in separate terminal, requires Proclaim running)
# See docs/PROCLAIM_INTEGRATION.md for full setup instructions
uv run proclaim_service.py
```

### Testing & Building
```bash
# Run tests
npm test

# Run tests without ANSI color codes (useful for agents/CI)
npm test -- --no-color

# Run specific test file
npm test -- path/to/test.ts --run

# Lint code
npm run lint

# Type-check without a full production build
npm run typecheck

# Build for production (requires npm install first)
npm run build

# Start production server (serves built files)
npm start
```

**Important**:
- Always run `npm install` before building or testing, especially in fresh environments. The build will fail with module resolution errors if dependencies aren't installed.
- When running tests via tools/agents, use `--no-color` flag to disable ANSI color codes in output.
- The root `tsconfig.json` is a solution-style config (`files: []` + `references`), so plain `tsc --noEmit -p .` silently checks nothing. Use `npm run typecheck` (or `tsc -b`) to actually type-check.
- Throwaway scripts that import project deps must live *inside* the repo (delete after):
  Node resolves `import 'express'` upward from the script's own directory, so a scratchpad
  outside the tree can't see `node_modules`. And in a `.claude/worktrees/` checkout the SPA
  catch-all's `sendFile` 404s deep links (it refuses dot-segments in the path), so probe `/`.

### Swift (macOS Audio Feeder)

[macos-audio-feeder/](macos-audio-feeder/) is a native macOS menu-bar app. **Nothing in the
npm or uv toolchain touches it** — searching only `*.ts`/`*.tsx`/`*.py` will miss it entirely.

```bash
cd macos-audio-feeder
swift test                 # AudioFeederCore: pure logic, fast, no Xcode needed
xcodegen generate          # regenerate AudioFeeder.xcodeproj (source list is captured here,
                           # so re-run after ADDING or REMOVING files)
xcodebuild -project AudioFeeder.xcodeproj -scheme AudioFeederApp build
```

The split is deliberate: `AudioFeederCore` holds pure, dependency-free logic (schedule
decisions, config, level metering, channel extraction, the LiveKit token contract, and the
current-session contract — it asks the server which doc it is in, like everyone else) so it is
covered by `swift test`; `AudioFeederApp` holds everything needing CoreAudio/LiveKit/SwiftUI.
**Put new decision logic in the Core and test it there** — the app half has no test target.
The `.xcodeproj` is generated from `project.yml` and not checked in; that YAML is the
reviewable source of truth.

Read [macos-audio-feeder/NOTEBOOK.md](macos-audio-feeder/NOTEBOOK.md) before touching
packaging, entitlements, or connect/retry logic — it records failures that cost a service
(the App Sandbox blocking WebRTC's UDP sockets, silent disconnects) and the rules they earned.

### Python (Proclaim service)

The Proclaim integration ([proclaim_service.py](proclaim_service.py)) is a standalone Python
program managed with [uv](https://docs.astral.sh/uv/) (see [pyproject.toml](pyproject.toml)).
Always invoke Python through `uv run` so the locked environment (`uv.lock`) is used.

```bash
# Run the service
uv run proclaim_service.py

# Record the live slide-feed snapshot stream for later replay (issue #70)
uv run proclaim_service.py --record recordings/service.jsonl

# Replay a recording against Y-Sweet (fresh doc-test-<epoch> unless a doc id is given)
uv run proclaim_service.py --replay recordings/service.jsonl [--replay-speed 4]

# Run the Python tests (pytest, config in [tool.pytest.ini_options])
uv run pytest

# Run a single test
uv run pytest tests/test_snapshot_pusher.py::test_keeps_retrying_through_a_server_outage

# Run the `slow` tests too (deselected by default; CI always runs them)
uv run pytest -m slow
```

Test layout, fakes, and fixtures: [docs/TESTING.md](docs/TESTING.md).


### Deployment
```bash
# Build and run with Docker Compose
docker compose build
docker compose up -d

# View logs
docker compose logs -f

# Stop
docker compose down
```

**Docker Notes**:
- Environment variables are loaded from `.env` file automatically (see `compose.yaml`)
- Audio cache is persisted in `./audio-cache` directory
- PostHog sourcemaps are uploaded during build if `POSTHOG_CLI_TOKEN` is provided

## Architecture

### Write Authorization

Shared per-device keys, not user logins ([writeAuth.ts](writeAuth.ts), browser side
[src/writeKey.ts](src/writeKey.ts), Python side [write_key.py](write_key.py)). Viewers need
no key; a key is what buys a *writable* Y-Sweet token, the broadcaster's microphone, and the
endpoints that spend money. Clients present it as `X-Write-Key`. Defaults to `observe` mode,
which records every privileged request and allows it anyway. Full picture:
[docs/WRITE_KEYS.md](docs/WRITE_KEYS.md).

### The Current Session

Which Y-Sweet doc everything reads and writes is a **server-owned fact**, not a formula each
component re-derives ([sessionRegistry.ts](sessionRegistry.ts), routes in
[sessionRoutes.ts](sessionRoutes.ts), browser side [src/getDocId.ts](src/getDocId.ts) +
[src/SessionGate.tsx](src/SessionGate.tsx); the Proclaim service's proposal rides its snapshot
POST, [slideSnapshotRoutes.ts](slideSnapshotRoutes.ts)).

Precedence: `?doc=` / explicit `doc_id` override → an operator pin set from `/status` →
the Proclaim service's accepted proposal → the date in `SESSION_TIMEZONE`. The service
*proposes* what is on air and connects to whatever it is told; a show dated before today is
refused (`stale`), which is exactly the failure in #111. Pins lapse at 4am. Nobody keeps a
client-side copy of the date formula — an unreachable server is reported, not guessed
around. Writer sightings (`GET /api/session/writers`, shown on `/status`) make "the service
is down" and "the service is writing to last week's doc" look different.

Full picture: [docs/CURRENT_SESSION.md](docs/CURRENT_SESSION.md).

### Core Collaboration Flow

Shared Yjs data structures: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#core-collaboration-flow).

### Translation Pipeline

See [docs/TRANSLATION_PIPELINE.md](docs/TRANSLATION_PIPELINE.md).

### Text-to-Speech (TTS) System

See [docs/TTS.md](docs/TTS.md).

### Block-Based Editor

See [docs/BLOCK_EDITOR.md](docs/BLOCK_EDITOR.md).

### Proclaim Integration

The app integrates with **Proclaim** (church presentation software) to display current slide content in real-time. See [docs/PROCLAIM_INTEGRATION.md](docs/PROCLAIM_INTEGRATION.md) for full documentation.

LaunchAgent install, auto-update, and the `/api/config` endpoint: [docs/PROCLAIM_SERVICE_SETUP.md](docs/PROCLAIM_SERVICE_SETUP.md).

### Layout System

See [docs/LAYOUT_URLS.md](docs/LAYOUT_URLS.md) (layout system, editor vs viewer mode).

## Writing docs and comments

**Don't hard-code in prose anything that can be looked up in the code.** Name the file and the
symbol; let `grep` do the rest. This applies to this file too — several things in it were wrong
for months because they restated a value the code owns.

Specifically: no line numbers, no default values or timeouts or model names, no re-listing of
what the code already enumerates (env vars, routes, Yjs doc keys, layout component names).
Point at the single place that has to be correct for the program to run.

What is worth writing down is what the code cannot say: why a design is the way it is, what
broke to produce it, and what would break if it were changed back. [docs/README.md](docs/README.md#writing-docs-here)
has the longer version and the evidence behind it.

## Key Files

Moved to [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#key-files).

## Important Patterns

### Yjs State Updates

Always use Yjs methods to update shared state:

```typescript
// Y.Text
const yText = ydoc.getText('key');
yText.delete(0, yText.length);  // Clear
yText.insert(0, 'new content');  // Insert

// Y.Map
const yMap = ydoc.getMap('key');
yMap.set('field', 'value');
yMap.get('field');
```

### UI Localization

UI strings are localized via [src/strings.ts](src/strings.ts) and [src/useLocale.ts](src/useLocale.ts):

- **Supported locales**: defined in `SupportedLocale` and `SUPPORTED_LOCALES`
- **Adding strings**: Add to `AppStrings` interface, then add a value for every locale in `SUPPORTED_LOCALES` in the `strings` record
- **Using strings in components**: Call `useStrings()` directly inside the component — do not pass strings as props
- **Locale resolution**: URL `?locale=` param takes priority, then `navigator.languages`, then defaults to `en`
- **`LANGUAGE_BCP47`**: Maps translation language names (e.g. `'French'`) to BCP 47 codes — separate from UI locale

### Translation Cache Keys

Translation cache keys combine language and content ([src/translationUtils.ts](src/translationUtils.ts)):
```typescript
translationCacheKey(language, chunkText) // Returns "{language}:{chunkText}"
```

### Testing

Component testing pattern, testing philosophy, test infrastructure: [docs/TESTING.md](docs/TESTING.md).

## LiveKit

LiveKit is a fast-evolving project. Always refer to the latest documentation. Run `lk docs --help` to see available commands. Key commands: `lk docs overview`, `lk docs search`, `lk docs get-page`, `lk docs code-search`, `lk docs changelog`, `lk docs pricing-info`. Run `lk docs <command> --help` before using a command for the first time. Prefer browsing (`overview`, `get-page`) over search, and `search` over `code-search`, as docs pages provide better context than raw code.
