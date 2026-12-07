#!/bin/bash
set -e

export GIT_SHA=$(git rev-parse HEAD)
# `down` removes both containers, and their logs with them.
./save-container-logs.sh app y-sweet
docker compose -f compose.yaml -f compose.prod.yaml down
