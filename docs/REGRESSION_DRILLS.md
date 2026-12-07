# Regression drills

Manual checks for what CI can't reach: a failure that has to be provoked (restart the
server, force a LiveKit reconnect, quit Proclaim), or a feature whose acceptance needs real
devices and a real room. Most are named for the incident or issue that earned them. The
weekly, every-service check is [SMOKE_TEST.md](SMOKE_TEST.md); nothing here runs every week.

**How PRs use this.** A PR's description names the drills it touches ("Drills: Waiting-room
race, Server-restart recovery"), or says "none" and merges on green CI alone. To batch:
merge everything CI-green, then run the union of the named drills **once over the batch**
instead of once per PR.

**Keeping it current.** When an incident happens that nothing here would have caught, add a
drill named for it, and link the write-up (for live audio,
[live-audio-journal.md](live-audio-journal.md)). When a drill gets an automated test that
genuinely provokes the same failure, delete the drill and say so in that PR.

## Landing page

### Language cards (#133)

- [ ] `/` on a phone shows one card per `SITE_LANGUAGES` entry, each named in its own
      language, and the deployment's `SITE_NAME`. No layout diagrams, no staff links outside
      the "Team" footer.
- [ ] Tap each card: every pane on the destination has content to show (or is legitimately
      waiting for the speaker). None is a permanently empty notes panel. The Kreyòl card
      says, in Kreyòl, that its audio is French, and lands on Kreyòl slides + French audio.
- [ ] "Another language" → search "port" → Português lands on `listen-pt` alone.
- [ ] With notes typed in the editor, a "Sermon notes" row appears on the landing page
      (live, no reload); in a session with no notes it is absent.
- [ ] A server started with a bogus `SITE_LANGUAGES` code refuses to boot, naming the code.

## Notes editor and translation

### Block operations

- [ ] Enter/Backspace/Tab block operations behave; no duplicate or orphaned blocks.
- [ ] A viewer device has no edit affordances (read-only token).

### Incremental retranslation

- [ ] Edit one line, retranslate: only the changed line churns (cache hit on the rest).

### TTS auto-speak

- [ ] Tap a playing line again: it cancels.
- [ ] Auto-speak advances line to line.

## Proclaim slides

### Proclaim unreachable

