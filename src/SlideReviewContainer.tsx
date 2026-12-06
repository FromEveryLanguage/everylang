import { useCallback, useEffect, useState } from 'react';
import { useMap } from '@y-sweet/react';
import { useAtomValue } from 'jotai';

import { isEditorAtom, languages } from './configAtoms';
import { useStrings } from './useLocale';
import { countNotes, slideTranslationKey, type SlideTranslationEntry } from './slideTranslation';
import { SlideReview } from './SlideReview';
import { SlideConversationPanel } from './SlideConversationPanel';
import { SlideReferenceDiff } from './SlideReferenceDiff';
import { computeLookupDiffs, extractLookups } from './referenceLookupDiff';
import { inputClass, secondaryButtonClass, subtleTextClass } from './slideReviewStyles';
import {
  lookupLibrary,
  upsertLibraryEntry,
  translateItem,
  sendConversationMessage,
  postConversationNote,
  type SlideConversation,
} from './slideTranslationApi';

/** Keyed by `slideTranslationKey(language, slide)`, like the doc's `slideTranslations`. */
type ByKey<T> = Map<string, T>;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Yjs/network connector for the slide-translation review screen.
 *
 * The screen is selection-driven: pick a service item (or load the on-air one) and its
 * slides, drafts, notes and agent conversation all follow. Everything shown is read live from
 * the doc — the slides from `proclaimPresentations`, each draft and its note from
 * `slideTranslations`, which the server writes (translate-ahead, Re-translate, follow-ups).
 * The only local state is what the doc can't know: the reviewer's unsaved edits, and what the
 * library holds (for the Saved chip). Keeping copies of the doc here meant re-syncing each
 * field by hand on every path, and one path forgetting the notes hid them all.
 */
