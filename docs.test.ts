import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';

/**
 * Checks that docs which point at the code don't silently fall behind it.
 *
 * Prose that restates the code goes stale without anyone noticing (see "Writing docs and
 * comments" in CLAUDE.md). Where a doc has to restate something anyway, this checks it.
 */

const ROOT = __dirname;
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

const markdownFiles = [
  'CLAUDE.md',
  ...readdirSync(join(ROOT, 'docs'))
    .filter((f) => f.endsWith('.md'))
    .map((f) => `docs/${f}`),
];

describe('docs', () => {
  it('ENVIRONMENT.md and template-.env name the same variables', () => {
    // Commented-out lines count: an optional variable appears as `# NAME=...`.
    const inTemplate = new Set(
      [...read('template-.env').matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]),
    );
    const inDoc = new Set(
      [...read('docs/ENVIRONMENT.md').matchAll(/`([A-Z][A-Z0-9_]{2,})`/g)].map((m) => m[1]),
    );
    expect([...inTemplate].filter((v) => !inDoc.has(v)), 'missing from docs/ENVIRONMENT.md').toEqual([]);
    expect([...inDoc].filter((v) => !inTemplate.has(v)), 'missing from template-.env').toEqual([]);
  });

  it.each(markdownFiles)('relative links in %s resolve', (file) => {
    const broken: string[] = [];
    // Inline links only; anchors aren't checked.
    for (const [, target] of read(file).matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue; // http:, mailto:, ...
      if (!existsSync(normalize(join(ROOT, dirname(file), target)))) broken.push(target);
    }
    expect(broken).toEqual([]);
  });
});
