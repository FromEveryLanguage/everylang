/**
 * Spike: proclaim_lib.py's parser on the server. Input is a raw ServiceItems row, as the thin
 * client would upload it. Must agree with parse_item_original() on every real item; see
 * compare.py / compare.ts.
 */
import { createHash } from 'node:crypto';
import { SaxesParser } from 'saxes';

export interface RawItem {
  ServiceItemKind: string | null;
  Title: string | null;
  Content: string;
}

const MAIN_CONTENT_KEYS: Record<string, string> = {
  SongLyrics: '_richtextfield:Lyrics',
  Content: '_richtextfield:Main Content',
  BiblePassage: '_richtextfield:Passage',
};
const BLANK_KINDS = ['ImageSlideshow', 'Grouping'];
const BLANK_TITLES = ['blank', 'ncf slide', 'offering slide'];

// Python and JS disagree about what whitespace and a line break are (JS trims U+FEFF, Python
// trims U+0085 and U+001C-1F; str.splitlines breaks on VT, FF, NEL and more). Spell out Python's.
const WS = '[\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const STRIP = new RegExp(`^${WS}+|${WS}+$`, 'g');
const SPLIT = new RegExp(`${WS}+`);
const strip = (s: string) => s.replace(STRIP, '');
function splitLines(s: string): string[] {
  const lines = s.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

export function decodeRichText(xml: string): string {
  let out = '';
  let depth = 0;
  const parser = new SaxesParser();
  parser.on('error', (e) => { throw e; });
  parser.on('opentag', (tag) => {
    depth++;
    // Only <Run>s directly inside a top-level element, like root[i].findall('Run').
    if (depth === 3 && tag.name === 'Run') {
      const text = tag.attributes.Text;
      if (text === undefined) throw new Error('Run without Text');
      out += `${text} `;
    }
  });
  parser.on('closetag', () => { if (depth-- === 2) out += '\n'; });
  parser.write(`<Song>${xml}</Song>`).close();
  return out;
}

export function splitIntoSlides(text: string): string[] {
  const lines = splitLines(strip(text));
  const explicit = lines.some((l) => strip(l) === '--');
  const sections = [''];
  for (const line of lines) {
    const s = strip(line);
    if ((s === '' && !explicit) || s === '--') sections.push('');
    else sections[sections.length - 1] += `${line}\n`;
  }
  return sections
    .filter((s) => strip(s) !== '' && !s.startsWith('{Credits}') && !s.startsWith('{Source}'))
    .map(strip);
}

/**
 * Differs from proclaim_lib.py on purpose. In a song, Proclaim breaks on blank lines even when
 * `--` is also used, and a `--` with nothing after it makes an empty slide. Both inferred from
 * Proclaim's own slide counts on 2026-12-10 (one song each, plus the rendered slides).
 */
function splitSongSection(lines: string[]): string[] {
  const text = lines.join('\n');
  const slides = text.split(/^--$/m).flatMap(splitIntoSlides);
  if (strip(text).endsWith('\n--')) slides.push('');
  return slides;
}

/**
 * Proclaim's own rule for a section header (KeywordRegex in Logos.Proclaim.Common.Core.dll, 4.23):
 * the whole line has to be a label, in English or Spanish. proclaim_lib.py instead takes any line
 * that starts with an English one.
 */
const HEADER = /^((verse|verso|estrofa) *(\d\b|\b.+)?[ :]*|(bridge|puente|chorus|coro|pre-chorus|prechorus|pre chorus|pre-coro|precoro|pre coro|ending|final|outro|intro|vamp|refrain|breakdown|misc|instrumental|interlude|interludio|tag|etiqueta)(\s+\b\w*\b)?\s*:?)$/i;
/** Names that can stand in for each other in the order, when the exact one isn't in the song. */
const SYNONYMS = [['verse', 'verso', 'estrofa'], ['chorus', 'coro'], ['bridge', 'puente'],
  ['pre-chorus', 'pre-coro'], ['ending', 'final'], ['interlude', 'interludio'], ['tag', 'etiqueta']];
const ALIASES = new Map(Object.entries({
  '': 'verse', v: 'verse', c: 'chorus', p: 'pre-chorus', pc: 'pre-chorus',
  prechorus: 'pre-chorus', 'pre chorus': 'pre-chorus', precoro: 'pre-coro', 'pre coro': 'pre-coro', b: 'bridge', t: 'tag', e: 'ending', i: 'interlude',
}));

export function sectionKey(label: string): string {
  const text = strip(label).replace(/^[{}]+|[{}]+$/g, '').replaceAll(':', ' ').toLowerCase()
    .split(SPLIT).filter(Boolean).join(' ');
  const digits = /[0-9]+$/.exec(text)?.[0];
  const name = digits ? strip(text.slice(0, -digits.length)) : text;
  return `${ALIASES.get(name) ?? name} ${digits ? BigInt(digits) : 1}`;
}

function songSections(text: string): Map<string | null, string[]> {
  const sections = new Map<string | null, string[]>();
  let key: string | null = null;
  for (const line of splitLines(text).map(strip)) {
    if (HEADER.test(line) || (line.startsWith('{') && line.endsWith('}'))) {
      key = sectionKey(line);
    } else {
      if (!sections.has(key)) sections.set(key, []);
      sections.get(key)!.push(line);
    }
  }
  return new Map([...sections].map(([k, lines]) => [k, splitSongSection(lines)]));
}

function findSection(sections: Map<string | null, string[]>, token: string): string[] | undefined {
  const key = sectionKey(token);
  const [, name, number] = /^(.*) (\d+)$/.exec(key)!;
  const others = SYNONYMS.find((g) => g.includes(name)) ?? [];
  return sections.get(key) ?? others.map((n) => sections.get(`${n} ${number}`)).find(Boolean);
}

function inOrder(sections: Map<string | null, string[]>, order: string): string[] {
  if (strip(order) === '') return [...sections.values()].flat();
  const slides: string[] = [];
  for (const token of order.split(',').map(strip)) {
    if (token === '') continue;
    if (token.toLowerCase() === 'blank') { slides.push(''); continue; }
    const section = findSection(sections, token);
    if (section) slides.push(...section);
    // B is Bridge when the song has one; otherwise it's a blank slide.
    else if (strip(token.replace(/[0-9]+$/, '')).toLowerCase() === 'b') slides.push('');
  }
  return slides;
}

/** The item's original-language slides, or null when it has no content we know how to read. */
export function parseItem(row: RawItem): string[] | null {
  const content = JSON.parse(row.Content) as Record<string, string | null>;
  const kind = row.ServiceItemKind || 'Unknown';
  if (BLANK_KINDS.includes(kind) || BLANK_TITLES.includes((row.Title || 'Unknown').toLowerCase())) return [''];
  const key = MAIN_CONTENT_KEYS[kind];
  if (!key || !(key in content)) return null;
  const text = decodeRichText(content[key]!);
  if (kind !== 'SongLyrics') return splitIntoSlides(text);

  const slides = inOrder(songSections(text), content.CustomOrderSequence || '');
  const title = content.SongDisplayTitle;
  if (title && content.ShowTitle === 'true') {
    if (content.TitleSlide === 'Title') slides.unshift(title);
    else if (content.TitleSlide === 'Final') slides.push(title);
  }
  return slides;
}

export function slidesHash(slides: string[]): string {
  const h = createHash('sha256');
  for (const s of slides) h.update(s, 'utf8').update('\0');
  return h.digest('hex');
}
