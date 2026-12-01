import type * as Y from "yjs";

/**
 * The sound board's input level, one entry a minute, as the primary translation bridge
 * heard it. Appended to the session doc so /status can draw it and an export or a
 * postmortem can read it back later.
 *
 * Why this is here: on 2026-11-29 the board channel was muted through a song (digital
 * silence), the levels during speech were lower than anyone expected, and a Gemini session
 * took ~6 minutes of the prayer without transcribing a word. All of that was visible only
 * in the server log's once-a-minute level line. Putting the same numbers next to the
 * transcript on /status shows "voice in, no words out" to whoever is watching.
 *
 * Written by the server (TranslationSessionManager, from the bridge's level summary), never
 * by browsers. Entries are plain objects and never edited, so the array only grows: about
 * one entry per minute of an open bridge.
 *
 * Every viewer syncs this too, though only /status reads it. Measured against the
 * 2026-11-29 service: a 150-minute service's worth encodes to ~14 KB against a doc already
 * at ~890 KB, and each minute streams one ~110-byte update to every client. If operator
 * data ever moves to a separate admin doc, this belongs there.
 */
export const LIVE_AUDIO_LEVELS_KEY = "liveAudioInputLevels";

export interface InputLevelMinute {
  /** Epoch ms at the end of the window the entry summarizes. */
  at: number;
  /** How many input frames the window held; 0 would mean no audio arrived at all. */
  frames: number;
  /** Share of frames that were digital zero (the channel muted), 0–100. */
  mutedPct: number;
  /**
   * Frame-level percentiles of the live (not muted) frames, whole dBFS, floored at
   * DIGITAL_SILENCE_DBFS. A minute with no live frame reads DIGITAL_SILENCE_DBFS throughout.
   */
  p10: number;
  p50: number;
  p90: number;
  /** Share of live frames below `pauseDbfs`, 0–100. */
  belowPausePct: number;
  /** Quiet stretches long enough to count as a pause between words. */
  pauses: number;
  /** The pause bar these were measured against, so the reader needn't import it. */
  pauseDbfs: number;
  /** The voice bar for silence gating, or null when gating is off. */
  voiceDbfs: number | null;
}

/** The level a fully muted channel reads as. */
export const DIGITAL_SILENCE_DBFS = -100;

/** Append one minute's summary. */
export function appendInputLevel(doc: Y.Doc, entry: InputLevelMinute): void {
  doc.getArray<InputLevelMinute>(LIVE_AUDIO_LEVELS_KEY).push([entry]);
}

/** Read the entries back, dropping anything malformed. */
export function readInputLevels(raw: readonly unknown[]): InputLevelMinute[] {
  const out: InputLevelMinute[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Partial<InputLevelMinute>;
    const nums = [r.at, r.frames, r.mutedPct, r.p10, r.p50, r.p90] as unknown[];
    if (!nums.every((n) => typeof n === "number" && Number.isFinite(n))) continue;
    out.push({
      at: r.at!,
      frames: r.frames!,
      p10: r.p10!,
      p50: r.p50!,
      p90: r.p90!,
      mutedPct: r.mutedPct!,
      belowPausePct: typeof r.belowPausePct === "number" ? r.belowPausePct : 0,
      pauses: typeof r.pauses === "number" ? r.pauses : 0,
      pauseDbfs: typeof r.pauseDbfs === "number" ? r.pauseDbfs : -60,
      voiceDbfs: typeof r.voiceDbfs === "number" ? r.voiceDbfs : null,
    });
  }
  return out;
}

/** A minute in which the channel carried nothing but digital zeros: muted, or no feed. */
export function isDigitalSilence(m: InputLevelMinute): boolean {
  return m.p90 <= DIGITAL_SILENCE_DBFS;
}

/**
 * A minute's loud frames (p90) at or above this read as someone talking. Measured, not
 * derived from the pause bar (the levels and the check against transcripts are in
 * docs/LIVE_AUDIO_CALIBRATION.md). p90 rather than the median, because a quiet speaker's
 * median falls well below this while their loud frames stay above it.
 */
export const SPEECH_P90_DBFS = -45;

/** A minute that sounds like someone talking. */
export function soundsLikeSpeech(m: InputLevelMinute): boolean {
  return m.p90 >= SPEECH_P90_DBFS;
}

/**
 * Whether any transcript segment overlapped the minute ending at `at`. Segments are
 * `[startedAt, endedAt]` epoch-ms spans; ones with no times (legacy) are ignored.
 */
export function transcriptActiveIn(
  at: number,
  spans: readonly { startedAt?: number; endedAt?: number }[],
  windowMs = 60_000,
): boolean {
  const from = at - windowMs;
  for (const s of spans) {
    if (s.startedAt === undefined) continue;
    const end = s.endedAt ?? s.startedAt;
    if (end >= from && s.startedAt <= at) return true;
  }
  return false;
}
