# Architecture map

One page: what runs where, how data flows, and — most importantly — **who writes what into
the shared Yjs doc and what each writer's true input is**. That distinction (stimulus vs.
derived data) drives the testing/replay strategy.

## Components

```
 sound booth / stage                      server (docker compose)              external SaaS
┌────────────────────┐                  ┌──────────────────────────┐
│ Broadcaster        │── mic (WebRTC) ─▶│ LiveKit room             │
│ (BroadcastControl  │                  │   ▲            │         │
│  in a browser, OR  │                  │   │ translated │ source  │
│  the macOS Audio   │                  │   │ audio      ▼ audio   │
│  Feeder app)       │                  │ translation-bridge ──────┼──▶ Gemini Live
┌────────────────────┐                  │  (per language, spawned  │    (translate speech)
│ Proclaim Mac       │                  │   on listener demand by  │
│ proclaim_service.py│─┐                │   translation-session-   │
└────────────────────┘ │                │   manager)               │
                       │ Y-Sweet WS     ├──────────────────────────┤
┌────────────────────┐ │                │ Express server           │──▶ Gemini (block +
│ Browser clients    │ ├───────────────▶│  - Y-Sweet token auth    │     slide translation)
│  editor / viewers /│ │                │  - /api/requestTrans…    │──▶ ElevenLabs (TTS)
│  listeners         │─┘                │  - /api/translateItem    │──▶ PostHog (telemetry)
└────────────────────┘                  │  - TTS + audio cache     │
                                        ├──────────────────────────┤
                                        │ Y-Sweet (doc persistence)│
                                        └──────────────────────────┘
```

- **Browser app** (`src/`): block editor, translated/bilingual viewers, current-slide viewer,
  slide review UI, listen viewer (translated audio), live transcript, broadcast control.
  Layouts are URL-encoded (see `App.tsx`); `#editor` gates write access.
- **Express server** (`server.ts`): Y-Sweet token issuing (the auth chokepoint), translation
  endpoints, TTS with disk cache, `/api/config`; hosts the live-audio subsystem in-process.
- **live-audio** (`live-audio/`): `translation-session-manager` runs a supervisor loop that
  reconciles running `translation-bridge`s against LiveKit room presence — listeners carry a
  `listen=<lang>` participant attribute in their token, and the loop starts, recreates, or
  winds down one bridge per (session, language) to match (no refcounts or beacons). Each
  bridge subscribes to the organizer's LiveKit track (16 kHz in), streams to Gemini Live,
  publishes translated audio (24 kHz out), and writes the transcript into Yjs via
  `transcript-log`. When a Gemini session is swapped (goaway/reconnect), input frames are
  buffered across the gap and flushed into the fresh session, so a swap costs a little
  latency rather than dropped words (always on). A **cost path** — off unless
  `LIVE_AUDIO_SILENCE_THRESHOLD_DBFS` names a level (the template sets one that only
  a muted channel falls below) — additionally
  suspends a bridge's Gemini socket after ~30 s below that level, reopening on the first
  non-silent frame; the LiveKit participant/track stay live so listeners never resubscribe.
  That threshold is the feature's only switch: unset, it is −Infinity, every frame reads as
  voice, and nothing can suspend. It affects only what a bridge does while nobody speaks —
  *which* bridges exist is decided independently (see the supervisor below).
- **macOS Audio Feeder** (`macos-audio-feeder/`): a native menu-bar app (Swift/SwiftUI) that
  takes one channel off the sound board and publishes it to the LiveKit room on a schedule, so
  a service doesn't depend on someone opening the browser broadcast page. It joins as the
  *same* identity that page uses (`organizer-host`), and LiveKit permits one participant per
  identity, so **the app and the browser page are mutually exclusive** — whichever connects
  last evicts the other (handled deliberately: `DisconnectPolicy`). Split into
  `AudioFeederCore` (pure logic — schedule, config, levels, channel extraction, the token
  and current-session contracts; `swift test`, no Xcode) and `AudioFeederApp` (CoreAudio capture, LiveKit publish,
  UI; built by an XcodeGen-generated project). Publishing spends the room's microphone, so it
  carries a write key like everything else. Its own `README.md` covers operation and
  `NOTEBOOK.md` records why it looks the way it does — read the notebook before changing
  packaging, entitlements, or the connect/retry logic.
