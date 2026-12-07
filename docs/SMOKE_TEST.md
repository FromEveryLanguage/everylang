# Pre-service smoke test

A ~10-minute check, run before every service and after every deploy, that the Sunday path
works **today**: the right build, the right doc, and each thing a congregant touches. It
provokes no failures and tests no edge cases. Those are in
[REGRESSION_DRILLS.md](REGRESSION_DRILLS.md), run when a change touches them, and that is
also where PRs declare what they touch.

Keep it short. A line belongs here only if a wrong answer would ruin *this* service and
you can't learn it any other way before it starts. A failure mode that needs provoking
(restart this, kill that) is a drill. A check that can be read from the logs afterwards
goes under [After the service](#after-the-service).

## Before the service

- [ ] Deployed build is the intended SHA (`docker compose logs` banner / deploy script output),
      and the boot log shows the intended `SESSION_TIMEZONE`.
- [ ] Open the editor URL (`/...#editor`) on one device and the landing page `/` on a second
      (ideally a phone on cellular, not the LAN). Also open the app from an *already-installed*
      iOS home-screen icon: it loads, not a blank page (#161).
- [ ] `/status` "Current session" names today's doc, and "Who is writing where" is all green:
      the Proclaim service and the editor browsers on the same doc. An amber row is a
      component writing somewhere else; fix that first. If write keys are on, the server log
      shows `key=<label> → ok` from each of those devices, not `key=none`.
- [ ] **Notes:** type in the block editor: the text shows on the second device within ~1 s.
      Translate it: the translation appears there too.
- [ ] **Slides:** with a show on air, advance a slide in Proclaim: the current-slide view
      updates on both devices within ~2 s. `/status` "Slide translation" lists nothing under
      its summary, and the Proclaim service row shows no "update pending" flag (restarting
      the service is what applies an update).
- [ ] **Live audio:** start broadcasting (the mic level meter moves). On the phone, tap a
      language card: transcript appears, and translated audio plays after tapping play.
      `/status` "Sound board input" shows a reading, green while you talk.
- [ ] **TTS:** tap a translated notes line: audio plays.

## After the service

From the server logs, so it reflects the real service rather than a staged one:

```sh
scripts/live-audio-log-report.sh --since <service start, UTC>
```

- [ ] No Gemini refusals.
- [ ] "Translated-audio gaps over 2s": none right after a goAway/error swap.
- [ ] If silence gating is on: suspensions happened only in minutes the level strip shows
      as muted, never mid-talk.
- [ ] The translator bots stopped within ~2 minutes of the broadcaster leaving
      (`[SessionManager] Supervisor stopping …`): no orphaned Gemini sessions.

If something went wrong that neither list would have caught, add a drill for it.
