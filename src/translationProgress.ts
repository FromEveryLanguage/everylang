/**
 * How far translate-ahead has got through the show, for `/status`.
 *
 * Pure, no Yjs: the server writes the {@link TranslateAheadReport}, the status container
 * reads the doc, and {@link summarizeTranslationProgress} turns both into what the page shows.
 *
 * Coverage is read from `slideTranslations` itself, so it is true however the entries got
 * there. The server's report adds the two things the doc can't show: a failed run (which
 * writes nothing, and isn't retried until the slides change) and a repeat run (which
 * replaces the item's conversation, leaving no trace that it paid twice).
 */
import { isBlankSlide } from './slideTranslation.ts';

/** Key of translate-ahead's entry in the session doc's `status` Y.Map. */
export const TRANSLATE_AHEAD_STATUS_KEY = 'translateAhead';

export interface TranslateAheadItemReport {
  /** The version of the item's slides the counts below are for; an edit starts them over. */
  slidesHash: string;
  /** Runs on this version, across server restarts and senders (read back from the doc). */
  runs: number;
  failures: number;
  /** Whether the latest run succeeded. */
  ok: boolean;
  /** When the latest run ended (ms since epoch). */
  at: number;
}

export interface TranslateAheadReport {
  /** The languages translate-ahead fills in, i.e. what "translated" means for this show. */
  languages: string[];
  items: Record<string, TranslateAheadItemReport>;
}

/** Narrow the untyped `status` entry, or null if translate-ahead hasn't reported. */
export function readTranslateAheadReport(raw: unknown): TranslateAheadReport | null {
  if (!raw || typeof raw !== 'object') return null;
  const { languages, items } = raw as Record<string, unknown>;
  if (!Array.isArray(languages) || !items || typeof items !== 'object') return null;
  return {
    languages: languages.filter((l): l is string => typeof l === 'string'),
    items: items as Record<string, TranslateAheadItemReport>,
  };
}

/** The fields of a stored conversation this needs (see slideConversationStore.ts). */
export interface ConversationShape {
  messages?: { role?: string }[];
}

/**
 * Whether a conversation records a paid draft. A drafted conversation's second message is
 * the model's reply; one seeded without a model call (every slide already covered) holds
 * only its seed prompt, and anything after that starts with a user turn (a follow-up or a
 * reviewer's note). So this stays right after follow-ups.
 */
export function conversationWasDrafted(conversation: ConversationShape | undefined): boolean {
  return conversation?.messages?.[1]?.role === 'model';
}

export type ItemCoverage = 'done' | 'partial' | 'untranslated' | 'noText';

export interface ItemProgress {
  itemId: string;
  title: string;
  coverage: ItemCoverage;
  /** The item's conversation records a paid draft (only meaningful once covered). */
  drafted: boolean;
  /** The latest translate-ahead run on this version failed. */
  failed: boolean;
  /** Successful runs on this version: more than one means it paid for work already done. */
  successfulRuns: number;
}

export interface TranslationProgress {
  items: ItemProgress[];
  done: number;
  drafted: number;
  reused: number;
  partial: number;
  untranslated: number;
  noText: number;
}

export function summarizeTranslationProgress(params: {
  order: string[];
  presentations: Record<string, { title?: string; slides?: string[]; slidesHash?: string } | undefined>;
  languages: readonly string[];
  hasTranslation: (language: string, slideText: string) => boolean;
  conversations: Record<string, ConversationShape | undefined>;
  report: TranslateAheadReport | null;
}): TranslationProgress {
  const { order, presentations, languages, hasTranslation, conversations, report } = params;
  const items = order.map((itemId): ItemProgress => {
    const presentation = presentations[itemId];
    const slides = (presentation?.slides ?? []).filter((s) => !isBlankSlide(s));
    let have = 0;
    for (const slide of slides) for (const language of languages) if (hasTranslation(language, slide)) have++;
    const need = slides.length * languages.length;
    const coverage: ItemCoverage =
      slides.length === 0 ? 'noText' : have === need ? 'done' : have === 0 ? 'untranslated' : 'partial';
    // A report for an older version of the slides says nothing about this one.
    const run = report?.items[itemId];
    const current = run && run.slidesHash === presentation?.slidesHash ? run : undefined;
    return {
      itemId,
      title: presentation?.title ?? itemId,
      coverage,
      drafted: conversationWasDrafted(conversations[itemId]),
      failed: current ? !current.ok : false,
      successfulRuns: current ? current.runs - current.failures : 0,
    };
  });
  const count = (c: ItemCoverage) => items.filter((i) => i.coverage === c).length;
  const done = items.filter((i) => i.coverage === 'done');
  const drafted = done.filter((i) => i.drafted).length;
  return {
    items,
    done: done.length,
    drafted,
    reused: done.length - drafted,
    partial: count('partial'),
    untranslated: count('untranslated'),
    noText: count('noText'),
  };
}
