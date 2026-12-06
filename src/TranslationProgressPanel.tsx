// TranslationProgress: whether translate-ahead is getting through the show, and whether it
// is paying for work it shouldn't. Shown on /status beside the Proclaim service tile, which
// only says the slides are arriving. The logic is in translationProgress.ts.
import { useMap } from '@y-sweet/react';
import { useStrings } from './useLocale';
import { slideTranslationKey } from './slideTranslation';
import {
  readTranslateAheadReport,
  summarizeTranslationProgress,
  TRANSLATE_AHEAD_STATUS_KEY,
  type ConversationShape,
  type TranslationProgress as Progress,
} from './translationProgress';

/** Fill `{name}` placeholders, the convention in strings.ts. */
const fill = (template: string, values: Record<string, number>) =>
  template.replace(/\{(\w+)\}/g, (match, name: string) => (name in values ? String(values[name]) : match));

const MUTED = 'text-sm text-gray-500 dark:text-gray-400';

/** Pure view: a summary line, then only the items someone might act on. */
export function TranslationProgressView({
  progress,
  languages,
}: {
  progress: Progress | null;
  languages: readonly string[];
}) {
  const s = useStrings();
  if (!progress) return <p className={MUTED}>{s.statusSlidesNotReporting}</p>;
  const attention = progress.items.filter(
    (i) => i.failed || i.successfulRuns > 1 || i.coverage === 'partial' || i.coverage === 'untranslated',
  );
  return (
    <div className="flex flex-col gap-2 text-sm">
      <p>
        {fill(s.statusSlidesSummary, {
          done: progress.done,
          total: progress.items.length - progress.noText,
          drafted: progress.drafted,
          reused: progress.reused,
          noText: progress.noText,
        })}
        <span className="text-gray-500 dark:text-gray-400"> · {languages.join(', ')}</span>
      </p>
      {attention.length > 0 && (
        <ul className="flex flex-col gap-1">
          {attention.map((i) => (
            <li key={i.itemId} className="flex gap-2">
              <span className="font-medium">{i.title}</span>
              <span className={i.failed ? 'text-red-700 dark:text-red-400' : 'text-amber-700 dark:text-amber-400'}>
                {[
                  i.failed && s.statusSlidesFailed,
                  i.coverage === 'partial' && s.statusSlidesPartial,
                  i.coverage === 'untranslated' && s.statusSlidesUntranslated,
                  i.successfulRuns > 1 && fill(s.statusSlidesRepeated, { n: i.successfulRuns }),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Yjs connector. `useMap` re-renders on each map's changes. */
export function TranslationProgress() {
  const status = useMap('status');
  const orderMap = useMap('proclaimServiceOrder');
  const presentations = useMap('proclaimPresentations');
  const translations = useMap('slideTranslations');
  const conversations = useMap('slideConversations');

  const report = readTranslateAheadReport(status.get(TRANSLATE_AHEAD_STATUS_KEY));
  // Without the report we don't know which languages "translated" means here.
  const progress = report
    ? summarizeTranslationProgress({
        order: (orderMap.get('order') as string[] | undefined) ?? [],
        presentations: Object.fromEntries(presentations.entries()) as Parameters<
          typeof summarizeTranslationProgress
        >[0]['presentations'],
        languages: report.languages,
        // An empty entry is a slide the model skipped: stored, but blank to every viewer.
        hasTranslation: (language, text) =>
          Boolean((translations.get(slideTranslationKey(language, text)) as { text?: string } | undefined)?.text?.trim()),
        conversations: Object.fromEntries(conversations.entries()) as Record<string, ConversationShape>,
        report,
      })
    : null;
  return <TranslationProgressView progress={progress} languages={report?.languages ?? []} />;
}
