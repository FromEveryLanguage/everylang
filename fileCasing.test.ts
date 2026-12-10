import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';

/**
 * Paths that a case-insensitive disk (macOS, which is where this is developed) can't tell
 * apart, though Linux (CI, Docker) can.
 *
 * The failure this guards against: `TranslationProgress.tsx` (a component) next to
 * `translationProgress.ts` (its logic). `import './TranslationProgress'` tries `.ts`
 * before `.tsx`, the Mac's disk answers with the logic module, and the component imports
 * as `undefined`. CI on Linux resolved it correctly and passed; /status broke only on a
 * Mac. So the extensions an extensionless import can resolve to count as one name.
 * Files imported with their extension spelled out (`.css`, `.html`, `.json`, …) collide
 * only with the same extension.
 */
const RESOLVABLE_EXTENSIONS = /\.(?:[cm]?[jt]sx?)$/i;

function collisionKey(path: string): string {
  const lower = path.toLowerCase();
  return RESOLVABLE_EXTENSIONS.test(lower)
    ? lower.replace(RESOLVABLE_EXTENSIONS, '.<module>')
    : lower;
}

/** Groups of two or more paths (files, or the directories holding them) that collide. */
function caseCollisions(files: string[]): string[][] {
  const paths = new Set<string>();
  for (const file of files) {
    paths.add(file);
    // A directory pair like `src/Foo/` and `src/foo/` merges on a Mac even when the files
    // inside it don't clash.
    const parts = file.split('/');
    for (let i = 1; i < parts.length; i++) paths.add(parts.slice(0, i).join('/') + '/');
  }
  const groups = new Map<string, Set<string>>();
  for (const path of paths) {
    const key = collisionKey(path);
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key)!.add(path);
  }
  return [...groups.values()].filter((g) => g.size > 1).map((g) => [...g].sort());
}

describe('caseCollisions', () => {
  it('catches a component and a module that differ only in case and ts/tsx', () => {
    expect(
      caseCollisions(['src/TranslationProgress.tsx', 'src/translationProgress.ts']),
    ).toEqual([['src/TranslationProgress.tsx', 'src/translationProgress.ts']]);
  });

  it('treats every extensionless-importable extension as the same name', () => {
    expect(caseCollisions(['a/Foo.js', 'a/foo.jsx', 'a/FOO.mts'])).toHaveLength(1);
  });

  it('lets a module share a name with a stylesheet, which is imported by full name', () => {
    expect(caseCollisions(['src/App.tsx', 'src/app.css'])).toEqual([]);
  });

  it('catches stylesheets and pages that differ only in case', () => {
    expect(caseCollisions(['src/App.css', 'src/app.css'])).toHaveLength(1);
    expect(caseCollisions(['Index.html', 'index.html'])).toHaveLength(1);
  });

  it('catches directories that differ only in case', () => {
    expect(caseCollisions(['src/Foo/a.ts', 'src/foo/b.ts'])).toEqual([['src/Foo/', 'src/foo/']]);
  });

  it('does not flag one file twice, or the same name in different directories', () => {
    expect(caseCollisions(['src/foo.ts', 'src/foo.ts', 'lib/foo.ts'])).toEqual([]);
  });
});

describe('this repository', () => {
  it('has no two paths a case-insensitive disk would confuse', () => {
    // Tracked files plus new, unignored ones, so a clash shows up before it is committed.
    const files = execFileSync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard'],
      { encoding: 'utf8' },
    )
      .split('\n')
      .filter(Boolean);
    expect(files.length).toBeGreaterThan(0);
    expect(caseCollisions(files)).toEqual([]);
  });
});
