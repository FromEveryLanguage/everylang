/** Spike: a thin client's raw Proclaim upload -> the FeedSnapshot the server already accepts. */
import { parseItem, slidesHash, type RawItem } from './proclaimParse.ts';
import type { FeedItem, FeedSnapshot } from '../../../slideSync.ts';

export interface RawSnapshot {
  status: { presentationId?: string; status?: { itemId?: string; slideIndex?: number } } | null;
  presentation: { serviceItems?: { id: string }[] } | null;
  presentation_row: { DateGiven?: string } | null;
  items: Record<string, RawItem | null>;
  source_error: string | null;
}

export function toFeedSnapshot(raw: RawSnapshot, seq: number): FeedSnapshot {
  const order = (raw.presentation?.serviceItems ?? []).map((i) => i.id).filter(Boolean);
  const items: Record<string, FeedItem> = {};
  const active = raw.status?.status?.itemId;
  // The active item may be missing from the order (added while on air): see proclaim.rs.
  for (const itemId of new Set(active ? [...order, active] : order)) {
    const row = raw.items[itemId.replaceAll('-', '')];
    if (!row) continue;
    try {
      const slides = parseItem(row);
      if (slides) items[itemId] = { itemId, title: row.Title || 'Unknown', slides, itemKind: row.ServiceItemKind || 'Unknown', slidesHash: slidesHash(slides) };
    } catch { /* one bad item must not drop the order */ }
  }
  const onAir = raw.status !== null;
  return {
    onAir,
    session: onAir ? {
      presentationId: raw.status?.presentationId ?? null,
      sessionDate: /^\d{4}-\d{2}-\d{2}/.exec(raw.presentation_row?.DateGiven ?? '')?.[0] ?? null,
    } : null,
    order,
    items,
    activeItemId: raw.status?.status?.itemId ?? null,
    activeSlideIndex: onAir ? raw.status?.status?.slideIndex ?? 0 : null,
    seq,
    sourceError: raw.source_error,
  };
}
