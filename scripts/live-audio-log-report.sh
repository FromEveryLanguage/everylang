#!/usr/bin/env bash
# Summarize a service's live-audio health from the app logs: Gemini session swaps
# (did they land on pauses? did the drain recover audio? did the gaps go away?),
# Gemini refusals (billing), input levels, and LiveKit trouble.
#
# Usage:
#   scripts/live-audio-log-report.sh                 # docker compose logs, last 24h
#   scripts/live-audio-log-report.sh --since 2026-11-08T13:00:00
#   scripts/live-audio-log-report.sh saved-log.txt   # a log saved earlier
#
# Read the swap section against the baseline from the Oct-Nov 2026 logs, before the
# pause/drain change: 47 of 48 goAway swaps were followed by a 2.2-4.5s gap.
set -uo pipefail  # no -e: an empty grep is an answer here, not a failure

since="24h"
file=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --since) since="$2"; shift 2 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) file="$1"; shift ;;
  esac
done

log=$(mktemp)
trap 'rm -f "$log"' EXIT
if [[ -n "$file" ]]; then
  cp "$file" "$log"
else
  cd "$(dirname "$0")/.."
  docker compose logs --no-color --timestamps --since "$since" app 2>/dev/null > "$log"
fi
# Drop the compose prefix ("app-1  | ") so lines start with the timestamp.
sed -i -E 's/^[a-z0-9_-]+-[0-9]+ +\| //' "$log"

section() { printf '\n== %s ==\n' "$1"; }
count() { grep -cE "$1" "$log" || true; }
show() { grep -E "$1" "$log" | cut -c1-"${2:-220}" || true; }

section "Log span"
head -n1 "$log" | cut -c1-30
tail -n1 "$log" | cut -c1-30
echo "$(wc -l < "$log") lines"

section "Server boots and session timezone (should not say UTC)"
show 'Current session:'

section "Gemini refusals (billing / repeated errors) — expect none"
show 'Live-audio problem'
echo "bridge start failures: $(count 'Failed to start')"
grep -oE 'reason=[^"]{0,100}' "$log" | sort | uniq -c | sort -rn | head -5 || true

section "Session swaps"
# A simulated goAway logs "Gemini goAway received" as well, so real = received - simulated.
simulated=$(count 'Simulating Gemini goAway')
echo "goAways (real):      $(( $(count 'Gemini goAway received') - simulated ))"
echo "goAways (simulated): $simulated"
echo "swaps by moment (pause is the goal; mostly deadline = pause bar too strict for this feed):"
grep -oE 'Gemini swapped in \(trigger=[a-z]+, at=[a-z_]+' "$log" | sed -E 's/.*trigger=/  trigger=/' | sort | uniq -c || true
echo "wait for a pause, ms (min / median / max; resume swaps don't wait, so they're left out):"
grep -E 'Gemini swapped in' "$log" | grep -v 'trigger=resume' | grep -oE 'waited=[0-9]+ms' | grep -oE '[0-9]+' | sort -n |
  awk '{a[NR]=$1} END {if (NR) printf "  %d / %d / %d  (n=%d)\n", a[1], a[int((NR+1)/2)], a[NR], NR; else print "  (none)"}'
echo "drains by how they ended (replacement_audio is the normal one):"
grep -oE 'Drain ended \([a-z_]+\)' "$log" | sort | uniq -c || true
echo "drain length ms / audio chunks recovered from the old session (0 chunks = the drain bought nothing):"
grep -oE 'after [0-9]+ms, [0-9]+ audio chunks' "$log" | awk '{print "  " $2 " " $3 " chunks"}' | sort -t' ' -k1 -n | tr '\n' ' '
echo

section "Translated-audio gaps over 2s (the listener-facing number)"
echo "total: $(count 'Audio resumed after')"
# A gap ending within 10s after the same bridge swapped is the swap's cost, except when
# the swap was a resume from a silence suspension: that gap is the quiet stretch itself.
# Matched per bridge, since every language swaps at about the same moment.
awk '
  function secs(ts) { split(substr(ts, 12, 12), t, ":"); return t[1]*3600 + t[2]*60 + t[3] }
  function bridge() { return match($0, /\[TranslationBridge:[^]]+\]/) ? substr($0, RSTART, RLENGTH) : "" }
  /swapped in/ {  # new and pre-2026-11 wording; the older one names no trigger
    b = bridge(); last_swap[b] = secs($1); resumed[b] = ($0 ~ /trigger=resume/)
  }
  /Audio resumed after/ {
    b = bridge()
    match($0, /after [0-9]+ms/); ms = substr($0, RSTART + 6, RLENGTH - 8)
    if ((b in last_swap) && secs($1) - last_swap[b] < 10) {
      if (resumed[b]) n_resume++
      else { n_swap++; swap_list = swap_list " " ms }
    }
    else { n_other++ }
  }
  END {
    printf "  right after a goAway/error swap: %d  (ms:%s)\n", n_swap, swap_list
    printf "  elsewhere (pauses in speech, outages): %d\n", n_other
    printf "  ending a silence suspension (the quiet stretch, not a loss): %d\n", n_resume
  }' "$log"

