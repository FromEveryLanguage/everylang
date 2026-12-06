/**
 * Published texts a translated slide can reproduce, and the credit each one is owed.
 *
 * A slide translation stores a source *id*, never the rendered credit, so correcting an
 * entry here corrects every slide already stored with it. Some of these licenses require
 * the credit (CC BY-SA); the public-domain ones get it anyway, so a viewer doesn't see a
 * credit on some Scripture slides and not others.
 *
 * Ids are namespaced by kind (`bible-<helloao id>`), so a creed added later can't collide
 * with a Bible id and a stored id says what it is without a registry lookup.
 *
 * Pure: imported by the server and the browser alike.
 */

export type TextSourceKind = 'bible' | 'creed';

export interface TextSource {
  kind: TextSourceKind;
  /** The text's own name, as its publisher writes it. */
  name: string;
  /**
   * The copyright line as the publisher writes it. Some terms (Bib Sen An) ask for 'the
   * above copyright and source information', so this is the line, not just a name.
   * Omitted where nobody holds rights (public domain).
   */
  copyright?: string;
  /** Shown as written; a public-domain text says so in its own language. */
  license: string;
  licenseUrl?: string;
  /** Where the text and its terms are published. */
  sourceUrl: string;
}

const CC_BY_SA_4 = 'https://creativecommons.org/licenses/by-sa/4.0/';

/** The registry id for a helloao Bible translation id (`BIBLE_TRANSLATIONS` in bible.ts). */
export function bibleSourceId(helloaoId: string): string {
  return `bible-${helloaoId}`;
}

export const TEXT_SOURCES: Record<string, TextSource> = {
  [bibleSourceId('hatbsa')]: {
    kind: 'bible',
    name: 'Bib Sen An',
    copyright: '© 2017–2023 Ron Smith',
    license: 'CC BY-SA 4.0',
    licenseUrl: CC_BY_SA_4,
    sourceUrl: 'https://ebible.org/Scriptures/details.php?id=hatbsa',
  },
  [bibleSourceId('fra_ncl')]: {
    kind: 'bible',
    name: 'Sainte Bible néo-Crampon Libre',
    copyright: '© 2022 Fraternité de Tibériade',
    license: 'CC BY-SA 4.0',
    licenseUrl: CC_BY_SA_4,
    sourceUrl: 'https://ebible.org/Scriptures/details.php?id=fra_ncl',
  },
  [bibleSourceId('spa_r09')]: {
    kind: 'bible',
    name: 'Reina-Valera 1909',
    license: 'dominio público',
    sourceUrl: 'https://ebible.org/Scriptures/details.php?id=spa_r09',
  },
};

/** The source a stored id names, or undefined for an unknown or absent id. */
export function lookupTextSource(id: string | undefined): TextSource | undefined {
  if (id === undefined || !Object.prototype.hasOwnProperty.call(TEXT_SOURCES, id)) return undefined;
  return TEXT_SOURCES[id];
}

/** One line: `name — copyright · license`, or `name · license` with no copyright. */
export function formatCredit(source: TextSource): string {
  const who = source.copyright ? `${source.name} — ${source.copyright}` : source.name;
  return `${who} · ${source.license}`;
}