export function SlideReviewContainer() {
  const s = useStrings();
  const isEditor = useAtomValue(isEditorAtom);
  const statusMap = useMap('proclaimStatus');
  const presentationsMap = useMap('proclaimPresentations');
  const translationsMap = useMap('slideTranslations');
  const serviceOrderMap = useMap('proclaimServiceOrder');
  const conversationsMap = useMap('slideConversations');

  const [selectedItemId, setSelectedItemId] = useState<string>('');
  // What the reviewer has typed and not yet saved; shown in place of the doc's text.
  const [edits, setEdits] = useState<ByKey<string>>(() => new Map());
  // What the library holds for the selected item's slides (null: nothing).
  const [library, setLibrary] = useState<ByKey<SlideTranslationEntry | null>>(() => new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const serviceOrder = (serviceOrderMap.get('order') as string[] | undefined) ?? [];
  const presentation = selectedItemId
    ? (presentationsMap.get(selectedItemId) as { title?: string; slides?: string[]; slidesHash?: string } | undefined)
    : undefined;
  const slides = (presentation?.slides ?? []).filter((slide) => slide.trim() !== '');
  // The server keys an item's conversation by its itemId.
  const conversation =
    (selectedItemId ? (conversationsMap.get(selectedItemId) as SlideConversation | undefined) : undefined) ?? null;
  const sourceChanged = Boolean(
    conversation && presentation?.slidesHash && conversation.slidesHash !== presentation.slidesHash,
  );

  const docEntry = (language: string, slide: string) =>
    translationsMap.get(slideTranslationKey(language, slide)) as SlideTranslationEntry | undefined;
  const draftsFor = (slideList: string[]): Record<string, string[]> =>
    Object.fromEntries(
      languages.map((language) => [
        language,
        slideList.map((slide) => edits.get(slideTranslationKey(language, slide)) ?? docEntry(language, slide)?.text ?? ''),
      ]),
    );
  const drafts = draftsFor(slides);
  const notes = Object.fromEntries(
    languages.map((language) => [language, slides.map((slide) => docEntry(language, slide)?.note ?? null)]),
  );
  const saved = Object.fromEntries(
    languages.map((language) => [
      language,
      slides.map((slide) => library.get(slideTranslationKey(language, slide)) ?? null),
    ]),
  );

  // Ask the library about the selected item's slides whenever they change.
  const slidesSignature = JSON.stringify(slides);
  useEffect(() => {
    const slideList = JSON.parse(slidesSignature) as string[];
    let cancelled = false;
    void Promise.all(
      languages.map(async (language) => {
        const entries = await lookupLibrary(language, slideList);
        return slideList.map((slide, i) => [slideTranslationKey(language, slide), entries[i] ?? null] as const);
      }),
    ).then(
      (perLanguage) => {
        if (!cancelled) setLibrary(new Map(perLanguage.flat()));
      },
      (err: unknown) => {
        if (!cancelled) setError(errorMessage(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [slidesSignature]);

  /** Run a network action with the shared busy/error handling. */
  const run = useCallback(async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const handleSelectItem = (itemId: string) => {
    const item = presentationsMap.get(itemId) as { slides?: string[] } | undefined;
    if (!item?.slides?.some((slide) => slide.trim() !== '')) {
      setError(s.waitingForProclaim);
      return;
    }
    setError(null);
    setSelectedItemId(itemId);
  };

  const handleLoadOnAir = () => {
    const itemId = statusMap.get('itemId') as string | undefined;
    if (!itemId) {
      setError(s.waitingForProclaim);
      return;
    }
    handleSelectItem(itemId);
  };

  const dropEdits = (keys: string[]) =>
    setEdits((prev) => {
      const next = new Map(prev);
      for (const key of keys) next.delete(key);
      return next;
    });

  /**
   * Re-run the drafting agent over the selected item. The server writes the fresh drafts into
   * the doc (never over a reviewer's save), so this replaces any unsaved edits to them.
   *
   * The Proclaim service already does this for on-air items, so this is the fallback: an item
   * the service never reached, or one whose draft is wrong enough that correcting it by hand
   * costs more than starting over.
   */
  const handleReTranslate = () =>
    run(async () => {
      if (slides.length === 0) throw new Error(s.waitingForProclaim);
      // The item title (often a Bible citation like "Psalm 23") is the model's lookup cue.
      await translateItem(slides, [...languages], presentation?.title?.trim() || undefined, selectedItemId);
      dropEdits(languages.flatMap((language) => slides.map((slide) => slideTranslationKey(language, slide))));
    });

  // The agent's revisions land in the doc (server-side); drop unsaved edits to those slides so
  // the revision shows. The agent saw those edits: it is sent what is on screen.
  const handleSendFollowup = (text: string) =>
    run(async () => {
      if (!conversation) return;
      const result = await sendConversationMessage(selectedItemId, text, draftsFor(conversation.slides));
      dropEdits(result.updatedTranslations.map((u) => slideTranslationKey(u.language, u.sourceText)));
    });

  const handleSaveCell = (language: string, slideIndex: number) =>
    run(async () => {
      const sourceText = slides[slideIndex];
      const text = drafts[language]?.[slideIndex] ?? '';
      if (!sourceText || text.trim() === '') return;
      const record = await upsertLibraryEntry({ language, sourceText, text });
      const key = slideTranslationKey(language, sourceText);
      const entry = { text: record.text, provenance: record.provenance };
      // Into the live doc too, so viewers update now (translate-ahead only fills gaps). The
      // entry carries no note: the note was about the draft this replaces.
      translationsMap.set(key, entry);
      setLibrary((prev) => new Map(prev).set(key, entry));
      dropEdits([key]);
      // Surface the manual edit back to the agent as a note, so a later follow-up has the
      // reviewer's wording in context. Best-effort; never blocks the save.
      if (conversation) {
        void postConversationNote(
          selectedItemId,
          `Manual edit — ${language} slide ${slideIndex + 1}: ${record.text}`,
        ).catch(() => {});
      }
    });

  const handleDraftChange = (language: string, slideIndex: number, value: string) => {
    const key = slideTranslationKey(language, slides[slideIndex]);
    setEdits((prev) => new Map(prev).set(key, value));
  };

  // The canonical texts the agent looked up are already in the conversation, so the reference
  // check is entirely client-side.
  const referenceDiffs = computeLookupDiffs(extractLookups(conversation?.messages ?? []), drafts, [...languages]);


  // An item the Proclaim service never translated: slides loaded, but nothing to review yet.
  const hasAnyDraft = languages.some((language) =>
    (drafts[language] ?? []).some((text) => text.trim() !== ''),
  );
  const untranslated = slides.length > 0 && !conversation && !hasAnyDraft;

  return (
    <div className="flex flex-col gap-3 h-full overflow-auto p-3">
      <div className="flex items-center gap-2 flex-wrap">
        <h2 className="font-semibold text-gray-700 dark:text-gray-200">{s.slideReviewTitle}</h2>
        {!isEditor && (
          <span className="text-xs text-amber-700 dark:text-amber-400">{s.editorOnlyReview}</span>
        )}
      </div>

      <div className="flex items-center gap-2 flex-wrap">
        {serviceOrder.length > 0 && (
          <label className={`flex items-center gap-1 ${subtleTextClass}`}>
            {s.selectItemLabel}
            <select
              className={inputClass}
              value={selectedItemId}
              onChange={(e) => {
                if (e.target.value) handleSelectItem(e.target.value);
              }}
            >
              <option value="" />
              {serviceOrder.map((id) => {
                const item = presentationsMap.get(id) as { title?: string; slides?: string[] } | undefined;
                // Notes as the doc holds them, so the picker says which items want a look.
                const noteCount = countNotes(item?.slides ?? [], languages, (language, text) =>
                  translationsMap.get(slideTranslationKey(language, text)) as SlideTranslationEntry | undefined,
                );
                return (
                  <option key={id} value={id}>
                    {item?.title ?? id}
                    {noteCount > 0 ? ` · 📝 ${noteCount}` : ''}
                  </option>
                );
              })}
            </select>
          </label>
        )}
        <button type="button" className={secondaryButtonClass} onClick={handleLoadOnAir} disabled={busy}>
          {s.loadOnAirItem}
        </button>
        {/* The Proclaim service drafts on-air items on its own; this is the fallback, so it
            stays secondary and only lights up once an item is selected. */}
        <button
          type="button"
          className={secondaryButtonClass}
          onClick={() => void handleReTranslate()}
          disabled={busy || !selectedItemId || !isEditor}
        >
          {busy ? s.reTranslating : s.reTranslate}
        </button>
        {error && <span className="text-xs text-red-600 dark:text-red-400">{error}</span>}
      </div>

      {sourceChanged && (
        <span className="text-xs text-amber-700 dark:text-amber-400">{s.sourceChangedWarning}</span>
      )}

      {untranslated && (
        <span className="text-xs text-amber-700 dark:text-amber-400">{s.notTranslatedYet}</span>
      )}

      <SlideReview
        slides={slides}
        languages={languages}
        drafts={drafts}
        saved={saved}
        notes={notes}
        editable={isEditor}
        busy={busy}
        onDraftChange={handleDraftChange}
        onSaveCell={(language, slideIndex) => void handleSaveCell(language, slideIndex)}
      />

      <SlideReferenceDiff diffs={referenceDiffs} />

      <SlideConversationPanel
        conversation={conversation}
        busy={busy}
        editable={isEditor}
        onSend={(text) => void handleSendFollowup(text)}
      />
    </div>
  );
}

export default SlideReviewContainer;
