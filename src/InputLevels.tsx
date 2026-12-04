// InputLevels: the sound board's input level, a minute at a time, drawn on /status next
// to a strip showing whether the source transcript moved in that minute. The data and
// its contract are in liveAudioLevels.ts; this file only draws it.
//
// What it is for: seeing a muted channel, a level lower than anyone expected, or voice
// going in with no words coming out, without reading the server log. All three happened
// on 2026-11-29 and were found only in the log.
import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { useYDoc } from '@y-sweet/react';
import type * as Y from 'yjs';
import { useStrings } from './useLocale';
import { useSourceLanguage } from './useSourceLanguage';
import { useTranscriptSegments } from './useTranscriptSegments';
import { useNow } from './useNow';
import {
  DIGITAL_SILENCE_DBFS,
  LIVE_AUDIO_LEVELS_KEY,
  isDigitalSilence,
  readInputLevels,
  soundsLikeSpeech,
  transcriptActiveIn,
  type InputLevelMinute,
} from './liveAudioLevels';

/** How much history the chart shows. A service fits; a long day scrolls off the left. */
export const CHART_WINDOW_MS = 90 * 60_000;
/** A reading older than this means the bridge has stopped reporting. */
export const STALE_AFTER_MS = 3 * 60_000;

const MINUTE_MS = 60_000;
const TOP_DBFS = -10;
const W = 600;
const PLOT_H = 120;
const STRIP_Y = PLOT_H + 6;
const STRIP_H = 8;
const H = STRIP_Y + STRIP_H + 14;
const LEFT = 28;

function y(dbfs: number): number {
  const clamped = Math.min(TOP_DBFS, Math.max(DIGITAL_SILENCE_DBFS, dbfs));
  return ((TOP_DBFS - clamped) / (TOP_DBFS - DIGITAL_SILENCE_DBFS)) * PLOT_H;
}

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export interface InputLevelChartProps {
  minutes: InputLevelMinute[];
  /** The source-language transcript's segment spans, to mark minutes with words in them. */
  transcriptSpans: { startedAt?: number; endedAt?: number }[];
  now: number;
}

