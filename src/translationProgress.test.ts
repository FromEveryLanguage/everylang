import { describe, expect, it } from 'vitest';
import {
  conversationWasDrafted,
  summarizeTranslationProgress,
  type TranslateAheadReport,
} from './translationProgress';

describe('conversationWasDrafted', () => {
  const seed = { role: 'user' };
  it('a draft is the model replying to the first prompt', () => {
    expect(conversationWasDrafted({ messages: [seed, { role: 'model' }] })).toBe(true);
  });
  it('stays a draft after follow-ups', () => {
    expect(
      conversationWasDrafted({ messages: [seed, { role: 'model' }, { role: 'user' }, { role: 'model' }] }),
    ).toBe(true);
  });
  // The seed is a lone user turn; follow-ups and notes both push a user turn first.
  it('a seeded conversation stays reused after a follow-up or a note', () => {
    expect(conversationWasDrafted({ messages: [seed] })).toBe(false);
    expect(conversationWasDrafted({ messages: [seed, { role: 'user' }, { role: 'model' }] })).toBe(false);
  });
  it('no conversation is not a draft', () => {
    expect(conversationWasDrafted(undefined)).toBe(false);
  });
});

describe('summarizeTranslationProgress', () => {
  const presentations = {
    song: { title: 'Song', slides: ['A', 'B', ''], slidesHash: 'h-song' },
    reading: { title: 'Reading', slides: ['C'], slidesHash: 'h-reading' },
    sermon: { title: 'Sermon', slides: ['D', 'E'], slidesHash: 'h-sermon' },
    later: { title: 'Later', slides: ['F'], slidesHash: 'h-later' },
    images: { title: 'Images', slides: [''], slidesHash: 'h-images' },
  };
  const have = new Set(['French:A', 'French:B', 'Spanish:A', 'Spanish:B', 'French:C', 'Spanish:C', 'French:D']);
  const report: TranslateAheadReport = {
    languages: ['French', 'Spanish'],
    items: {
      song: { slidesHash: 'h-song', runs: 2, failures: 0, ok: true, at: 1 },
      sermon: { slidesHash: 'h-sermon', runs: 2, failures: 1, ok: false, at: 2 },
      // Counts for an earlier version of the slides say nothing about this one.
      later: { slidesHash: 'old', runs: 3, failures: 3, ok: false, at: 3 },
    },
  };
  const result = summarizeTranslationProgress({
    order: ['song', 'reading', 'sermon', 'later', 'images'],
    presentations,
    languages: report.languages,
    hasTranslation: (language, text) => have.has(`${language}:${text}`),
    conversations: {
      song: { messages: [{ role: 'user' }, { role: 'model' }] },
      reading: { messages: [{ role: 'user' }] },
    },
    report,
  });
  const byId = Object.fromEntries(result.items.map((i) => [i.itemId, i]));

  it('classifies coverage across every language, ignoring blank slides', () => {
    expect(result.items.map((i) => i.coverage)).toEqual(['done', 'done', 'partial', 'untranslated', 'noText']);
  });

  it('splits done items into drafted and reused by conversation', () => {
    expect(result).toMatchObject({ done: 2, drafted: 1, reused: 1, partial: 1, untranslated: 1, noText: 1 });
  });

  it('flags a failed latest run and repeated successful runs, for the current slides only', () => {
    expect(byId.song).toMatchObject({ failed: false, successfulRuns: 2 });
    expect(byId.sermon).toMatchObject({ failed: true, successfulRuns: 1 });
    expect(byId.later).toMatchObject({ failed: false, successfulRuns: 0 });
  });
});
