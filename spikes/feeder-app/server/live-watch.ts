/**
 * Both slide paths side by side while somebody drives Proclaim: when did each first see each
 * change, and did they end up agreeing? Prints slide positions and short hashes, never text.
 * From the repo root: node spikes/feeder-app/server/live-watch.ts [seconds]
 */
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { toFeedSnapshot } from './rawSnapshot.ts';
import type { FeedSnapshot } from '../../../slideSync.ts';

const seconds = Number(process.argv[2] ?? 300);
const run = promisify(execFile);
const t0 = Date.now();
const short = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 6);
const last: Record<string, { pos: string; content: string; rev: string; order: string; active: string }> = {};
const at = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(6);

function see(who: string, s: FeedSnapshot, rev = '') {
  const pos = s.onAir ? `item ${s.order.indexOf(s.activeItemId ?? '') + 1} slide ${(s.activeSlideIndex ?? 0) + 1}` : 'off air';
  // Content sorted by id, so a pure reorder shows up as an order change and nothing else.
  const content = short([...s.order].sort().map((id) => [id, s.items[id]?.slidesHash, s.items[id]?.title]));
  const order = `${s.order.length} items ${short(s.order)}`;
  const item = s.items[s.activeItemId ?? ''];
  const active = `${s.order.includes(s.activeItemId ?? '') ? 'in order' : 'NOT IN ORDER'}, ${item ? `${item.slides.length} slides known` : 'NO SLIDES'}`;
  const was = last[who];
  last[who] = { pos, content, rev, order, active };
  if (was?.pos !== pos) console.log(`${at()}s ${who} position ${pos}`);
  if (was?.content !== content) console.log(`${at()}s ${who} content  ${content}`);
  if (was?.order !== order) console.log(`${at()}s ${who} order    ${order}`);
  if (s.onAir && was?.active !== active) console.log(`${at()}s ${who} active   ${active}`);
  if (was && was.rev !== rev) console.log(`${at()}s ${who} API revision moved`);
}

const py = spawn('uv', ['run', 'python', '-u', '-c', `
import anyio, json
from proclaim_feed import ProclaimFeed
async def main():
    feed = ProclaimFeed()
    while True:
        print(json.dumps((await feed.poll()).to_json()), flush=True)
        await anyio.sleep(0.5)
anyio.run(main)`], { stdio: ['ignore', 'pipe', 'ignore'] });
createInterface({ input: py.stdout }).on('line', (l) => see('python', JSON.parse(l)));

while (Date.now() - t0 < seconds * 1000) {
  const { stdout } = await run('spikes/feeder-app/target/release/feeder-spike', ['proclaim'], { maxBuffer: 1 << 26 });
  const raw = JSON.parse(stdout);
  const revs = (raw.presentation?.serviceItems ?? []).map((i: { slides?: unknown }) => i.slides);
  // The presentation's own revision as well as the slides': does the API notice the edit at all?
  see('new   ', toFeedSnapshot(raw, 0), short([revs, raw.status?.presentationLocalRevision, raw.presentation?.localRevision]));
  await new Promise((r) => setTimeout(r, 350)); // about the same cadence as Python's
}
py.kill();
const [a, b] = [last['new   '], last.python];
console.log(a?.pos === b?.pos && a?.content === b?.content && a?.order === b?.order ? 'END: agree' : 'END: DISAGREE');
process.exit();
