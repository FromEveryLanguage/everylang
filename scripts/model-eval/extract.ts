// Pull notes blocks + their cached translations out of past session docs, as the test set.
// Runs on the prod host (reads the Y-Sweet connection string from the running container).
// Usage: npx tsx scripts/model-eval/extract.ts 2026-03-08 2026-04-26 ...  -> .model-eval/notes.json
import { DocumentManager } from '@y-sweet/sdk';
import * as Y from 'yjs';
import { execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { buildSessionExport } from '../../sessionExport.ts';
const env = execSync("docker inspect live-outline-app-1 --format '{{range .Config.Env}}{{println .}}{{end}}'").toString();
const cs = env.split('\n').find(l => l.startsWith('YSWEET_CONNECTION_STRING='))!.slice(25).replace('@y-sweet:8080', '@localhost:5007');
const dm = new DocumentManager(cs);
const out: any = {};
for (const d of process.argv.slice(2)) {
  try {
    const u = await dm.getDocAsUpdate(`doc-${d}`);
    const doc = new Y.Doc(); Y.applyUpdate(doc, u);
    const ex = buildSessionExport(doc, `doc-${d}`);
    out[d] = ex.notes;
    console.log(d, ex.notes.length, [...new Set(ex.notes.flatMap((n: any) => Object.keys(n.translations)))]);
  } catch (e) { console.log(d, 'ERR', String(e).slice(0, 80)); }
}
writeFileSync('.model-eval/notes.json', JSON.stringify(out, null, 1));
