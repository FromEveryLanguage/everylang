# Spike: one cross-platform feeder app (issue #209)

Throwaway code. It answers "would this work?", not "how should it be written?". Measured on one
Apple Silicon Mac with a live Proclaim, and on a GitHub Windows runner
(`.github/workflows/feeder-spike.yml`), which has no sound card, Proclaim or desktop user.

## Verdict

Rust holds up. No blocker found in the parts that looked riskiest. Recommended shape: a Tauri 2
tray app that runs each feed as a child process of the same binary, sends Proclaim's data raw,
and leaves parsing to the server.

## What was tested

| Question | Result |
|---|---|
| Does LiveKit's Rust SDK report why it was disconnected? | Yes. Eviction and removal are distinct, so `DisconnectPolicy` ports directly. |
| Does it come back? | Yes, with our own outer loop. Room deleted, server restarted, killed (5s, 90s), frozen (10s, 60s), token expired: the listener heard the tone again every time. |
| One channel of a multichannel device? | Yes, with cpal. Tone on ch 2 is heard when publishing ch 2, and is not heard from ch 1. Tested on a 2-channel loopback device, not a real board. |
| Unplug and replug? | Reported within a second; reopened by the same ID. Simulated with an aggregate device. |
| Does that hold on Windows? | Yes: it builds, makes an installer, connects, and passes every scenario that doesn't need Unix signals. |
| Can the server parse raw Proclaim rows? | A TypeScript port matched `proclaim_lib.py` on all 27,533 items in two real databases, then was corrected where both were wrong (below). |
| Does it keep up with a live Proclaim? | Yes. Slide moves, edits, reordering and going off and on air were seen within about a second and a half of the Python feed, usually much less, and without its wait for the database. |
| Is raw data too big to send? | No. A whole show is 22 kB gzipped at the median, 129 kB at most. |
| Does a native crash in audio stop slides? | No. Audio aborted and restarted; slides did not miss a poll. No orphans when the parent is killed. |
| Does the packaged Mac app still connect? | Yes, and also with the hardened runtime that notarization requires. Not tested: the microphone permission prompt, a real Developer ID signature. |

Listening was always done by a separate participant measuring the audio, never by asking the
publisher whether it was connected.

## Bugs this found in today's service

Seen with Proclaim on air, 2026-12-10. The first three are still in the production Python code.

- **An item added while on air gets no slides.** Proclaim makes it active but leaves it out of
  `/presentations/onair` until the show goes off air and on again (which is the workaround).
  `ProclaimFeed` only reads items in that order. Its database row was there all along, so the
  spike always reads the active item too. Such items still can't be translated ahead by order.
- **Songs that mix `--` and blank lines are split wrongly.** In a song, Proclaim breaks on both;
  `split_into_slides` ignores blank lines once it sees a `--`. O Holy Night came out as 3 slides
  instead of 14. A trailing `--` also makes an empty slide. With this and the next point fixed, all
  eight songs in the show have Proclaim's own slide count, and the rendered slides that were
  checked matched. Rare: O Holy Night is the only song from this year's services it changes.
- **Spanish section labels are not recognized** (Verso, Coro, Puente, Final and others), and
  `split_into_song_sections` takes any line that *starts* with a label, where Proclaim needs the
  whole line to be one. Proclaim's own pattern is in `HEADER` in `server/proclaimParse.ts`. Found
  by a test edit that renamed a section to `Final`; no song in either database is affected today.
- **Both parsers agreed on all of that.** Comparing with the old parser can't find a mistake they
  share. Proclaim's own slide counts can (`server/live-counts.ts`), so the server should compare
  them during a service and report a mismatch.

## Things that would have bitten us

- **Dropping a `Room` does not leave it.** The connection lives on, reconnects by itself, and
  keeps holding `organizer-host`. Cancelling a task is therefore not a stop. `Leave` in
  `src/publisher.rs` closes on every exit.
- **The SDK gives up** after ten attempts or a minute, and reports `UnknownReason`. Without an
  outer loop, an outage longer than that is permanent silence.
- **A black-holed connection looks healthy for about 15 seconds.** The status says publishing
  until the SDK notices. `/status` should trust what the server receives, not what the app says.
- **Windows needs the static C runtime** (`.cargo/config.toml`), because LiveKit's prebuilt
  WebRTC is compiled that way. Every other native dependency has to agree.
- **Real data does not cover the parser.** Planting bugs showed that no song in either database
  uses a "Final" title slide. Golden files need the existing unit tests alongside them.
- **Python and JavaScript disagree about line breaks.** A plain `split("\n")` changed 62 items.

## Decisions, with what each alternative costs

**Parsing: server.** The client can re-read every row of the show on every sync (2 to 5 ms for
the largest), so the revision cache and the wait for the database to catch up both disappear
instead of being ported. The client should upload whole rows, not chosen fields; otherwise a
parser fix that needs another field needs a client release.

**Shell: Tauri 2 over bare `tao` + `tray-icon` + `wry`.** Both were built and both work. Bare is
smaller (38 MB against 47 MB, 341 crates against 474) and about as much code. Tauri wins on what
comes next: installers, start at login, single instance, and a signed updater already exist as
maintained plugins. Use 2.x; 3 is alpha.

**Feeds: child processes, not tasks.** Costs about 16 MB of memory each, for feeds that did
little. No plugin interface: slides and audio share only start, status and restart.

**Audio capture: cpal, not the SDK's `PlatformAudio`,** which cannot choose a channel. On macOS
cpal's device ID is the CoreAudio UID the Swift app already stores.

**Config: two files, no keychain** (`src/config.rs`). `pairing.json` holds the server URL and key,
readable only by the owner; `settings.json` holds the device and channel and can be pasted into
a bug report. Keychain items are tied to code identity, so an unsigned update could stop on a
permission dialog with nobody there. That is reasoning, not a test. A damaged file is an error,
never defaults; today's Swift `ConfigStore` silently falls back to defaults.

## Still open, most important first

1. **The real sound board on Windows.** Some drivers show a multichannel board as separate stereo
   devices, or expose all channels only through ASIO. Needs `feeder-spike devices` run there.
2. **A real Windows PC**: the firewall prompt, the tray, Proclaim's database path. On the Mac both
   trays started and ran, but nobody has looked at or clicked their menus or settings window.
3. **A "Final" title slide** (the setting, not the section). No real song uses it.
4. **Hours, not minutes.** The longest publishing run was about two minutes. Needs a soak of a few hours.
5. Microphone permission in the packaged app, and signing.

Not attempted: pairing, schedule, session lookup and re-check, updates, telemetry.

## Running it

From `spikes/feeder-app`, with `livekit-server` on the PATH:

```bash
cargo build --release --workspace
target/release/feeder-spike abuse              # every LiveKit failure scenario, about 7 minutes
target/release/feeder-spike devices
target/release/feeder-spike e2e LOOPBACK_ID    # BlackHole or similar
target/release/feeder-spike isolation
target/release/shell-tauri --settings          # or shell-bare
```

From the repo root (the golden file is church data, so keep it out of the repo). The comparisons with Python now
differ on the songs described above, on purpose:

```bash
uv run python spikes/feeder-app/server/golden.py /tmp/golden.jsonl
node spikes/feeder-app/server/compare.ts /tmp/golden.jsonl
# These need Proclaim on air:
spikes/feeder-app/server/live-compare.sh       # one moment, against the Python feed
node spikes/feeder-app/server/live-watch.ts    # both feeds side by side while you edit
spikes/feeder-app/target/release/feeder-spike proclaim | node spikes/feeder-app/server/live-counts.ts
```
