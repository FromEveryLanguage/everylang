#!/bin/bash
set -e

#git pull
export GIT_SHA=$(git rev-parse HEAD)
docker compose -f compose.yaml -f compose.prod.yaml build
# y-sweet is rarely recreated by `up -d`, so only the app's log is saved here.
./save-container-logs.sh app
docker compose -f compose.yaml -f compose.prod.yaml up -d
