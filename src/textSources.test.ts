import { describe, expect, it } from 'vitest';

import { BIBLE_TRANSLATIONS } from '../bible.ts';
import { bibleSourceId, formatCredit, lookupTextSource, TEXT_SOURCES } from './textSources.ts';

describe('TEXT_SOURCES', () => {
  // Adding a Bible to the lookup tool without its credit fails here, not in front of a viewer.
  it.each(Object.entries(BIBLE_TRANSLATIONS))('credits the %s Bible (%s)', (_language, helloaoId) => {
    expect(lookupTextSource(bibleSourceId(helloaoId))?.kind).toBe('bible');
  });

  it('keys every Bible by its kind-prefixed id', () => {
    for (const [id, source] of Object.entries(TEXT_SOURCES)) {
      expect(id.startsWith(`${source.kind}-`)).toBe(true);
    }
  });
});

describe('lookupTextSource', () => {
  it('finds nothing for an absent, unknown, or inherited id', () => {
    expect(lookupTextSource(undefined)).toBeUndefined();
    expect(lookupTextSource('bible-nope')).toBeUndefined();
    expect(lookupTextSource('toString')).toBeUndefined();
  });
});

describe('formatCredit', () => {
  it('includes the copyright line when there is one', () => {
    expect(formatCredit(TEXT_SOURCES[bibleSourceId('hatbsa')])).toBe(
      'Bib Sen An — © 2017–2023 Ron Smith · CC BY-SA 4.0',
    );
  });

  it('has no copyright line for a public-domain text', () => {
    expect(formatCredit(TEXT_SOURCES[bibleSourceId('spa_r09')])).toBe('Reina-Valera 1909 · dominio público');
  });
});
