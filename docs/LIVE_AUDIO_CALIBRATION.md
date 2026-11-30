# Calibrating live audio for a sound board

Live speech translation makes three decisions from the *level* of the input audio, and the
right levels depend on the sound board, the channel and the room. A new deployment (or a new
board, a new channel, a changed gain) needs them checked against real levels once. It takes
one service.

| Setting | What it decides | If it's too high | If it's too low |
|---|---|---|---|
| `LIVE_AUDIO_SILENCE_THRESHOLD_DBFS` (voice bar) | When to stop paying Gemini: a sustained stretch with every frame below it (`SILENCE_SUSPEND_MS`) suspends the session | Suspends mid-sentence, or on a quiet room | Never suspends; costs money, loses nothing |
| `LIVE_AUDIO_PAUSE_DBFS` (pause bar) | Where a Gemini session swap (every ~10 min) is placed: at the first run of `PAUSE_FRAMES` below it | "Pauses" inside words; the swap costs that word | No pauses found; swaps wait for their deadline and land wherever |
| `SILENCE_FLOOR_DBFS` (code constant) | What may be dropped from audio buffered across a reconnect | Quiet words dropped | More catch-up delay after a reconnect |

The defaults and the measurements behind them are in the comment above
`SILENCE_THRESHOLD_DBFS` in [live-audio/translation-bridge.ts](../live-audio/translation-bridge.ts).
They come from one sound board. **Every one of the first guesses sat inside the speech band**
(a voice bar that would have suspended mid-sentence, a pause bar at the median of speech).
That's why this page exists: don't set these from intuition about what "quiet" is.

## The first service

1. Deploy with `template-.env`'s voice bar. It only suspends on digital silence (a channel
   muted on the board), which is safe on any source we know of: a source whose "muted" isn't
   exact zero just never suspends. Leave `LIVE_AUDIO_PAUSE_DBFS` unset.
2. Run the service as usual. Keep `/status` open; its **Sound board input** section charts
   each minute (see *Reading the chart* below).
3. Afterwards, run `scripts/live-audio-log-report.sh` (add `--since <ISO time>` to scope it to
   the service). Its *Input levels* section splits the minutes into talking, open but quiet,
   and muted, and prints the numbers each setting has to fit between.

## Setting the bars from the report

- **Voice bar:** must be below the *quietest live level*. If the report shows muted minutes
  and a quietest live level comfortably above the template's value, keep it. If there are no
  muted minutes at all, this board never sends digital silence; gating will do nothing, which
  is harmless.
- **Pause bar:** must sit between *gaps between words* (below it) and *quiet talking minutes*
  (above it), with room on both sides. Then check *minutes with no pause at the bar*: a few
  are fine, since a swap can wait a while for one (`MAX_STANDBY_MS`); many mean the bar is too low for this
  room. If those two numbers are within a few dB of each other, the channel is too noisy to
  find pauses in: leave the default and expect swaps to land on their deadline.
- **Gain:** if talking minutes have a median far below the numbers in the bridge comment,
  the send to this channel is low. Low levels squeeze speech, gaps and room tone together
  and make every bar harder to place. Raising the send fixes it at the source.

Set the values in the deployment's `.env`. They take effect on the next deploy; the startup
log line `Live-audio silence gating (cost path): …` reports both.

## Reading the chart

On `/status`, one column per minute:

- **Blue band:** the quiet end to the loud end of that minute's audio, with a tick at the
  median. While someone talks, the bands should sit clearly above the dashed **pause bar**,
  with their bottoms (the gaps between words) reaching below it.
- **Grey stub at the bottom:** the channel was muted. The amber **voice bar**, when gating is
  on, should be below every band and above only those stubs.
- **Strip underneath:** green where the transcript moved; **red where there was speech but no
  transcript**. Red with healthy bands means Gemini heard the audio and produced nothing (on
  2026-11-29 a session did this for six minutes until its next swap). Red is not a level
  problem; nothing here fixes it automatically.

## When to redo this

A new board or channel, a changed gain structure, or a new kind of source (the macOS audio
feeder, a browser microphone with noise suppression). The chart on `/status` is the quickest
check: if the bands stop straddling the pause bar, recalibrate.
