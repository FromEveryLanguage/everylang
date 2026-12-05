/**
 * Persistent, file-backed slide-translation library (server-side).
 *
 * This is the durable tier: it outlives the per-day Yjs doc and is reused across
 * services, in place of a model call. Most of what a service drafts stays in the per-day
 * doc; an entry gets here when a reviewer saves it (`human`), or as a machine draft
 * (`llm`) of a song: the year's songs were seeded in bulk, and translate-ahead adds each
 * new song draft (`keepDrafts`). Being here is not a
 * claim that a person approved the text: `provenance` is. See
 * docs/slide-translations-plan.md.
 *
 * Files written before the reviewed/auto tier was dropped still carry `status` and
 * `reviewedAt` on each record. They are left on disk untouched and never read.
 *
 * Storage is a single JSON file written atomically (temp file + rename). Writes are
 * serialized through a promise chain so concurrent upserts can't interleave.
 */
import fs from 'fs/promises';
import path from 'path';

import type { DraftArchive, StoredDraft } from './slideSync.ts';
import {
  normalizeSlideText,
  slideTranslationKey,
  type SlideLibraryRecord,
  type SlideProvenance,
  type SlideTranslationEntry,
  type SlideTranslationLookup,
} from './src/slideTranslation.ts';

export type { SlideLibraryRecord };

interface LibraryFile {
  version: 1;
  entries: SlideLibraryRecord[];
}

export interface UpsertInput {
  language: string;
  sourceText: string;
  text: string;
  provenance?: SlideProvenance;
}

export class SlideLibrary implements DraftArchive {
  private filePath: string;
  private records = new Map<string, SlideLibraryRecord>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  /** Load existing entries from disk. Missing file is treated as an empty library. */
  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.records.clear();
        return;
      }
      throw err;
    }
    const parsed = JSON.parse(raw) as LibraryFile;
    this.records.clear();
    for (const record of parsed.entries ?? []) {
      this.records.set(slideTranslationKey(record.language, record.sourceText), record);
    }
  }

  private toEntry(record: SlideLibraryRecord): SlideTranslationEntry {
    return { text: record.text, provenance: record.provenance };
  }

  /** Look up the stored entry for a concrete language + slide text, if any. */
  lookup(language: string, slideText: string): SlideTranslationEntry | undefined {
    const record = this.records.get(slideTranslationKey(language, slideText));
    return record ? this.toEntry(record) : undefined;
  }

  /** A lookup function suitable for `resolveSlideTranslation`. */
  toLookup(): SlideTranslationLookup {
    return (language, slideText) => this.lookup(language, slideText);
  }

  /** All stored records, sorted by language then source text. */
  list(): SlideLibraryRecord[] {
    return [...this.records.values()].sort(
      (a, b) =>
        a.language.localeCompare(b.language) || a.sourceText.localeCompare(b.sourceText),
    );
  }

  /**
   * Create or replace a saved translation, then persist. The source text is
   * normalized so keys are stable regardless of incidental whitespace.
   */
  async upsert(input: UpsertInput): Promise<SlideLibraryRecord> {
    const sourceText = normalizeSlideText(input.sourceText);
    const record: SlideLibraryRecord = {
      language: input.language,
      sourceText,
      text: input.text,
      provenance: input.provenance ?? 'human',
    };
    this.records.set(slideTranslationKey(input.language, sourceText), record);
    await this.persist();
    return record;
  }

  /**
   * Add translate-ahead's drafts for text the library has no entry for, and persist once.
   * Never replaces: an existing entry may be a reviewer's save, and a draft is no better
   * than one already sung from. Returns how many were added.
   */
  async keepDrafts(drafts: StoredDraft[]): Promise<number> {
    let added = 0;
    for (const { language, sourceText, entry } of drafts) {
      if (!entry.text.trim()) continue;
      const key = slideTranslationKey(language, sourceText);
      if (this.records.has(key)) continue;
      this.records.set(key, {
        language,
        sourceText: normalizeSlideText(sourceText),
        text: entry.text,
        provenance: entry.provenance,
      });
      added++;
    }
    if (added) await this.persist();
    return added;
  }

  private persist(): Promise<void> {
    const snapshot: LibraryFile = { version: 1, entries: this.list() };
    const serialized = JSON.stringify(snapshot, null, 2);
    // Chain writes so the file is never written by two upserts at once.
    // But catch errors so one failure doesn't break the chain.
    const writePromise = this.writeChain.then(async () => {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      await fs.writeFile(tmp, serialized, 'utf-8');
      await fs.rename(tmp, this.filePath);
    });
    this.writeChain = writePromise.catch((err) => {
      console.error('Failed to persist slide library', err);
    })
    return writePromise;
  }
}