- **proclaim_service.py**: polls Proclaim's local HTTP API (sub-second while on air, backing
  off when not — see `PROCLAIM_POLL_INTERVAL*`) and reads its SQLite DB,
  and POSTs the full state (`FeedSnapshot`) to the server on every change and as a heartbeat.
  It holds no Yjs connection: the server publishes the slides and translates ahead
  ([ADR-001](adr-001-server-owned-slide-sync.md)). Installed as a macOS LaunchAgent
  that runs `proclaim_service_launch.sh`: every launch fast-forwards the checkout to the
  `proclaim-stable` release branch and then starts the service regardless of how the update
  went, so the machine degrades to "runs last version", never "doesn't run". The running SHA
  rides each snapshot and the server files it in the `status` map (`proclaimService`).
- **Y-Sweet**: persistence and fan-out for the per-service Y.Doc (`doc-YYYY-MM-DD`).

## The Yjs doc is stimulus + response mixed together

Every writer below shares one Y.Doc per service. When recording or replaying, record each
component at its **true input boundary** — never the Yjs doc wholesale, because most of the
doc is *derived* data that the system under test will regenerate.

| Writer | Writes into Yjs | True input boundary |
|---|---|---|
| Human editor (browser) | `sourceBlocks` edits | Keystrokes — these *are* Yjs deltas; Yjs-level recording is correct **only** for this writer |
| Server slide feed (`slideSnapshotRoutes.ts` / `slideSync.ts`, fed by `proclaim_service.py`) | `proclaimServiceOrder`, `proclaimPresentations`, `proclaimStatus`, `slideTranslations`, `status.proclaimService` | The `FeedSnapshot` POSTs — which the service builds from Proclaim's local HTTP API + `PresentationManager.db` |
| translation-bridge / transcript-log | `liveTranscriptSegments-{code}` (one utterance per entry, stamped `startedAt` + `endedAt`; the silence between utterances is derived from those, not stored) | Organizer audio track + Gemini Live responses — including *when* each delta arrived, which only the writer sees |
| Block translation manager | per-language translations, `notesTranslationCache` | Source blocks + `/api/requestTranslatedBlocks` (Gemini) |
| Slide translation agent | slide translations, conversations, library | Slide texts + Gemini |

Recorded *outputs* of a component have exactly two legitimate uses: as a **stand-in** when
that component is out of the loop (simulated mode), or as a **golden reference** when it is
in the loop. Never both at once — replaying a component's output while the real component
also runs produces double-writes.

Yjs updates carry the author's `clientID`, so a recorder can partition the delta stream by
writer once each component announces its clientID (planned: via the status heartbeat map).

## Lifecycle notes that surprise people

- **Bridges are presence-driven**: the supervisor (`translation-session-manager.ts`) derives
  the desired bridge set from who is in the LiveKit room — nothing runs without a broadcaster
  (a listener waiting for the talk costs nothing; bridges start the moment the organizer
  joins), and with a broadcaster present the primary/transcript bridge runs
  unconditionally, plus each language named by a listener's `listen` attribute. So connecting
  clients *change* system behavior — preflight checks for a *translation* must include a
  synthetic listener, and "no French audio" is often just "nobody asked for French yet." The
  source transcript is the exception and needs no listener: a talk is transcribed from the
  moment the broadcaster goes live, so the first listener to arrive gets history rather than
  a mid-sentence start. Because the loop reconciles (every ~10 s, plus pokes), bridges also
  *come back* by themselves after a server restart or a failed bridge, as long as demand
  persists. With the cost path enabled, a silent mic suspends the socket rather than tearing
  it down, so "nothing is translating" can also mean "nobody is speaking" — preflight then
  needs non-silent audio, not just a connection.
