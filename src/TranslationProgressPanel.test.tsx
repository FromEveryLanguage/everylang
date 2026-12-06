import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TranslationProgressView } from './TranslationProgressPanel';
import type { ItemProgress, TranslationProgress } from './translationProgress';

const item = (itemId: string, over: Partial<ItemProgress> = {}): ItemProgress => ({
  itemId,
  title: itemId,
  coverage: 'done',
  drafted: false,
  failed: false,
  successfulRuns: 1,
  ...over,
});

describe('TranslationProgressView', () => {
  it('says so when translate-ahead has not reported', () => {
    render(<TranslationProgressView progress={null} languages={[]} />);
    expect(screen.getByText(/hasn’t run in this session/)).toBeTruthy();
  });

  it('summarizes, and lists only the items that need attention', () => {
    const progress: TranslationProgress = {
      items: [
        item('Fine'),
        item('Twice', { drafted: true, successfulRuns: 2 }),
        item('Broken', { coverage: 'untranslated', failed: true, successfulRuns: 0 }),
        item('Images', { coverage: 'noText', successfulRuns: 0 }),
      ],
      done: 2,
      drafted: 1,
      reused: 1,
      partial: 0,
      untranslated: 1,
      noText: 1,
    };
    render(<TranslationProgressView progress={progress} languages={['French', 'Spanish']} />);
    expect(screen.getByText(/2 of 3 items translated · 1 drafted, 1 reused · 1 without text/)).toBeTruthy();
    expect(screen.getByText('translated 2 times')).toBeTruthy();
    expect(screen.getByText('last run failed · not translated')).toBeTruthy();
    expect(screen.queryByText('Fine')).toBeNull();
    expect(screen.queryByText('Images')).toBeNull();
  });
});
