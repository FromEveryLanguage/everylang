/** node spikes/feeder-app/server/compare.ts GOLDEN.jsonl — prints counts and ids, never content. */
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseItem } from './proclaimParse.ts';

const counts: Record<string, number> = {};
const bump = (k: string) => { counts[k] = (counts[k] ?? 0) + 1; };
let ms = 0;
for await (const line of createInterface({ input: createReadStream(process.argv[2]) })) {
  const want = JSON.parse(line);
  let got: { slides?: string[] | null; error?: string };
  const t = performance.now();
  try { got = { slides: parseItem(want.row) }; } catch (e) { got = { error: String(e).slice(0, 80) }; }
  ms += performance.now() - t;
  const kind = want.row.ServiceItemKind;
  if (want.error || got.error) {
    const same = Boolean(want.error) === Boolean(got.error);
    bump(`${same ? 'both fail' : 'MISMATCH (one side fails)'} ${kind}`);
    if (!same) console.log('mismatch', want.id, want.error, got.error);
  } else if (JSON.stringify(want.slides) !== JSON.stringify(got.slides)) {
    bump(`MISMATCH ${kind}`);
    console.log('mismatch', want.id, want.slides?.length, got.slides?.length);
  } else bump(want.slides === null ? `same (unsupported kind) ${kind}` : `same ${kind}`);
}
console.log(counts, `${ms.toFixed(0)} ms parsing`);
