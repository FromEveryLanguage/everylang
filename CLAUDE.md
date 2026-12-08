# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

A **live translation application** for church services and talks: sermon notes, Proclaim
slides, and live speech, translated into several languages and shown in URL-configurable layouts.

- **Frontend**: React + TypeScript + Vite + Tailwind; **backend**: Express ([server.ts](server.ts))
- **Shared state**: Y-Sweet/Yjs, one doc per service; **translation**: Gemini; **TTS**: ElevenLabs
- **Proclaim integration**: a Python service on the Proclaim Mac POSTs what Proclaim shows; the
  server publishes it into Yjs and translates ahead ([ADR-001](docs/adr-001-server-owned-slide-sync.md))
- **Live speech translation** ([live-audio/](live-audio/)): LiveKit rooms + Gemini Live
  translator bots, which publish translated audio and live transcripts
- **macOS Audio Feeder** ([macos-audio-feeder/](macos-audio-feeder/)): a native Swift menu-bar
  app that publishes a sound-board channel to LiveKit — see *Swift* below

**Start with [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** (what runs where, who writes what
into the shared doc, key files). [docs/README.md](docs/README.md) indexes the rest.
[docs/SMOKE_TEST.md](docs/SMOKE_TEST.md) is the pre-service checklist — PR descriptions should
declare which of its sections they touch.

## Development Commands

```bash
cp template-.env .env      # then fill in API keys
npm install                # always first: build and tests fail on module resolution without it

npm run dev:server         # backend
npm run dev                # frontend (separate terminal)

npm test -- --no-color                     # always --no-color from tools/agents
npm test -- path/to/test.ts --run          # one file
npm run lint
npm run typecheck                          # NOT `tsc --noEmit -p .` (see below)
npm run build && npm start                 # production build + serve

docker compose build && docker compose up -d   # deploy; env from .env (compose.yaml)
```

- **Environment variables:** `template-.env` lists every one, with comments; a variable missing
  from it is a bug in the template. [docs/ENVIRONMENT.md](docs/ENVIRONMENT.md) groups them by
  subsystem.
- The root `tsconfig.json` is solution-style (`files: []` + `references`), so plain
  `tsc --noEmit -p .` silently checks nothing. Use `npm run typecheck` (or `tsc -b`).
- Throwaway scripts that import project deps must live *inside* the repo (delete after):
  Node resolves `import 'express'` upward from the script's own directory, so a scratchpad
  outside the tree can't see `node_modules`. And in a `.claude/worktrees/` checkout the SPA
  catch-all's `sendFile` 404s deep links (it refuses dot-segments in the path), so probe `/`.

### Python (Proclaim service)

Always go through `uv run`, so the locked environment is used.

```bash
uv run proclaim_service.py                       # run it (needs Proclaim)
uv run proclaim_service.py --record PATH.jsonl   # record the snapshot stream; --replay PATH to replay
uv run pytest                                    # tests (config in pyproject.toml)
uv run pytest -m slow                            # also the slow ones: run when you edit proclaim_service_launch.sh
```

**Don't move or rename `proclaim_service_launch.sh` or `proclaim_service.py`.** Installed
LaunchAgent plists hard-code their paths and auto-update never rewrites them, so every booth
Mac breaks on its next launch. The modules they import are free to move. Releasing is
`git push origin main:proclaim-stable` — never after Thursday. Details:
[docs/PROCLAIM_SERVICE_SETUP.md](docs/PROCLAIM_SERVICE_SETUP.md).

### Swift (macOS Audio Feeder)

**Nothing in the npm or uv toolchain touches it** — a `*.ts`/`*.py` sweep misses it entirely.

```bash
cd macos-audio-feeder
swift test                 # AudioFeederCore: pure logic, no Xcode needed
xcodegen generate          # re-run after ADDING or REMOVING files (project.yml is the source of truth)
xcodebuild -project AudioFeeder.xcodeproj -scheme AudioFeederApp build
```

**Put new decision logic in `AudioFeederCore` and test it there** — `AudioFeederApp`
(CoreAudio/LiveKit/SwiftUI) has no test target. Read
[macos-audio-feeder/NOTEBOOK.md](macos-audio-feeder/NOTEBOOK.md) before touching packaging,
entitlements, or connect/retry logic.

## Things that are easy to get wrong

- **Which doc is "the current session" is server-owned.** Never compute it from the date on a
  client; ask the server. Read [docs/CURRENT_SESSION.md](docs/CURRENT_SESSION.md) before
  touching anything that resolves a doc id.
- **Write keys** gate editing, the microphone, and endpoints that spend money; reading never
  needs one. [docs/WRITE_KEYS.md](docs/WRITE_KEYS.md).
- **Two language namespaces:** notes and slides use display names (`French`), live audio uses
  BCP-47 codes (`fr`). **English is not privileged** in live audio: the spoken language is
  declared per session by the broadcaster.
- Before changing the live-audio bridge, read [docs/live-audio-journal.md](docs/live-audio-journal.md),
  and add to it rather than writing incident history into comments.

## Patterns

- **UI strings** live in [src/strings.ts](src/strings.ts): add to the `AppStrings` interface,
  then give a value for every locale in `SUPPORTED_LOCALES`. Components call `useStrings()`
  themselves; don't pass strings as props.
- **Pure component + Yjs container.** Put the logic in a pure component that takes plain props
  (`BilingualBlockViewer`, `CurrentSlideViewer`, `SlideReview`) and test that; a thin container
  reads Yjs and passes data down. [docs/TESTING.md](docs/TESTING.md) has the pattern and the
  test layout, fakes, and fixtures on both the TypeScript and Python sides.
- [serverBoot.test.ts](serverBoot.test.ts) is the only test that boots the real `server.ts`;
  keep it passing when you add a required env var or top-level startup code.

Subsystem references: [translation pipeline](docs/TRANSLATION_PIPELINE.md),
[TTS](docs/TTS.md), [block editor](docs/BLOCK_EDITOR.md),
[Proclaim](docs/PROCLAIM_INTEGRATION.md), [layout URLs](docs/LAYOUT_URLS.md).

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

## LiveKit

LiveKit evolves fast; check current docs rather than memory. Run `lk docs --help` once, and
`lk docs <command> --help` before first use of a command. Prefer browsing (`overview`,
`get-page`) over `search`, and `search` over `code-search`.