/** Pure: the chart and the one-line reading for the latest minute. */
export function InputLevelChart({ minutes, transcriptSpans, now }: InputLevelChartProps) {
  const s = useStrings();
  const latest = minutes[minutes.length - 1] as InputLevelMinute | undefined;

  if (!latest) {
    return <p className="text-sm text-gray-500 dark:text-gray-400">{s.statusInputLevelsEmpty}</p>;
  }

  // Anchor the window to the newer of now and the last reading, so a skewed client clock
  // can't push every bar off the right edge.
  const end = Math.max(now, latest.at);
  const start = end - CHART_WINDOW_MS;
  const shown = minutes.filter((m) => m.at > start);
  const x = (t: number) => LEFT + ((t - start) / CHART_WINDOW_MS) * (W - LEFT);
  const barW = Math.max(1, ((W - LEFT) * MINUTE_MS) / CHART_WINDOW_MS - 1.5);

  const stale = now - latest.at > STALE_AFTER_MS;
  const latestMuted = isDigitalSilence(latest);
  const latestDeaf = soundsLikeSpeech(latest) && !transcriptActiveIn(latest.at, transcriptSpans);
  const voiceDbfs = latest.voiceDbfs;

  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm tabular-nums">
        <span className="font-medium">{s.statusInputLevelsLastMinute}</span>{' '}
        <span className="text-gray-500 dark:text-gray-400">({clock(latest.at)})</span>
        {': '}
        {latestMuted ? (
          <span>{DIGITAL_SILENCE_DBFS} dBFS</span>
        ) : (
          <>
            {s.statusInputLevelsMedian} {latest.p50} · {s.statusInputLevelsLoud} {latest.p90} ·{' '}
            {s.statusInputLevelsQuiet} {latest.p10} dBFS · {latest.pauses} {s.statusInputLevelsPauses}
          </>
        )}
      </p>
      {stale ? (
        <p className="text-sm font-medium text-amber-700 dark:text-amber-400">{s.statusInputLevelsStale}</p>
      ) : latestMuted ? (
        <p className="text-sm font-medium text-amber-700 dark:text-amber-400">{s.statusInputLevelsMuted}</p>
      ) : latestDeaf ? (
        <p className="text-sm font-medium text-red-700 dark:text-red-400">{s.statusInputLevelsNoTranscript}</p>
      ) : null}

      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-auto text-gray-400 dark:text-gray-500"
        role="img"
        aria-label={s.statusInputLevelsTitle}
      >
        {[-20, -40, -60, -80].map((d) => (
          <g key={d}>
            <line x1={LEFT} x2={W} y1={y(d)} y2={y(d)} className="stroke-gray-200 dark:stroke-gray-700" strokeWidth={1} />
            <text x={LEFT - 4} y={y(d) + 3} textAnchor="end" fontSize={9} fill="currentColor">
              {d}
            </text>
          </g>
        ))}
        {shown.map((m) => {
          const left = x(m.at - MINUTE_MS) + 0.75;
          const muted = isDigitalSilence(m);
          const words = transcriptActiveIn(m.at, transcriptSpans);
          const deaf = soundsLikeSpeech(m) && !words;
          const title = `${clock(m.at)} · p10 ${m.p10} · p50 ${m.p50} · p90 ${m.p90} dBFS · ${m.pauses} ${s.statusInputLevelsPauses}`;
          return (
            <g key={m.at}>
              <title>{title}</title>
              {muted ? (
                <rect x={left} y={PLOT_H - 4} width={barW} height={4} className="fill-gray-400 dark:fill-gray-500" />
              ) : (
                <>
                  <rect
                    x={left}
                    y={y(m.p90)}
                    width={barW}
                    height={Math.max(1, y(m.p10) - y(m.p90))}
                    className="fill-blue-200 dark:fill-blue-900"
                  />
                  <rect x={left} y={y(m.p50) - 1} width={barW} height={2} className="fill-blue-600 dark:fill-blue-400" />
                </>
              )}
              <rect
                x={left}
                y={STRIP_Y}
                width={barW}
                height={STRIP_H}
                className={
                  words
                    ? 'fill-green-500'
                    : deaf
                      ? 'fill-red-500'
                      : 'fill-gray-200 dark:fill-gray-700'
                }
              />
            </g>
          );
        })}

        {/* Reference lines last, so they read across the bands rather than behind them. */}
        <line
          x1={LEFT}
          x2={W}
          y1={y(latest.pauseDbfs)}
          y2={y(latest.pauseDbfs)}
          className="stroke-gray-500 dark:stroke-gray-400"
          strokeDasharray="4 3"
          strokeWidth={1}
        />
        {voiceDbfs !== null && (
          <line
            x1={LEFT}
            x2={W}
            y1={y(voiceDbfs)}
            y2={y(voiceDbfs)}
            className="stroke-amber-500"
            strokeDasharray="2 2"
            strokeWidth={1}
          />
        )}

        <text x={LEFT} y={H - 2} fontSize={9} fill="currentColor">
          {clock(start)}
        </text>
        <text x={W} y={H - 2} fontSize={9} textAnchor="end" fill="currentColor">
          {clock(end)}
        </text>
      </svg>

      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-600 dark:text-gray-300">
        <li className="flex items-center gap-1">
          <span className="inline-block w-3 h-2 bg-green-500" /> {s.statusInputLevelsLegendWords}
        </li>
        <li className="flex items-center gap-1">
          <span className="inline-block w-3 h-2 bg-red-500" /> {s.statusInputLevelsLegendNoWords}
        </li>
        <li className="flex items-center gap-1">
          <span className="inline-block w-3 h-1 bg-gray-400 dark:bg-gray-500" /> {s.statusInputLevelsLegendMuted}
        </li>
        <li className="flex items-center gap-1">
          <span className="inline-block w-3 border-t border-dashed border-gray-500 dark:border-gray-400" />{' '}
          {s.statusInputLevelsLegendPauseBar} ({latest.pauseDbfs})
        </li>
        {voiceDbfs !== null && (
          <li className="flex items-center gap-1">
            <span className="inline-block w-3 border-t border-dashed border-amber-500" />{' '}
            {s.statusInputLevelsLegendVoiceBar} ({voiceDbfs})
          </li>
        )}
      </ul>

      {/* Guidance in terms of the picture, not numbers: the numbers live in the code and in
          docs/LIVE_AUDIO_CALIBRATION.md, and a value repeated here would go stale. */}
      <details className="text-xs text-gray-600 dark:text-gray-300">
        <summary className="cursor-pointer select-none">{s.statusInputLevelsHelpSummary}</summary>
        <ul className="mt-1 ml-4 list-disc flex flex-col gap-1">
          <li>{s.statusInputLevelsHelpBands}</li>
          <li>{s.statusInputLevelsHelpMuted}</li>
          <li>{s.statusInputLevelsHelpRed}</li>
          <li>
            {s.statusInputLevelsHelpCalibrate} <code>docs/LIVE_AUDIO_CALIBRATION.md</code>
          </li>
        </ul>
      </details>
    </div>
  );
}

/** The level entries from the doc, live. Snapshot cached until Yjs reports a change. */
function useInputLevels(): InputLevelMinute[] {
  const doc = useYDoc();
  const arr = useMemo(() => doc.getArray<unknown>(LIVE_AUDIO_LEVELS_KEY), [doc]);
  const cache = useRef<{ source: Y.Array<unknown>; value: InputLevelMinute[] } | null>(null);
  const subscribe = useCallback(
    (onChange: () => void) => {
      const handler = () => {
        cache.current = null;
        onChange();
      };
      arr.observe(handler);
      return () => arr.unobserve(handler);
    },
    [arr],
  );
  return useSyncExternalStore(subscribe, () => {
    if (cache.current?.source !== arr) cache.current = { source: arr, value: readInputLevels(arr.toArray()) };
    return cache.current.value;
  });
}

/** Yjs connector for /status. */
export function InputLevels() {
  const minutes = useInputLevels();
  const segments = useTranscriptSegments(useSourceLanguage());
  // Ticks only to age the "no reading lately" warning; readings themselves arrive by Yjs.
  const now = useNow(minutes.length > 0, 15_000);
  return <InputLevelChart minutes={minutes} transcriptSpans={segments} now={now} />;
}
