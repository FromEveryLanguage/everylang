#!/bin/bash
# Save the named services' container logs (default: app) to logs/<service>-<timestamp>.log.gz.
# Read them with `zless` / `zgrep`.
#
# Docker deletes a container's logs along with the container, and both `up -d` (when the image
# or config changed) and `down` remove containers. Call this first, or the history of the
# service before the deploy is gone.
set -e
cd "$(dirname "$0")"

[ $# -gt 0 ] || set -- app
mkdir -p logs
stamp=$(date +%Y-%m-%d-%H%M%S)
for service in "$@"; do
    log_file="logs/$service-$stamp.log"
    if docker compose -f compose.yaml -f compose.prod.yaml \
            logs --timestamps --no-color --no-log-prefix "$service" > "$log_file" 2>&1 \
            && [ -s "$log_file" ]; then
        gzip -9 "$log_file"
        echo "Saved $service log to $log_file.gz"
    else
        rm -f "$log_file"
    fi
done