- [ ] Quit Proclaim with the service running: within ~10 s its log warns `Connection refused
      at …`, and its row under "Who is writing where" on `/status` shows that line in red.
      Relaunch Proclaim: the log says `Proclaim is reachable again` and the red line goes.
      (A red line with Proclaim visibly open is the "running but not listening" case —
      check Proclaim's remote/local API setting, or restart Proclaim.)

### Service log and auth

- [ ] The Proclaim service log says `Slides are going to doc-…` and `This machine is the
      slide source being followed` once a show goes on air — see
      [CURRENT_SESSION.md](CURRENT_SESSION.md). A `Could not send snapshot (HTTP 401 …)` line
      means the write key; anything else repeating means the server is unreachable.
- [ ] Server log shows `[write-auth] … /api/proclaim/snapshot key=<the Mac's label> → ok`.

### Translate-ahead pays once (ADR-001)

- [ ] Slide translations show for the on-air item (server log: `[slides] translated ahead: …`);
      the review screen loads its conversation.
- [ ] A `/status` "Slide translation" item listed beneath the summary says what is wrong: its
      last run failed (see the server log / PostHog), it is partly or not translated, or it
      was translated more than once (paid twice for the same slides).
- [ ] Restart the service mid-show: slides keep showing, and the server log shows **no**
      new `translated ahead` lines for items already translated.

## Current session (#111)

### Pin round-trip

- [ ] `/status` "Current session" says where the doc came from (pinned / proposed / today's
      date). It is collapsed to that one line unless something needs attention (a pin, a
      failed pin change, a writer elsewhere or reporting a problem); click it to see the
      writers and the pin control.
- [ ] Pin a scratch doc from `/status`, reload a viewer: it lands on the pinned doc. Clear
      the pin, reload: it goes back. The Proclaim service's slides follow on its next
      snapshot (within ~10 s) without going off air — watch its log say so. Rehearse this
      before relying on it in a service.
- [ ] `?doc=doc-scratch` still overrides everything, pin included.

### Feeder follows the pin

- [ ] With the macOS audio feeder publishing, pin another doc: within ~a minute its log shows
      `session moved: … -> …` and audio reappears in the pinned room. (Its own doc-id field,
      when set, outranks the pin — the `?doc=` equivalent.)

## Live audio

Background for all of these: [live-audio-journal.md](live-audio-journal.md) and
[live-audio-state-architecture.md](live-audio-state-architecture.md).

### Waiting-room race (#69, 2026-07-19)

- [ ] Start the Listen client *first*, then start broadcasting. Before the broadcast the
      supervisor runs no bridges (the listener just waits); within ~10 s of the organizer
      joining, the translator appears and the transcript flows. The listener's amber
      "Restarting translation…" state may flash briefly — it must go green without a reload.

### Transcript without listeners

- [ ] With **no listener yet**, the source transcript still flows — the primary translator
      runs whenever the broadcaster is present, whatever the cost path is set to.

### Pause indicator

- [ ] Stop speaking for ~15 s, then resume. A dashed "Pause · Ns" rule appears between the
      two utterances, with a plausible duration. Normal gaps between sentences must *not*
      produce one. (A bridge outage also shows up here — that's intended, but it means a
      divider isn't proof the speaker was silent.)

### Broadcaster restart

- [ ] Stop and restart the broadcaster mid-session; the transcript resumes without a reload.

### Server-restart recovery

- [ ] With a listener connected and the speaker talking, restart the Node server. Within
      ~15 s the supervisor rebuilds the bridges from room presence and the transcript
      resumes — no reload, no re-tap on any client. The resumed speech must start a *new*
      utterance with a pause divider covering the outage, not get glued onto the sentence
      that was in flight when the server went down.

### LiveKit full reconnect (2026-07-12)

- [ ] With a bridge running and the speaker talking, force the reconnect that once deafened
      every translator for six minutes:

      curl -X POST localhost:8000/api/livekit/translate/simulate \
        -H 'content-type: application/json' \
        -H "x-write-key: $WRITE_KEY" \
        -d '{"sessionId":"doc-YYYY-MM-DD","scenario":"fullReconnect"}'

      Translated audio and transcript must resume within a few seconds. In the server log:
      `LiveKit reconnected`, then `organizer_audio_reconciled` with `trigger: "reconnected"`.
      A silent bridge that still reports `active` is the exact failure this is checking for —
      it looks healthy from every other signal.

      Do this rather than waiting: a full reconnect is the SDK's escalation when a resume
      fails, so it can't be provoked by running longer. `scenario` also accepts
      `signalReconnect`, `nodeFailure`, `migration`, `serverLeave`.

### Gemini session swap

- [ ] Fire `"scenario":"geminiGoAway"` at the same endpoint while talking: the log shows
      `Gemini swapped in (trigger=goaway, at=pause …)` and a `Drain ended`, and the
      translated audio has no gap. After a real service, `scripts/live-audio-log-report.sh`
      answers the same question with better evidence.

### Non-English speaker

Only matters when a service isn't in English.

- [ ] In the broadcast pane, set **Spoken language** before going live. The transcript pane
      beside it fills with *what the speaker actually said*, in that language — the fastest
      way to catch a wrong declaration, since a mislabelled transcript still scrolls happily.
- [ ] In a listen pane, the picker's first entry reads **Original / <that language>**, and
      **English appears in the language list as an ordinary target**. Choosing English gets a
      `translator-en` bot and English audio; choosing the spoken language gets the speaker's
      own voice and no bot (the broadcast dashboard shows no `translator-<spoken>` bridge).

### Sound-board levels

- [ ] Mute the channel on the board for a full minute: `/status` "Sound board input" reads
      that minute as muted. While talking, the bands should sit well above the dashed pause
      bar with their bottoms (the gaps between words) reaching under it; if they don't,
      recalibrate ([LIVE_AUDIO_CALIBRATION.md](LIVE_AUDIO_CALIBRATION.md)).

### Silence gating

Only when `LIVE_AUDIO_SILENCE_THRESHOLD_DBFS` names a level (the startup log line reports
which). The first two are answered after any real service by the log report's "Silence
gating" section read against its level strip; stage them only when changing the threshold
or the gating code.

- [ ] Mute the channel on the board for >30 s (server logs "Suspending Gemini after…");
      unmute and speak — the first words resume translation ("resuming Gemini after…")
      without the listener resubscribing.
- [ ] An **open but quiet** channel does *not* suspend: stay quiet >30 s with the channel up
      and confirm no "Suspending Gemini" line. (At the template's level only a muted channel
      suspends; if this one fails, the bar is inside room tone.)
- [ ] With the threshold **unset**, nothing suspends: mute for >30 s and confirm no
      "Suspending Gemini" line appears.

### Teardown

- [ ] Close all listener tabs: their translation bots stop within ~2 minutes (60 s demand
      grace + a reconcile tick; `[SessionManager] Supervisor stopping …`). The primary
      bot, which writes the transcript, stays up until the broadcaster also leaves.

## Write keys

Skip entirely when `WRITE_KEYS` is unset (the server logs `write authorization is off`).

### Provisioning a device

- [ ] Server startup logs show the expected mode and key labels:
      `[write-auth] mode=observe keys=[proclaim, booth, …]`.
- [ ] Provision the editor device once with `#editor&key=THEKEY`: the key disappears from
      the address bar, and `#editor` survives.
- [ ] Reload that device with a plain `#editor` URL (no key): still an editor.
- [ ] `/status` reports "Key installed" and the last four characters of the right key.
- [ ] On a device with no key (or a wrong one), an `#editor` URL prompts for a key, and
      pasting a valid one grants edit access without a reload. Cancelling continues
      read-only — and does *not* prompt again on the next reconnect.
- [ ] Server logs show `key=<label> → ok` for `/api/ys-auth` from the feeder too. Anything
      logged as `key=none` is a device that `enforce` would lock out.
- [ ] A viewer URL (no `#editor`, no key) still connects, and TTS still plays — viewers must
      never need a key.

### Enforce mode

Skip while in `observe`.

- [ ] An editor URL on an unprovisioned device shows the read-only banner and no edit
      controls, rather than a blank or broken page.
- [ ] Broadcast from an unprovisioned device fails with a visible error, not silence.
