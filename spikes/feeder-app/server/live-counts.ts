/**
 * Our slide count per item vs. Proclaim's own (on air only). Agreement with proclaim_lib.py
 * can't show a mistake both parsers share; this can.
 * feeder-spike proclaim | node spikes/feeder-app/server/live-counts.ts
 */
import { toFeedSnapshot } from './rawSnapshot.ts';
let text = '';
for await (const chunk of process.stdin) text += chunk;
const raw = JSON.parse(text);
const snap = toFeedSnapshot(raw, 0);
raw.presentation.serviceItems.forEach((i: { id: string; kind: string; slides?: unknown[] }, n: number) => {
  const [ours, theirs] = [snap.items[i.id]?.slides.length, i.slides?.length ?? 0];
  const content = JSON.parse(raw.items[i.id.replaceAll('-', '')].Content);
  const song = i.kind === 'SongLyrics' ? ` order "${content.CustomOrderSequence ?? ''}" (custom ${content.CustomOrderSlides}), title ${content.ShowTitle}/${content.TitleSlide}` : '';
  console.log(`${ours === theirs ? '  ' : '! '}${n + 1} ${i.kind}: ours ${ours}, Proclaim ${theirs}${song}`);
});
