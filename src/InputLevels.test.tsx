import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import * as Y from 'yjs';
import { InputLevelChart, STALE_AFTER_MS } from './InputLevels';
import {
  appendInputLevel,
  isDigitalSilence,
  readInputLevels,
  soundsLikeSpeech,
  transcriptActiveIn,
  LIVE_AUDIO_LEVELS_KEY,
  type InputLevelMinute,
} from './liveAudioLevels';

const T0 = Date.parse('2026-11-29T15:20:09Z');
const MIN = 60_000;

/** A minute summary as the bridge files it. */
function minute(at: number, p10: number, p50: number, p90: number): InputLevelMinute {
  const mutedPct = p90 <= -100 ? 100 : 0;
  return { at, frames: 600, mutedPct, p10, p50, p90, belowPausePct: 50, pauses: 30, pauseDbfs: -40, voiceDbfs: null };
}

// Readings from the 2026-11-29 service, 10:20-10:28 EST: talking, the board channel
// muted through a song, then the prayer, which Gemini heard and never transcribed.
const talking = minute(T0, -69, -40, -33);
const muted = minute(T0 + 2 * MIN, -100, -100, -100);
const quietPrayer = minute(T0 + 8 * MIN, -79, -45, -36);
const openRoom = minute(T0 + 9 * MIN, -83, -79, -70);

describe('liveAudioLevels', () => {
  it('round-trips through the doc and drops malformed entries', () => {
    const doc = new Y.Doc();
    appendInputLevel(doc, talking);
    doc.getArray(LIVE_AUDIO_LEVELS_KEY).push([{ at: 'nope' }, null]);
    appendInputLevel(doc, muted);
    expect(readInputLevels(doc.getArray(LIVE_AUDIO_LEVELS_KEY).toArray())).toEqual([talking, muted]);
  });

  it('calls a fully muted channel digital silence', () => {
    expect(isDigitalSilence(muted)).toBe(true);
    expect(isDigitalSilence(openRoom)).toBe(false);
  });

  it('hears speech by its loud frames, even when the median is low', () => {
    expect(soundsLikeSpeech(talking)).toBe(true);
    expect(soundsLikeSpeech(quietPrayer)).toBe(true); // p50 -45: the median alone would miss it
    expect(soundsLikeSpeech(openRoom)).toBe(false);
    expect(soundsLikeSpeech(muted)).toBe(false);
  });

  it('does not call a minute where the board channel opened half-way speech', () => {
    // 2026-11-29 10:25: muted, then the channel opened onto the room before the prayer.
    expect(soundsLikeSpeech(minute(T0, -100, -100, -48))).toBe(false);
  });

  it('counts a segment that overlaps the minute at either end', () => {
    const at = T0;
    expect(transcriptActiveIn(at, [{ startedAt: at - 90_000, endedAt: at - 30_000 }])).toBe(true);
    expect(transcriptActiveIn(at, [{ startedAt: at - 5_000 }])).toBe(true);
    expect(transcriptActiveIn(at, [{ startedAt: at - 200_000, endedAt: at - 61_000 }])).toBe(false);
    expect(transcriptActiveIn(at, [{ startedAt: at + 1 }])).toBe(false);
    expect(transcriptActiveIn(at, [{}])).toBe(false);
  });
});

describe('InputLevelChart', () => {
  it('says so when nothing has been reported', () => {
    render(<InputLevelChart minutes={[]} transcriptSpans={[]} now={T0} />);
    expect(screen.getByText(/No input level reported yet/)).toBeInTheDocument();
  });

  it('shows the latest reading with no warning while words are coming out', () => {
    render(
      <InputLevelChart
        minutes={[talking]}
        transcriptSpans={[{ startedAt: T0 - 20_000, endedAt: T0 - 10_000 }]}
        now={T0 + 5_000}
      />,
    );
    expect(screen.getByText(/median -40 · loud -33 · quiet -69 dBFS · 30 pauses/)).toBeInTheDocument();
    expect(screen.queryByText(/no transcript out/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Channel silent/)).not.toBeInTheDocument();
  });

  it('flags a muted channel', () => {
    render(<InputLevelChart minutes={[talking, muted]} transcriptSpans={[]} now={muted.at + 5_000} />);
    expect(screen.getByText(/Channel silent/)).toBeInTheDocument();
  });

  it('flags voice going in with no transcript coming out (2026-11-29)', () => {
    render(<InputLevelChart minutes={[talking, muted, quietPrayer]} transcriptSpans={[]} now={quietPrayer.at + 5_000} />);
    expect(screen.getByText('Voice in, but no transcript out')).toBeInTheDocument();
  });

  it('says the readings have stopped rather than showing an old one as current', () => {
    render(
      <InputLevelChart minutes={[quietPrayer]} transcriptSpans={[]} now={quietPrayer.at + STALE_AFTER_MS + 1} />,
    );
    expect(screen.getByText(/No reading lately/)).toBeInTheDocument();
    expect(screen.queryByText(/no transcript out/)).not.toBeInTheDocument();
  });

  it('draws the voice bar only when silence gating is on', () => {
    const { rerender } = render(<InputLevelChart minutes={[talking]} transcriptSpans={[]} now={T0} />);
    expect(screen.queryByText(/voice bar/)).not.toBeInTheDocument();
    rerender(<InputLevelChart minutes={[{ ...talking, voiceDbfs: -50 }]} transcriptSpans={[]} now={T0} />);
    expect(screen.getByText(/voice bar \(-50\)/)).toBeInTheDocument();
  });
});

describe('InputLevelChart guidance', () => {
  it('explains the chart and points at the calibration procedure', () => {
    render(<InputLevelChart minutes={[talking]} transcriptSpans={[]} now={T0} />);
    expect(screen.getByText('How to read this')).toBeInTheDocument();
    expect(screen.getByText('docs/LIVE_AUDIO_CALIBRATION.md')).toBeInTheDocument();
  });
});