section "Silence gating (LIVE_AUDIO_SILENCE_THRESHOLD_DBFS; nothing here = off or never quiet)"
# Suspended time per bridge: from "Suspending" to the next resume, or to the bridge stopping.
awk '
  function secs(ts) { split(substr(ts, 12, 12), t, ":"); return t[1]*3600 + t[2]*60 + t[3] }
  function bridge() { return match($0, /\[TranslationBridge:[^]]+\]/) ? substr($0, RSTART + 19, RLENGTH - 20) : "" }
  function close_at(b, s) { if (b in since) { off[b] += s - since[b]; delete since[b] } }
  /Joined room as translator-/ { b = bridge(); if (!(b in up)) up[b] = secs($1) }
  /Suspending Gemini after/ { b = bridge(); n[b]++; since[b] = secs($1) }
  /resuming Gemini after/ { b = bridge(); r[b]++; close_at(b, secs($1)) }
  /Stopping bridge/ { b = bridge(); close_at(b, secs($1)); if (b in up) { life[b] += secs($1) - up[b]; delete up[b] } }
  END {
    for (b in n) {
      line = sprintf("  %s: %d suspensions, %d resumes, %.0f min suspended", b, n[b], r[b], off[b] / 60)
      if (life[b]) line = line sprintf(" of %.0f min up (%.0f%%)", life[b] / 60, 100 * off[b] / life[b])
      if (b in since) line = line " (still suspended at the end of the log)"
      print line
    }
  }' "$log" | sort

section "Input catch-up after reconnects"
echo "flushed buffered input: $(count 'Flushing [0-9]+ buffered')   dropped input (genuine loss): $(count 'Dropped [0-9]+ input audio')"

section "Input levels, primary bridge (for LIVE_AUDIO_SILENCE_THRESHOLD_DBFS / LIVE_AUDIO_PAUSE_DBFS)"
grep -E 'Input level, last minute' "$log" | sed -E 's/^([0-9T:-]{16})[^ ]* .*last minute: /\1  /' | head -200 || true
# Calibration (docs/LIVE_AUDIO_CALIBRATION.md). Minutes are split the way the bars care
# about: muted (digital zero throughout), talking (loud frames at /status's speech bar,
# -45), and an open channel with nobody talking. Averaging them together hides all three.
# The percentiles leave muted frames out, so a minute the channel opened or closed in
# reads as the speech in it. Lines logged before that (no "muted N%", e.g. the 2026-11
# baseline in docs/LIVE_AUDIO_CALIBRATION.md) still count, but their percentiles mix muted
# frames in at -100.
grep -oE 'p10=-?[0-9]+ p50=-?[0-9]+ p90=-?[0-9]+ dBFS; below pause bar [0-9]+%, [0-9]+ pauses(; muted [0-9]+%)?' "$log" |
  awk '
    function pct(a, n, q,   i, j, t) {  # insertion sort; a few hundred values at most
      for (i = 2; i <= n; i++) { t = a[i]; for (j = i - 1; j >= 1 && a[j] > t; j--) a[j+1] = a[j]; a[j+1] = t }
      return n ? a[int(q * (n - 1)) + 1] : "n/a"
    }
    function med(a, n) { return pct(a, n, 0.5) }
    { match($0, /p10=-?[0-9]+/); p10 = substr($0, RSTART + 4, RLENGTH - 4) + 0
      match($0, /p50=-?[0-9]+/); p50 = substr($0, RSTART + 4, RLENGTH - 4) + 0
      match($0, /p90=-?[0-9]+/); p90 = substr($0, RSTART + 4, RLENGTH - 4) + 0
      match($0, /[0-9]+ pauses/); pauses = substr($0, RSTART, RLENGTH) + 0
      if (!match($0, /muted [0-9]+%/)) old++
      if (p90 <= -100) { muted++; next }
      if (p10 > -100 && (lowlive == "" || p10 < lowlive)) lowlive = p10
      if (p90 >= -45) {
        t++; tp10[t] = p10; tp50[t] = p50; tpa[t] = pauses
        if (pauses == 0) nopause++
      } else { o++; if (oq == "" || p90 > oq) oq = p90 }
    }
    END {
      printf "  minutes: %d talking, %d open but quiet, %d muted\n", t, o, muted
      if (old) printf "  (%d in the older format, whose percentiles count muted frames at -100)\n", old
      if (t) {
        printf "  talking:  median frame %s dBFS (quiet talking minutes, 10th pct: %s); gaps between words (p10) %s\n", med(tp50, t), pct(tp50, t, 0.1), med(tp10, t)
        printf "            pauses per minute at the current bar: median %s; minutes with none: %d\n", med(tpa, t), nopause
      }
      if (o) printf "  open, quiet: loudest p90 %s dBFS\n", oq
      if (lowlive != "") printf "  quietest live level (lowest p10 that is not digital zero): %s dBFS\n", lowlive
      print "  voice bar (LIVE_AUDIO_SILENCE_THRESHOLD_DBFS) must sit below the quietest live level;"
      print "  pause bar (LIVE_AUDIO_PAUSE_DBFS) between the gaps between words and the quiet talking minutes."
    }'

section "LiveKit / input trouble"
echo "no organizer audio (stall watchdog): $(count 'No organizer audio for')"
echo "livekit reconnecting: $(count 'LiveKit reconnecting')   disconnected: $(count 'Disconnected from room')"
show 'escalat|Organizer audio stream ended|Audio stream error' | head -20

section "Write-key refusals"
grep -E '\[write-auth\].*refused' "$log" | sed -E 's/^[^ ]+ //; s/ip=[^ ]+ //' | sort | uniq -c | sort -rn | head -10 || true
