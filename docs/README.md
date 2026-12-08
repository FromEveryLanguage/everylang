# Docs index

Short, surfaced-not-comprehensive documentation. Coding agents can grep; humans start here.

## Orientation

- [ARCHITECTURE.md](ARCHITECTURE.md) — component map: what runs where, who writes what into
  the shared Yjs doc, and what each component's true input boundary is. **Start here.**
- [../CLAUDE.md](../CLAUDE.md) — agent-facing project guide (commands, conventions, patterns).

## Operations

- [OPERATIONS.md](OPERATIONS.md) — after an incident: where production's logs are (including
  from earlier containers), reading session docs from the host, and lining up live-audio logs
  with transcripts.
- [SMOKE_TEST.md](SMOKE_TEST.md) — the pre-service manual smoke-test checklist, and how PRs
  declare which sections they touch.
- [CURRENT_SESSION.md](CURRENT_SESSION.md) — which doc everything reads and writes, and who
  decides: the server-owned pin/proposal/date precedence, the operator control on `/status`,
  and why `SESSION_TIMEZONE` has to be the church's zone. **Read before changing anything
  that resolves a doc id.**
- [LAYOUT_URLS.md](LAYOUT_URLS.md) — building a layout URL by hand (booth screens, combinations
  the landing page has no card for): the `|`/`,` grammar and copyable examples.
- [WRITE_KEYS.md](WRITE_KEYS.md) — shared-key write authorization: what needs a key, the
  observe→enforce rollout, how each device is given one, and how to rotate.
- [LIVE_AUDIO_CALIBRATION.md](LIVE_AUDIO_CALIBRATION.md) — setting the live-audio level bars
  (silence gating, pause bar) for a new sound board: one service, one report, and how to read
  the `/status` level chart. **Do this for every new deployment or board.**
- [OBSERVABILITY.md](OBSERVABILITY.md) — what to observe about the live-audio backend
  (status/liveness) and where to pull it from: PostHog events, in-process state, LiveKit, Yjs.
- [live-audio-journal.md](live-audio-journal.md) — the dated record for live audio: what
  broke, the evidence, and why the code looks the way it does. **Add an entry when a service
  teaches us something**, rather than writing the story into code comments. Its longest part
  is how the translation bridge survives LiveKit and Gemini dropping connections under it. Incident history (two "active but deaf"
  outages and one "fed twice"), the invariant, and the defense layers. **Read before changing the bridge's
  subscription or reconnect paths** — the failure mode is silent, and the sample code this
  subsystem came from does not defend against it. Written to be upstreamable.
- [live-audio-state-architecture.md](live-audio-state-architecture.md) — the live-translation
  subsystem one level up from the bridge: every state machine it contains (client + server),
  the presence supervisor that reconciles them against LiveKit, and the edge-case catalog with
  what each case does today. **Read before changing the supervisor, bridge lifecycle, or the
  listener's ensure-loop** — the closed rows name the mechanism that closed them. Ends with the
  short list of gaps that are still open, all of them in the browser.

## Design docs

- [adr-001-server-owned-slide-sync.md](adr-001-server-owned-slide-sync.md) — **ADR (accepted, implemented):**
  the server owns slide publishing and translation; the Proclaim service becomes a snapshot
  pusher with no Yjs dependency. Why a CRDT client shouldn't make the "spend a model call?"
  decision; one server-owned, operator-overridable source-selection policy for both the
  slide feed and the audio feed; the migration.
- [slide-translations-plan.md](slide-translations-plan.md) — slide translation agent design.
- [LANDING_PAGE.md](LANDING_PAGE.md) — landing-page redesign brief (proposal): what a
  first-time attendee hits today, the one-question reframe, the per-deployment config set,
  and the capability model that decides which language card goes where.
- Replay harness design: [#70](https://github.com/kcarnold/live-notes/issues/70) —
  record-at-the-boundary replay of full services for testing and accountability.

## Subsystem references

- [PROCLAIM_INTEGRATION.md](PROCLAIM_INTEGRATION.md), [PROCLAIM_DATA_FORMAT.md](PROCLAIM_DATA_FORMAT.md),
  [PROCLAIM_SERVICE_SETUP.md](PROCLAIM_SERVICE_SETUP.md) — Proclaim sync service.
- [PROCLAIM_SLIDE_OCR.md](PROCLAIM_SLIDE_OCR.md) — getting exact slide text by OCRing the
  local API's rendered slide images (exploratory; not used yet).
- [ENVIRONMENT.md](ENVIRONMENT.md) — environment variables grouped by the subsystem they turn on.
- [TESTING.md](TESTING.md) — test layout, fakes and fixtures, the pure-component/container pattern.
- [TRANSLATION_PIPELINE.md](TRANSLATION_PIPELINE.md) — how notes blocks get translated and cached.
- [TTS.md](TTS.md) — text-to-speech: playback hook, playhead auto-play, race handling.
- [BLOCK_EDITOR.md](BLOCK_EDITOR.md) — the collaborative block editor: block structure, shortcuts.
- [DUMP_DOCS.md](DUMP_DOCS.md) — Yjs doc dumper: bulk end-state JSON extraction across every
  day's doc. Knows about fewer keys than the doc holds; `sessionExport.ts` is the reader that
  tracks it most closely.

## Writing docs here

**Don't hard-code in prose anything a reader could look up in the code.** Every stale thing
found in the 2026-09 audit was a fact duplicated from code into a sentence, where the copy
nearest the change got updated and the far copy didn't.

In practice:

- **No line numbers.** Link the file, name the symbol; `grep` finds it, and the anchor rots on
  the next edit above it. (40 such anchors were deleted in that audit; several already pointed
  at blank lines.)
- **No default values, timeouts, model names, ports or intervals.** Name the constant or the
  env var and say where it is read. Say *why* the value is what it is — that part doesn't rot.
- **No re-listing of things the code enumerates**: env vars (`template-.env` is the list),
  route names, Yjs doc keys, layout component names. Point at the one place that has to be
  right for the program to work.
- **Keep status out of reference docs.** "Not yet built" belongs in an issue, which has a close
  button. A doc doesn't, so every "not yet" sentence is a future lie with no expiry.

What *is* worth writing here is the part the code can't say: why a design is the way it is, what
broke to make it that way, and what would break if someone changed it back.