- **The spoken language is per session, not a constant.** The broadcaster declares it when
  they go live (`speaks` on their LiveKit token, plus `liveAudioConfig.sourceLanguage` in the
  doc); everything downstream reads it rather than assuming English — the code the input
  transcript is filed under, the listen picker's "Original" entry, and which language the
  always-on bridge targets (English talk → the deployment default `fr`; anything else → `en`).
  A broadcaster who declares nothing gets `LIVE_AUDIO_SOURCE_LANGUAGE`, default `en`, which is
  what the macOS audio feeder and any pre-existing client land on. Whichever way it is
  resolved, the supervisor mirrors the answer into `liveAudioConfig.sourceLanguage` on every
  reconcile with a broadcaster present — presence routes the bridges, but the doc is the only
  thing viewers and later exports can read. See
  [src/liveAudioConfig.ts](../src/liveAudioConfig.ts).
- **The current doc id is a server-owned fact, not a formula** — one doc per service, but
  *which* one is decided in one place and read by everyone: `?doc=` override, else an
  operator pin set from `/status`, else the Proclaim service's accepted proposal, else the
  date in `SESSION_TIMEZONE`. Browsers fetch it before mounting anything (`src/getDocId.ts`,
  `src/SessionGate.tsx`); the service's snapshots carry what is on air as a proposal, and the
  server publishes them into whatever doc it decides (`slideSnapshotRoutes.ts`); the macOS audio feeder asks the same endpoint and re-asks every
  60s while publishing, so a pin moves the microphone too rather than splitting the service
  (`SessionClient.swift`). Nobody keeps a private copy of the date formula to fall back on.
  This is issue #111 — parties computing it independently and never comparing answers — and it
  is worth reading [CURRENT_SESSION.md](CURRENT_SESSION.md) before touching anything that
  resolves a doc id. The feeder was found to still be doing so a month after the fix, because
  it is Swift and no `*.ts`/`*.py` sweep reaches it.
- **Editor vs viewer** is enforced server-side via Y-Sweet token scope. The `#editor` request
  states an intent; whether it is honored depends on a shared per-device write key
  (`writeAuth.ts`, [WRITE_KEYS.md](WRITE_KEYS.md)) — as does taking the microphone, and the
  endpoints that spend money. Reading needs no key, and never will: viewers are the point.
  An unauthorized editor request is *downgraded* to a read-only token rather than refused, so
  a stale key shows the session read-only instead of a blank screen mid-service. The whole
  thing defaults to `observe` mode, which records what it would have refused and refuses
  nothing — check the mode before concluding that a key is being enforced.

## Testing seams

