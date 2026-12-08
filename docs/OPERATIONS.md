# Operations: looking into a service after the fact

How to get at production's logs and session docs when something went wrong on a Sunday.
Deploying itself is covered in [README.md](../README.md#deployment). What to watch *during*
a service is covered in [OBSERVABILITY.md](OBSERVABILITY.md) and [SMOKE_TEST.md](SMOKE_TEST.md).

Production is the Docker Compose deployment (`compose.yaml` + `compose.prod.yaml`) started by
`deploy-docker-compose.sh` on the production host. Its `.env` (gitignored) is the production
config, and an edit to it takes effect on the next deploy.

## Logs

Docker deletes a container's log along with the container, and a deploy that rebuilds the image
recreates the app container. So there are two places to look:

- **The current container:** `docker compose -f compose.yaml -f compose.prod.yaml logs
  --timestamps app`. The timestamps are UTC, and services happen in `SESSION_TIMEZONE`.
- **Earlier containers:** `deploy-docker-compose.sh` and `down-docker-compose.sh` run
  `save-container-logs.sh` before replacing anything, which writes
  `logs/<service>-<timestamp>.log.gz` (read them with `zless` / `zgrep`). This started
  2026-12-07 (ea276fe). For services before that, the only logs are copies someone saved by hand.

For live audio, [scripts/live-audio-log-report.sh](../scripts/live-audio-log-report.sh)
summarizes a log (swaps, refusals, input levels, LiveKit trouble). Run it with `--help`.

## Session docs

Each service's shared state is a Y-Sweet doc (see [CURRENT_SESSION.md](CURRENT_SESSION.md) for
which one). To read one from a script on the host:

- Y-Sweet is published on the host at `Y_SWEET_PORT`. The app container's
  `YSWEET_CONNECTION_STRING` points at `y-sweet:8080`, a name that resolves only inside the
  Compose network, so a host-side script swaps that host for `localhost:<Y_SWEET_PORT>`. Read
  the string from `docker inspect` or `.env`, and don't print it: it carries the server token.
- Scripts that import project dependencies have to live inside the repo (see CLAUDE.md).
  `dump-docs.ts` ([DUMP_DOCS.md](DUMP_DOCS.md)) and the `/api/session/export` endpoint
  (`sessionExport.ts`) already cover most reads.
- Put dumps and saved logs under `scratch/`, which is gitignored. Session docs are
  congregation content, so they don't belong in a commit.

## Live-audio incidents

Line up the bridge's per-minute `Input level, last minute` and `goAway` log lines with the
`startedAt` / `endedAt` stamps on `liveTranscriptSegments-{code}` in that day's doc. The
silences between utterances in the doc, set against what the sound board was sending, usually
show whether the gap came from the input or from the bridge. Record what you find in
[live-audio-journal.md](live-audio-journal.md).
