"""Dump every item in every local Proclaim DB as {id, row, slides|error}, parsed by today's
proclaim_lib. Run from the repo root: python spikes/feeder-app/server/golden.py OUT.jsonl
The output is church data: keep it out of the repo."""
import glob, gzip, json, logging, os, sqlite3, statistics, sys
sys.path.insert(0, os.getcwd())
import proclaim_lib as lib
logging.disable(logging.CRITICAL)

class Row:
    def __init__(self, row): self.row = row
    def get_service_item(self, _id): return self.row

sizes = []
with open(sys.argv[1], 'w') as out:
    for path in sorted(glob.glob(os.path.expanduser('~/Library/Application Support/Proclaim/Data/*/PresentationManager/PresentationManager.db'))):
        conn = sqlite3.connect(f'file:{path}?mode=ro', uri=True)
        conn.row_factory = sqlite3.Row
        shows = {}
        for r in conn.execute('SELECT ServiceItemId, PresentationId, ServiceItemKind, Title, Content, Modified FROM ServiceItems'):
            row = dict(r)
            rec = {'id': row['ServiceItemId'], 'row': row}
            try:
                p = lib.parse_item_original(Row(row), row['ServiceItemId'])
                rec['slides'] = p.slides if p else None
            except Exception as e:
                rec['error'] = type(e).__name__
            out.write(json.dumps(rec) + '\n')
            shows.setdefault(row['PresentationId'], []).append(row)
        for items in shows.values():
            if len(items) >= 10:
                raw = json.dumps(items).encode()
                sizes.append((len(raw), len(gzip.compress(raw, 6)), max(len(gzip.compress(json.dumps(i).encode(), 6)) for i in items)))
for name, i in (('whole show raw', 0), ('whole show gzip', 1), ('largest single item gzip', 2)):
    v = sorted(s[i] for s in sizes)
    print(f'{name}: median {statistics.median(v)/1e3:.0f} kB, p95 {v[int(len(v)*.95)]/1e3:.0f} kB, max {v[-1]/1e3:.0f} kB ({len(v)} shows)')
