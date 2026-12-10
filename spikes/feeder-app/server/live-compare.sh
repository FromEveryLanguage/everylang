#!/bin/sh
# With Proclaim running and ON AIR: thin Rust client + TS parser vs. today's Python feed.
# Prints only whether they agree. Run from the repo root.
set -e
out=$(mktemp -d); trap 'rm -rf "$out"' EXIT
spikes/feeder-app/target/release/feeder-spike proclaim > "$out/raw.json"
uv run python -c "
import anyio, json
from proclaim_feed import ProclaimFeed
print(json.dumps(anyio.run(ProclaimFeed().poll).to_json()))" > "$out/py.json"
cat > spikes/feeder-app/server/.live.ts <<'T'
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { toFeedSnapshot } from './rawSnapshot.ts';
const [raw, py] = ['raw', 'py'].map((f) => JSON.parse(readFileSync(`${process.argv[2]}/${f}.json`, 'utf8')));
const ts = toFeedSnapshot(raw, py.seq);
console.log(`on air: ${py.onAir}, ${py.order.length} items in order, ${Object.keys(py.items).length} parsed`);
for (const k of Object.keys(py) as (keyof typeof ts)[]) console.log(isDeepStrictEqual(ts[k], py[k]) ? 'same  ' : 'DIFFER', k);
T
node spikes/feeder-app/server/.live.ts "$out"; rm spikes/feeder-app/server/.live.ts