- Pure component / Yjs-container split on the frontend (see [TESTING.md](TESTING.md#component-testing-pattern)).
- Python tests fake the Proclaim DB and the server (see `tests/helpers.py`), and inject
  scaled-down timing.
- The Proclaim path is split at a serializable seam that is also the network boundary: a
  `SlideFeed` (source; `ProclaimFeed`) emits a complete `FeedSnapshot` each poll, the service
  POSTs it, and the server's consumers (`publishSnapshot`, `TranslateAhead` in `slideSync.ts`)
  act on it. `slideSnapshotRoutes.test.ts` posts the committed recording through the **real**
  route into a local Y.Doc — the "simulated proclaim" mode of the replay harness, in
  miniature. (The single-transaction publish is what fixed #67's status/presentation desync.)
- The replay harness (tracking issue supersedes #69) extends these seams into recorded,
  shareable fixtures with per-component real/simulated switches; the `FeedSnapshot`
  `to_json`/`from_json` round-trip is the slot where recorded Proclaim output plugs in. The
  Proclaim slice of this lives in `slide_replay.py`: `proclaim_service.py --record PATH`
  wraps the live feed to append each snapshot to a JSONL stream, `--replay PATH` re-emits a
  recording as a `SlideFeed` (honoring the recorded cadence) so the unchanged runtime replays
  it against Y-Sweet, and `replay_records_through_consumers` plays a recording through the
  real consumers offline — the network-free regression test, driven by a committed synthetic
  fixture (`tests/fixtures/synthetic_service.jsonl`).

## Core Collaboration Flow

The app uses **Yjs** for real-time collaborative state management:

1. **Y-Sweet authentication** ([server.ts](../server.ts)): Backend issues read-only or full access tokens based on editor status, gated on a write key (an unauthorized editor request is downgraded to read-only, not refused)
2. **Shared Y.Doc** per session: Each session has a shared Yjs document, identified by the doc
   id the server names (see *The Current Session* above); `?doc=` overrides it
3. **Key shared data structures** (the header comment in [sessionExport.ts](../sessionExport.ts) is
   the canonical description — it has to read all of them):
   - `sourceBlocks` (Y.Array of block Y.Maps): the notes being taken
   - `notesTranslationCache` (Y.Map): `${language}:${content}` → translated string, so unchanged
     text is never re-translated
   - `proclaimPresentations` (Y.Map): itemId → `{title, itemId, slides: string[]}`
   - `proclaimServiceOrder` (Y.Map): `order` → itemId[]
   - `proclaimStatus` (Y.Map): current Proclaim status (itemId, slideIndex)
   - `slideTranslations` (Y.Map): `slideTranslationKey(language, text)` → translation entry
   - `liveTranscriptSegments-{code}` (Y.Array): live-speech utterances per language, written by
     the server-side bridge (see [src/transcriptKeys.ts](../src/transcriptKeys.ts); older sessions
     have a `liveTranscript-{code}` Y.Text instead)
   - `liveAudioConfig` (Y.Map): `sourceLanguage` — which of those codes is the speaker's own
     words rather than a translation ([src/liveAudioConfig.ts](../src/liveAudioConfig.ts))
   - `liveAudioInputLevels` (Y.Array): once-a-minute sound-board level summaries from the
     primary bridge, charted on `/status` ([src/liveAudioLevels.ts](../src/liveAudioLevels.ts))
   - `slideConversations` (Y.Map), `status` (Y.Map): the slide Q&A panel, and per-service status
     reporting (e.g. the Proclaim service's `proclaimService` entry)

   Note the two language namespaces: notes/slides use display names (`French`), live-audio
   transcripts use BCP-47 codes (`fr`).

   **English is not privileged in the live-audio path.** The spoken language is a per-session
   value: the broadcaster declares it in the broadcast pane, which writes it to
   `liveAudioConfig` *and* onto their LiveKit token as the `speaks` attribute (the supervisor
   decides from room presence and can't wait on a doc sync; the doc copy is what viewers and
   exports read later). Everything that depends on the spoken language follows it — which code the
   input transcript is filed under, what "Original" means in the listen picker, which language
   the always-on bridge translates into (`primaryTargetLanguage`), and which transcript an
   export marks as the source.

## Key Files

### Backend
- [server.ts](../server.ts) - Express backend with Y-Sweet auth, translation API, and TTS endpoint
- [sessionRegistry.ts](../sessionRegistry.ts) / [sessionRoutes.ts](../sessionRoutes.ts) - the
  server-owned current session (#111): pin/proposal/date precedence, 4am expiry, writer sightings
- [nlp.ts](../nlp.ts) - Gemini API integration for translation
- Proclaim slides (ADR-001): the server side —
  - [slideSnapshotRoutes.ts](../slideSnapshotRoutes.ts) - `POST /api/proclaim/snapshot`: write key, doc resolution, source selection, heartbeat
  - [slideSync.ts](../slideSync.ts) - `publishSnapshot`, `SourceSelector`, `TranslateAhead` (all on a plain Y.Doc)
- Proclaim service (Python, on the Proclaim Mac), a slide feed + a pusher:
  - [proclaim_service.py](../proclaim_service.py) - thin entrypoint: env/config, telemetry, and wiring
  - [slide_feed.py](../slide_feed.py) - the seam: `FeedSnapshot` (serializable), `SlideFeed` Protocol
  - [proclaim_feed.py](../proclaim_feed.py) - `ProclaimClient` + `ProclaimFeed` (the source), emits a snapshot per poll
  - [snapshot_pusher.py](../snapshot_pusher.py) - `HttpSnapshotPusher`: POSTs snapshots on change + heartbeat, retries forever
  - [slide_replay.py](../slide_replay.py) - record/replay of the `FeedSnapshot` stream (issue #70, Proclaim slice): `RecordingSlideFeed` (`--record`), `ReplaySlideFeed` (`--replay`)
  - [proclaim_lib.py](../proclaim_lib.py) - DB access + rich-text/XML slide parsing (unchanged, shared)

### Frontend Core
- [App.tsx](../src/App.tsx) - Main React app with routing and layout system
- [translationUtils.ts](../src/translationUtils.ts) - Translation pipeline logic (chunking, caching, reconstruction)
- [yjsUtils.ts](../src/yjsUtils.ts) - Yjs utility functions and React hooks
- [getDocId.ts](../src/getDocId.ts) / [SessionGate.tsx](../src/SessionGate.tsx) / [sessionApi.ts](../src/sessionApi.ts) -
  resolving the current session before anything mounts, and the `/status` pin controls

### Components
- [BlockEditor.tsx](../src/BlockEditor.tsx) - Block-based collaborative editor with Yjs backing
- [blockTypes.ts](../src/blockTypes.ts) - Block data structures and utilities
- [SourceTextTranslationManager.tsx](../src/SourceTextTranslationManager.tsx) - Source text editor with translation controls
- [BilingualBlockViewer.tsx](../src/BilingualBlockViewer.tsx) - The reading view for translated notes: blocks
  with translation (and optionally the original), plus the TTS controls and playhead/auto-play logic
- [BilingualBlockViewerContainer.tsx](../src/BilingualBlockViewerContainer.tsx) - Yjs connector for BilingualBlockViewer
- [CurrentSlideViewer.tsx](../src/CurrentSlideViewer.tsx) - Proclaim slide viewer with pure component and Yjs container
- [SlideTranslationViewer.tsx](../src/SlideTranslationViewer.tsx) - Current slide's translation for a language
- [SlideReview.tsx](../src/SlideReview.tsx) / [SlideReviewContainer.tsx](../src/SlideReviewContainer.tsx) - Pre-service
  review and editing of slide translations
- [StatusView.tsx](../src/StatusView.tsx) / [TranscriptHealth.tsx](../src/TranscriptHealth.tsx) - The `/status` dashboard
- [useFitText.ts](../src/useFitText.ts) / [SlideText.tsx](../src/SlideText.tsx) - Binary-search text fitting for slide display

### Live Audio (LiveKit + Gemini Live)
Lazily imported in [App.tsx](../src/App.tsx) so the LiveKit SDK stays out of the main bundle.
[docs/live-audio-journal.md](live-audio-journal.md) is the dated record of what services
have taught us here; read it before changing the bridge, and add to it rather than writing
incident history into comments.
- [ListenViewer.tsx](../src/ListenViewer.tsx) - Listener pane: opt-in audio, translator-bot lifecycle, status light
- [BroadcastControl.tsx](../src/BroadcastControl.tsx) - Speaker pane: mic publishing, level meter, listener dashboard
- [LiveTranscript.tsx](../src/LiveTranscript.tsx) - Transcript for one language code, read from Yjs (no LiveKit dependency)
- [transcriptKeys.ts](../src/transcriptKeys.ts) / [useTranscriptSegments.ts](../src/useTranscriptSegments.ts) - Doc keys and the read hook
- [liveAudioConfig.ts](../src/liveAudioConfig.ts) / [useSourceLanguage.ts](../src/useSourceLanguage.ts) - The session's spoken language: doc contract and the read hook
