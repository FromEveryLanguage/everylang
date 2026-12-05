/**
 * TranslationBridge: Connects a LiveKit room to a Gemini Live API WebSocket
 * for real-time audio translation.
 *
 * Each bridge instance:
 * 1. Joins the LiveKit room as a bot participant (e.g., "translator-es")
 * 2. Subscribes to the organizer's audio track
 * 3. Pipes PCM audio frames to Gemini Live API via WebSocket
 * 4. Receives translated audio back and publishes it as a new track
 *
 * Both sides of the bridge drop connections, and each is defended differently:
 *
 * - **Gemini** periodically terminates the session (duration/context limits, routine
 *   resets). The bridge listens for the `goAway` warning and reconnects
 *   make-before-break — it opens a replacement socket while the old one is still
 *   serving audio, holds it ready until the speaker pauses, moves the input over, and
 *   lets the old socket finish speaking what it already heard (see "Session swaps"
 *   below). Unexpected closures fall back to a backoff reconnect. When the overlap fails (the old socket dies before the
 *   replacement finishes setup, e.g. a short `goAway` lead time), input frames are
 *   buffered during the gap and flushed into the fresh session on setup, so a swap
 *   costs a little latency on that segment rather than dropped words. The same buffer
 *   covers the setup latency when the socket is reopened after a silence suspend.
 * - **LiveKit** does full reconnects that silently rebuild remote track state, which
 *   twice left the bridge `active` but receiving no audio at all. The organizer
 *   subscription is therefore rebuildable (`Reconnected` re-drives it) and watched (a
 *   stall watchdog recovers a silent input whatever the cause).
 *
 * The whole lifecycle is reported via the injected `recordEvent` telemetry sink so we
 * can see how often sessions drop and how long any gap lasts.
 *
 * "Active but deaf" is the failure mode this file is shaped around. The incident
 * history and the reasoning behind each layer are in docs/live-audio-journal.md, the
 * dated record for live audio: put what a service taught us there, not in comments here.
 */

import {
  Room,
  RoomEvent,
  LocalAudioTrack,
  AudioSource,
  AudioFrame,
  DisconnectReason,
  TrackPublishOptions,
  TrackSource,
  RemoteTrackPublication,
  RemoteParticipant,
  RemoteAudioTrack,
  TrackKind,
  AudioStream,
  SimulateScenarioKind,
} from "@livekit/rtc-node";
// RemoteTrack is a type-only export (a union alias), so it must not be imported as a value —
// tsc accepts it either way, but ESM fails at runtime with "does not provide an export named".
import type { RemoteTrack } from "@livekit/rtc-node";
import WebSocket from "ws";
import { DEFAULT_SOURCE_LANGUAGE } from "../src/liveAudioConfig.ts";
import { DIGITAL_SILENCE_DBFS, type InputLevelMinute } from "../src/liveAudioLevels.ts";
import type { TranscriptSegmentLog } from "./transcript-log.ts";

export type BridgeStatus = "starting" | "active" | "error" | "closed";

/** The Gemini leg's state, derived for reporting (see health()). */
export type GeminiLegState = "ready" | "connecting" | "backoff" | "suspended" | "down";

/**
 * Composite health snapshot. `status` alone is a single word that has twice read
 * "active" through an outage; this is the honest version, surfaced by the status
 * endpoint so dashboards and the supervisor can see which leg is actually unwell.
 */
export interface BridgeHealth {
  status: BridgeStatus;
  gemini: GeminiLegState;
  /** Last time an organizer audio frame entered the bridge (0 = never). */
  lastInputFrameAt: number;
  /** Last time translated audio was published to LiveKit (0 = never). */
  lastOutputFrameAt: number;
  reconnects: number;
  /** Gap-buffer depth right now — current added latency in frames. */
  bufferedFrames: number;
  /**
   * The last Gemini close nobody asked for, cleared once a socket sets up again.
   * Non-null while the bridge is stuck retrying something Gemini keeps refusing.
   */
  lastGeminiError: GeminiError | null;
}

/** A Gemini socket closing when the bridge neither closed it nor was warned (goAway). */
export interface GeminiError {
  code: number;
  reason: string;
  at: number;
  kind: GeminiErrorKind;
}

/**
 * `billing` is the one Gemini failure retrying can't fix and a human must: on
 * 2026-10-25 the prepaid credits ran out mid-service, every connect was refused with
 * `1011 Your prepayment credits are depleted`, and French was silent for 27 minutes
 * before anyone noticed — by ear. It gets its own kind so /status can say so plainly.
 */
export type GeminiErrorKind = "billing" | "other";

export function classifyGeminiError(reason: string): GeminiErrorKind {
  return /credit|billing|prepay|quota|RESOURCE_EXHAUSTED/i.test(reason) ? "billing" : "other";
}

/** Records a telemetry event. Implemented in the server over the PostHog client. */
export type RecordEvent = (
  event: string,
  properties: Record<string, unknown>
) => void;

/**
 * What prompted a reconnect, for telemetry.
 *   - goaway/close: the Gemini session died and we're re-establishing it.
 *   - resume: the mic went from silence back to speech, so we're re-opening the
 *     socket we tore down to avoid paying to translate silence.
 */
export type ReconnectTrigger = "goaway" | "close" | "resume";

// Organizer audio arrives in 100ms frames, so a gap this long means the input is dead,
// not merely quiet. Recovery is attempted no more than once per stall window.
const INPUT_STALL_MS = 15_000;
const STALL_CHECK_INTERVAL_MS = 5_000;
// Reconcile is the watchdog's level-1 recovery; this is level 2. If this many
// consecutive stall windows pass with an apparently-live (unmuted, published) organizer
// mic and still no frames, reconcile isn't fixing it — tear the bridge down so demand
// (a listener re-requesting the language) recreates it from scratch, which is what the
// manual redeploy did in the 2026-07-12 outage. A muted or unpublished mic never
// escalates: that silence is expected, and recreating wouldn't (and shouldn't) end it.
const STALL_ESCALATE_AFTER = 3;

// Exponential-backoff bounds for failed Gemini reconnect attempts (mirrors the
// Proclaim service's convention; see docs/PROCLAIM_INTEGRATION.md).
const RECONNECT_BACKOFF = { initialMs: 1_000, maxMs: 30_000 };

// Three level bars, each of which has to sit in a particular gap between the levels a
// sound board actually sends: speech, the gaps between words, an open channel with
// nobody talking, and a muted channel (digital zero). Where each one has to sit, and
// what goes wrong on either side, is below. The measured levels these defaults were set
// from, and how to measure a new board, are in docs/LIVE_AUDIO_CALIBRATION.md; the
// tests pin each default against those measurements.
//
// The *voice* bar (per-bridge, `silenceThresholdDbfs`, env
// LIVE_AUDIO_SILENCE_THRESHOLD_DBFS) drives the suspend clock and the resume trigger:
// SILENCE_SUSPEND_MS with every frame below it suspends the Gemini session, and the
// first frame at or above it reopens one. It is also the feature's only switch. At
// SILENCE_GATING_OFF_DBFS every frame reads as voice, so the suspend clock can never
// elapse and the bridge is a plain always-on session — there is no second boolean to
// keep in sync with it, and no configuration in which some of the gating machinery is
// live and the rest isn't.
//
// SILENCE_THRESHOLD_DBFS is the level to use when you do want gating. It sits under
// open-room tone, so in practice only a muted channel suspends: a frame of 16-bit audio
// whose every sample is ±1 reads about -90, so anything below is digital zero or a
// near-silent frame with a stray bit or two. Room tone keeps the session open. That
// spends some money on empty rooms, but a bar inside room tone would suspend on a quiet
// room and resume on a cough, and one inside speech loses words, which is the worst
// failure this file has.
//
// SILENCE_FLOOR_DBFS (the *dead-air* floor) is the only thing the reconnect backlog's
// gap-collapse may drop. It sits under both quiet speech and the typical gap between
// words, at the top of open-room tone, so the collapse removes empty room and never a
// quiet word. It belongs to the reconnect buffer, not to gating, so it stays fixed
// however the voice bar is set.
export const SILENCE_THRESHOLD_DBFS = -90;
// Gating off. `frameRmsDbfs` bottoms out at -Infinity for pure digital silence, and
// the voice test is `>=`, so at this bar even a frame of zeroes counts as voice.
export const SILENCE_GATING_OFF_DBFS = -Infinity;
export const SILENCE_FLOOR_DBFS = -75;
const SILENCE_SUSPEND_MS = 30_000;
const SILENCE_CHECK_INTERVAL_MS = 5_000;

// Input frames are 100 ms (AudioStream `frameSizeMs`). When the Gemini socket is
// briefly unavailable — a reconnect gap where the old session closed before its
// replacement finished setup, or the setup latency right after a silence resume — we
// buffer input frames instead of dropping them, then flush them into the fresh
// session once it's ready. So a session swap costs a little added latency on that
// segment rather than clipped/lost words. Only frames that were never sent are
// buffered, so nothing is ever sent twice and the transcript is never duplicated.
// The buffer is bounded so a long outage can't grow it without limit; a short
// pre-roll of the frames just before speech resumes gives the new session onset.
const INPUT_FRAME_MS = 100;
const MAX_BUFFERED_FRAMES = Math.round(4_000 / INPUT_FRAME_MS);
// Pre-roll kept before the resume trigger, so an onset consonant that reads below
// the voice bar (and so doesn't itself trigger resume) is still carried into the
// fresh session by the flush rather than clipped.
const SILENCE_PREROLL_FRAMES = Math.round(500 / INPUT_FRAME_MS);

// Flushing the backlog into a fresh session leaves that segment running a little
// behind live, and Gemini processes input at ~1x, so the lag doesn't drain on its
// own. But dead air carries no words: we collapse runs of below-floor silence in the
// gap backlog beyond this many consecutive frames, keeping short pauses as
// utterance-boundary cues. Since speech has natural gaps, a swap that lands in a
// pause then costs almost no added latency, and the recovered lag is bounded by how
// much actual speech occurred during the gap. Only below-floor frames collapse, so a
// faint consonant is never dropped for latency (see SILENCE_FLOOR_DBFS).
const MAX_GAP_SILENCE_FRAMES = Math.round(300 / INPUT_FRAME_MS);

// A *pause*: at least PAUSE_FRAMES consecutive input frames below the pause bar.
// Session swaps wait for one (below). It has to sit between quiet speech and the usual
// gap between words: too high and a "pause" fires inside a word, and the swap costs that
// word; too low and the swap just waits for its deadline. The second is cheap and the
// first isn't, so the default errs low.
//
// Per deployment (env LIVE_AUDIO_PAUSE_DBFS), because it depends on the sound board.
// The once-a-minute level summary counts pauses at whatever bar is set, so the logs
// and /status show whether this feed has enough of them.
export const PAUSE_DBFS = -60;
export const PAUSE_FRAMES = Math.round(300 / INPUT_FRAME_MS);

// Session swaps. Gemini ends every translate session at ~10 minutes, with a goAway
// 50s ahead (every one of 48 in the Oct–Nov 2026 logs said exactly that). Until
// 2026-11 the bridge swapped the moment the replacement was ready and closed the old
// socket on the spot, and 47 of those 48 swaps left a 2.2–4.5s hole in the translated
// audio. live-audio/gemini-swap-probe.ts reproduced it offline and split it in two:
//
//   1. The old session speaks ~1.5s behind its input, so closing it at the swap threw
//      away the translation of the last words it heard. Fix: *drain*. Stop feeding it,
//      keep publishing what it still says, and close it when the replacement starts
//      speaking (or after MAX_DRAIN_MS).
//   2. A fresh session needs ~3s before its first audio, versus ~1.5s steady-state, so
//      even a perfect hand-off leaves ~1.5–2s of quiet. That can't be removed, only
//      placed: hold the ready replacement as a *standby* and move the input over at
//      the speaker's next pause (PAUSE_DBFS), where the extra quiet reads as a slightly
//      longer breath rather than a hole mid-sentence. Swapping mid-word also costs that
//      word outright (each session hears half of it), which a pause avoids.
//
// Session resumption was probed too and is *not* used: the translate model accepts a
// handle, but the resumed session spoke later (+3.8s) and re-translated words the old
// session had already said.
//
// The deadline leaves the old session time to drain before Gemini ends it.
const SWAP_DEADLINE_MARGIN_MS = 10_000;
const MAX_STANDBY_MS = 40_000;
const MAX_DRAIN_MS = 6_000;

// "Starts speaking" for ending a drain means *voiced* output. The translate model
// streams silent audio chunks too, and the first chunk a fresh session sends may be
// one of those: ending the drain on it would close the old session before its last
// words were out, which is the hole the drain exists to fill. The bar is the one the
// probe used to tell voiced chunks from silent ones.
const VOICED_OUTPUT_DBFS = -45;

// The primary bridge logs a summary of its input level once a minute, so the voice
// bar (LIVE_AUDIO_SILENCE_THRESHOLD_DBFS) and PAUSE_DBFS can be set from the levels
// the sound board actually sends.
const LEVEL_SUMMARY_MS = 60_000;

/**
 * RMS level of a PCM16 frame in dBFS (0 dBFS = a full-scale 32768 amplitude).
 * Returns -Infinity for pure digital silence. Used to decide whether the
 * organizer's mic is carrying speech or just room tone.
 */
export function frameRmsDbfs(data: Int16Array): number {
  if (data.length === 0) return -Infinity;
  let sumSquares = 0;
  for (let i = 0; i < data.length; i++) {
    const s = data[i];
    sumSquares += s * s;
  }
  const rms = Math.sqrt(sumSquares / data.length);
  if (rms === 0) return -Infinity;
  return 20 * Math.log10(rms / 32768);
}

/** Level of a base64 PCM16 chunk from Gemini, in dBFS (see frameRmsDbfs). */
export function base64PcmDbfs(base64: string): number {
  const buf = Buffer.from(base64, "base64");
  // Copied rather than viewed: a pooled Buffer's offset needn't be 2-byte aligned.
  const samples = new Int16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + (buf.byteLength & ~1)));
  return frameRmsDbfs(samples);
}

/**
 * Whether a PCM16 frame counts as silence at the given dBFS threshold. Defined
 * strictly (a low threshold) so real — even quiet — speech is never mistaken for
 * silence; only genuine room tone falls below it.
 */
export function isSilentFrame(
  data: Int16Array,
  thresholdDbfs: number = SILENCE_THRESHOLD_DBFS
): boolean {
  return frameRmsDbfs(data) < thresholdDbfs;
}

/**
 * A window of frame levels (dBFS as `frameRmsDbfs` gives them, in arrival order),
 * rounded to whole dBFS.
 *
 * Muted frames (digital zero, -Infinity) are counted in `mutedPct` and kept out of the
 * percentiles and `belowPausePct`, which describe the live audio only. Otherwise a
 * minute in which the channel opened or closed reads as quieter speech than anyone
 * spoke, and no bar can be set from it. A window with no live frame at all reports
 * DIGITAL_SILENCE_DBFS for every percentile, the value a muted minute has always had.
 *
 * `pauses` counts over every frame, muted ones included, because it answers what a
 * pause-timed swap sees, and a swap is happy to land in a muted stretch. The
 * percentiles can't show it: a feed can be 30% quiet frames and still never be quiet
 * for 300ms at a stretch.
 */
export function summarizeLevels(levels: number[], pauseDbfs: number = PAUSE_DBFS): {
  frames: number;
  mutedPct: number;
  p10: number;
  p50: number;
  p90: number;
  belowPausePct: number;
  pauses: number;
} {
  const live = levels.filter((d) => d !== -Infinity).map((d) => Math.max(d, DIGITAL_SILENCE_DBFS));
  const sorted = [...live].sort((a, b) => a - b);
  const at = (q: number) =>
    sorted.length
      ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))])
      : DIGITAL_SILENCE_DBFS;
  let run = 0;
  let pauses = 0;
  for (const d of levels) {
    if (d < pauseDbfs) {
      run++;
      if (run === PAUSE_FRAMES) pauses++; // count each quiet run once
    } else {
      run = 0;
    }
  }
  const below = live.filter((d) => d < pauseDbfs).length;
  return {
    frames: levels.length,
    mutedPct: levels.length ? Math.round((100 * (levels.length - live.length)) / levels.length) : 0,
    p10: at(0.1),
    p50: at(0.5),
    p90: at(0.9),
    belowPausePct: live.length ? Math.round((100 * below) / live.length) : 0,
    pauses,
  };
}

/**
 * Read the voice bar from its env value (`LIVE_AUDIO_SILENCE_THRESHOLD_DBFS`), in
 * dBFS. Unset — or anything non-finite, including a literal "-Infinity" — means
 * gating off, so the cost path is opted into by naming a level (e.g. `-30`) and
 * never arrives by accident. Note the sign: dBFS is negative below full scale, so
 * a *higher* bar gates more aggressively and `0` would treat all real speech as
 * silence. That's the opposite of off.
 */
export function parseSilenceThresholdDbfs(raw: string | undefined): number {
  if (raw == null || raw.trim() === "") return SILENCE_GATING_OFF_DBFS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : SILENCE_GATING_OFF_DBFS;
}

/**
 * Read the pause bar from its env value (`LIVE_AUDIO_PAUSE_DBFS`). Unset, or anything
 * that isn't a finite level, falls back to PAUSE_DBFS: a typo must not leave swaps
 * waiting on a bar no frame can cross.
 */
export function parsePauseDbfs(raw: string | undefined): number {
  if (raw == null || raw.trim() === "") return PAUSE_DBFS;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) ? parsed : PAUSE_DBFS;
}

/**
 * Parse the `timeLeft` from a Gemini `goAway` message into milliseconds. The wire
 * shape is unconfirmed for the translate model (the raw value is logged), so this
 * tolerates a protobuf Duration string ("10s", "10.5s"), a bare number of seconds,
 * or an expanded `{ seconds, nanos }` object. Returns null if it can't be parsed.
 */
export function parseGoAwayTimeLeftMs(raw: unknown): number | null {
  if (raw == null) return null;
  if (typeof raw === "number") return isFinite(raw) ? Math.round(raw * 1000) : null;
  if (typeof raw === "string") {
    const m = raw.trim().match(/^([\d.]+)\s*s?$/);
    return m ? Math.round(parseFloat(m[1]) * 1000) : null;
  }
  if (typeof raw === "object") {
    const o = raw as { seconds?: number | string; nanos?: number | string };
    const secs = o.seconds != null ? Number(o.seconds) : NaN;
    if (isNaN(secs)) return null;
    return Math.round(secs * 1000 + Number(o.nanos ?? 0) / 1e6);
  }
  return null;
}

/**
 * Equal-jitter exponential backoff: half the capped delay plus a random half, so
 * concurrent bridges don't reconnect in lockstep. Result is in [cap/2, cap] where
 * cap = min(maxMs, initialMs * 2^attempt).
 */
export function nextBackoffMs(
  attempt: number,
  opts: { initialMs: number; maxMs: number } = RECONNECT_BACKOFF
): number {
  const cap = Math.min(opts.maxMs, opts.initialMs * 2 ** Math.max(0, attempt));
  return Math.round(cap / 2 + Math.random() * (cap / 2));
}

/**
 * Minimal structural views of the LiveKit room objects the subscription decision
 * touches, so the decision can be unit-tested with tiny fakes (no live `Room`).
 */
export interface AudioPublicationLike {
  /** TrackKind in production; a predicate (`isAudio`) decides what counts as audio. */
  kind: unknown;
  /** Manually subscribe/unsubscribe (autoSubscribe is off on the bridge's room). */
  setSubscribed(subscribed: boolean): void;
}
export interface AudioParticipantLike {
  identity: string;
  trackPublications: Iterable<[string, AudioPublicationLike]>;
}

/**
 * One live route from a subscribed organizer track into the Gemini socket.
 *
 * A pipe exists so it can be *retired*. Before 2026-08-01 the bridge had no such handle:
 * when the organizer left the room it logged the departure and left the read loop running,
 * so the rejoin opened a second pipe alongside the first. Both then fed the same Gemini
 * session, at 2x real time, which Gemini can only emit at 1x — the translation fell a
 * second behind per second of speech and could never catch up. Each further rejoin added
 * another multiple. See docs/live-audio-journal.md.
 */
interface OrganizerPipe {
  /** Creation order. An id for logs and telemetry; carries no ordering semantics. */
  readonly seq: number;
  /**
   * The participant object this pipe's track was delivered on — the handle for "retire
   * the pipes belonging to *this* departure".
   *
   * Object identity, not `identity`: LiveKit reuses one identity string for every
   * broadcaster, so a rejoin arrives as a brand-new `RemoteParticipant` under the same
   * name. Matching on the string would let a late-delivered departure notice for the
   * participant that *left* retire the pipe the rejoin had already opened.
   */
  readonly owner: RemoteParticipant;
  /**
   * Retired. Set synchronously by `close()`, and checked in the read loop — this flag,
   * not `reader.cancel()`, is what actually stops frames reaching Gemini, so a cancel
   * that hangs, throws or is unimplemented costs at most one more frame.
   */
  closed: boolean;
  /** Idempotent teardown. Safe to call from any event, in any order, any number of times. */
  close(why: string): void;
}

/**
 * Subscribe to every organizer audio publication in the room *right now*. Returns how
 * many publications it acted on, which is the bridge's "am I actually wired up?" signal.
 *
 * This is a **reconcile**, not an event handler: it takes the room's current state and
 * drives it toward the desired state, and it is idempotent (`setSubscribed(true)` on an
 * already-subscribed publication is a no-op). Callers re-run it whenever the participant
 * list could have changed and never have to reason about *which* change happened.
 *
 * That shape is the fix for two production outages, both of which left the bridge
 * `active` but receiving no audio at all — "active but deaf", which nothing throws on
 * and nothing notices. Both were the same mistake: subscription was decided *once*, from
 * an event, and the decision then drifted from reality.
 *
 *   - Outage 1 (publish race): the organizer was in the room but published their mic a
 *     beat later, and the code that handled "organizer is here" took an early return
 *     before registering a listener for "organizer published something".
 *   - Outage 2 (full reconnect): LiveKit rebuilt the session, re-creating remote
 *     participants and their tracks as *new objects*. Per LiveKit's documented sequence a
 *     full reconnect emits `ParticipantConnected` for everyone already in the room — but
 *     **no `TrackPublished`** for their existing publications. So neither the startup
 *     enumeration nor the publish listener ever fired again, and the bridge streamed
 *     silence to Gemini for six minutes.
 *
 * Reconciling is convergent rather than event-exhaustive: being wrong about any single
 * event costs nothing so long as some later trigger re-runs this. Enumerating events
 * correctly is a game we have now lost twice; this stops playing it. (The frontend's
 * ListenViewer already worked this way — re-running subscription on participant changes —
 * which is exactly why attendees kept hearing the speaker while the bridges went deaf.)
 *
 * Kept pure (no `Room`, no LiveKit enums) so the timing cases are unit-testable.
 */
export function reconcileOrganizerAudio(params: {
  organizerIdentity: string;
  participants: Iterable<AudioParticipantLike>;
  isAudio: (pub: AudioPublicationLike) => boolean;
}): number {
  let subscribed = 0;
  for (const participant of params.participants) {
    if (participant.identity !== params.organizerIdentity) continue;
    for (const [, pub] of participant.trackPublications) {
      if (!params.isAudio(pub)) continue;
      pub.setSubscribed(true);
      subscribed++;
    }
  }
  return subscribed;
}

/**
 * Should the bridge try to recover a silent audio input?
 *
 * Organizer audio arrives on a fixed 100ms cadence, so its absence is unambiguous: if
 * we've received audio before but none for `stallMs`, the input is dead — whatever the
 * cause. The cooldown means a genuinely muted speaker yields one telemetry event rather
 * than a retry storm.
 *
 * `lastFrameAt === 0` (never received any audio) is *not* a stall: that's the startup
 * case, which the subscription wiring already covers, and firing here would fight it.
 */
export function shouldRecoverStalledInput(params: {
  now: number;
  lastFrameAt: number;
  lastRecoveryAt: number;
  stallMs: number;
}): boolean {
  const { now, lastFrameAt, lastRecoveryAt, stallMs } = params;
  if (lastFrameAt === 0) return false;
  if (now - lastFrameAt < stallMs) return false;
  return now - lastRecoveryAt >= stallMs;
}

export class TranslationBridge {
  private room: Room | null = null;
  private geminiWs: WebSocket | null = null;
  private audioSource: AudioSource | null = null;
  private localTrack: LocalAudioTrack | null = null;
  private publishedTrackSid: string = "";
  private framesSentToGemini: number = 0;
  private framesReceivedFromGemini: number = 0;

  public readonly targetLanguage: string;
  public readonly sessionId: string;
  public readonly identity: string;
  public status: BridgeStatus = "starting";
  public subscriberCount: number = 0;

  // Gemini Live API config
  private readonly geminiApiKey: string;
  private readonly geminiModel: string = "gemini-3.5-live-translate-preview";
  private readonly sampleRate: number = 24000; // Gemini outputs 24kHz
  private readonly inputSampleRate: number = 16000; // Gemini Live expects 16kHz input
  private readonly channels: number = 1;

  // LiveKit config
  private readonly livekitUrl: string;
  private readonly livekitApiKey: string;
  private readonly livekitApiSecret: string;

  // Whether the *current* (this.geminiWs) socket has finished setup and can take audio.
  private geminiSetupComplete: boolean = false;
  private organizerIdentity: string;
  private lastAudioFrameTime: number = 0;
  private captureChain: Promise<void> = Promise.resolve();

  // Silence gating. `suspended` means we've torn down the Gemini socket because the
  // mic has been silent (the LiveKit participant/track stay live). `lastVoiceAt` is
  // the last time a non-silent input frame arrived; the monitor suspends once it's
  // older than SILENCE_SUSPEND_MS, and the first non-silent frame resumes.
  private suspended: boolean = false;
  private lastVoiceAt: number = 0;
  private silenceTimer: ReturnType<typeof setInterval> | null = null;

  // Undelivered input frames awaiting a ready socket, flushed on setupComplete.
  // Only ever holds frames that were never sent, so flushing can't duplicate audio.
  private pendingFrames: Int16Array[] = [];
  // Consecutive silent frames currently at the tail of the gap backlog, used to
  // collapse dead air (see MAX_GAP_SILENCE_FRAMES).
  private bufferedSilenceRun: number = 0;

  // Teardown epoch. Incremented whenever the Gemini side is torn down (stop, room
  // failure, silence suspend), and captured by every socket's handlers when the
  // socket is wired. A handler whose epoch is stale — its socket belongs to a life
  // the bridge has already left — is dropped instead of acting, which closes the
  // whole "async callback fires in a state it wasn't written for" class (e.g. a
  // setupComplete racing a suspend and swapping a paid-for socket into a bridge
  // that believes it has none).
  private epoch: number = 0;

  // Reconnect state. `pendingWs` is a replacement socket being established (during
  // a make-before-break swap or a backoff retry); `reconnecting` guards against
  // launching two overlapping reconnects (e.g. goAway then the actual close).
  private pendingWs: WebSocket | null = null;
  private reconnecting: boolean = false;
  private reconnectCount: number = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionConnectedAt: number = 0;
  private framesDroppedWhileDown: number = 0;
  private lastGeminiError: GeminiError | null = null;
  // Sockets whose close is expected: ones the bridge closed itself (suspend, swap,
  // teardown, a stale setup) and ones Gemini warned about with a goAway. Their close
  // frames aren't errors, whatever code and reason Gemini puts on them.
  private expectedClose = new WeakSet<WebSocket>();

  // Session swaps (see "Session swaps" up top). A replacement socket moves through
  // three roles: `pendingWs` (setting up) → `standbyWs` (ready, waiting for a pause) →
  // `geminiWs` (taking input). The socket it replaced becomes `drainingWs`: no input,
  // but its remaining output is still published until the new one starts speaking.
  private standbyWs: WebSocket | null = null;
  private standbyTrigger: ReconnectTrigger = "goaway";
  private standbyReadyAt: number = 0;
  private standbyTimer: ReturnType<typeof setTimeout> | null = null;
  private drainingWs: WebSocket | null = null;
  private drainStartedAt: number = 0;
  private drainFrames: number = 0;
  // The replacement's silent chunks held back during a drain (see VOICED_OUTPUT_DBFS).
  private drainSilentSkipped: number = 0;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  // When the current session's goAway says it will be cut off (0 = no goAway yet).
  private goAwayDeadlineAt: number = 0;
  // Consecutive input frames below the pause bar.
  private quietFrames: number = 0;
  // Input levels since the last summary (primary bridge only).
  private levelWindow: number[] = [];
  private levelWindowStartedAt: number = 0;

  // Organizer-audio liveness. The bridge's defining failure mode is going deaf while
  // staying `active` (see docs/live-audio-journal.md), so the input side is
  // continuously reconciled and watched. `pipes` dedupes piping (TrackSubscribed can be
  // delivered redundantly) and is the handle used to *retire* a pipe; it is cleared when
  // a track's stream ends, so a re-subscribed track pipes again. `lastOrganizerFrameAt`
  // is the liveness signal (0 = no organizer audio has ever arrived).
  private pipes: Map<RemoteTrack, OrganizerPipe> = new Map();
  // Monotonic pipe id, for correlating the piped/closed telemetry of one pipe across a
  // log. Deliberately *not* an ordering guard: which pipe a room event may retire is
  // decided by the participant object it names (see `OrganizerPipe.owner`), because a
  // sequence number can't distinguish a departure that arrived late from one that
  // arrived on time.
  private pipeSeq: number = 0;
  private lastOrganizerFrameAt: number = 0;
  private lastStallRecoveryAt: number = 0;
  private stallWatchdog: ReturnType<typeof setInterval> | null = null;
  // Stall windows in a row where reconcile didn't bring frames back (see
  // STALL_ESCALATE_AFTER). Reset whenever frames arrive or the mic reads muted.
  private consecutiveStallRecoveries: number = 0;

  // Persists finalized transcript segments into the shared Yjs doc.
  private readonly transcript: TranscriptSegmentLog | null;
  // Whether this bridge also writes the *spoken*-language transcript, via Gemini
  // input transcription. Only the primary bridge does, so the same source text isn't
  // appended once per running language.
  private readonly writesSourceTranscript: boolean;
  // The language the speaker is speaking (BCP-47), which is the code that transcript
  // is filed under. Gemini detects the spoken language itself — nothing in the setup
  // message names it — so this is purely how we *label* what comes back. Getting it
  // wrong doesn't degrade the translation, it files a Spanish transcript under `en`.
  private readonly sourceLanguage: string;
  // Telemetry sink (PostHog, injected by the server). Null in tests / when unset.
  private readonly recordEvent: RecordEvent | null;
  // The voice bar, in dBFS — the cost path's only knob. At SILENCE_GATING_OFF_DBFS
  // (the default) every frame reads as voice, so the bridge never suspends and is a
  // plain always-on session. The goaway/reconnect buffering is independent of this
  // and always active.
  private readonly silenceThresholdDbfs: number;

  /** Below this for PAUSE_FRAMES is a pause between words (see PAUSE_DBFS). */
  private readonly pauseDbfs: number;

  /** Where the once-a-minute level summary goes besides the log (the session doc, for /status). */
  private readonly onInputLevel: ((entry: InputLevelMinute) => void) | null;

  constructor(
    sessionId: string,
    targetLanguage: string,
    organizerIdentity: string,
    config: {
      geminiApiKey: string;
      livekitUrl: string;
      livekitApiKey: string;
      livekitApiSecret: string;
      transcript?: TranscriptSegmentLog | null;
      writesSourceTranscript?: boolean;
      sourceLanguage?: string;
      recordEvent?: RecordEvent | null;
      silenceThresholdDbfs?: number;
      pauseDbfs?: number;
      onInputLevel?: ((entry: InputLevelMinute) => void) | null;
    }
  ) {
    this.sessionId = sessionId;
    this.targetLanguage = targetLanguage;
    this.organizerIdentity = organizerIdentity;
    this.identity = `translator-${targetLanguage}`;
    this.geminiApiKey = config.geminiApiKey;
    this.livekitUrl = config.livekitUrl;
    this.livekitApiKey = config.livekitApiKey;
    this.livekitApiSecret = config.livekitApiSecret;
    this.transcript = config.transcript ?? null;
    this.writesSourceTranscript = config.writesSourceTranscript ?? false;
    this.sourceLanguage = config.sourceLanguage ?? DEFAULT_SOURCE_LANGUAGE;
    this.recordEvent = config.recordEvent ?? null;
    this.silenceThresholdDbfs = config.silenceThresholdDbfs ?? SILENCE_GATING_OFF_DBFS;
    this.pauseDbfs = config.pauseDbfs ?? PAUSE_DBFS;
    this.onInputLevel = config.onInputLevel ?? null;
  }

  /**
   * The Gemini leg's current state, derived from the connection fields rather than
   * stored — so it can't drift from them. Reporting only; no behavior reads this.
   */
  private geminiLegState(): GeminiLegState {
    if (this.suspended) return "suspended";
    if (this.geminiWs && this.geminiSetupComplete) return "ready";
    if (this.pendingWs) return "connecting";
    if (this.reconnectTimer) return "backoff";
    return "down";
  }

  /** Composite health snapshot for the status endpoint / supervisor / dashboards. */
  health(): BridgeHealth {
    return {
      status: this.status,
      gemini: this.geminiLegState(),
      lastInputFrameAt: this.lastOrganizerFrameAt,
      lastOutputFrameAt: this.lastAudioFrameTime,
      reconnects: this.reconnectCount,
      bufferedFrames: this.pendingFrames.length,
      lastGeminiError: this.lastGeminiError,
    };
  }

  /** Emit a telemetry event tagged with this bridge's language and identity. */
  private record(event: string, properties: Record<string, unknown> = {}): void {
    if (!this.recordEvent) return;
    console.log(`[TranslationBridge:${this.targetLanguage}] telemetry: ${event}`, properties);
    this.recordEvent(event, {
      targetLanguage: this.targetLanguage,
      identity: this.identity,
      ...properties,
    });
  }

  async start(): Promise<void> {
    console.log(
      `[TranslationBridge:${this.targetLanguage}] Starting bridge for session ${this.sessionId} (telemetry: ${this.recordEvent ? 'enabled' : 'DISABLED'})`
    );

    try {
      // 1. Generate token and join LiveKit room
      await this.joinLiveKitRoom();

      // 2. Connect to Gemini Live API
      await this.connectGemini();

      // 3. Subscribe to organizer's audio and wire up the pipeline
      await this.subscribeToOrganizer();

      this.status = "active";
      // Start the silence clock now so an organizer who joins but never speaks
      // still suspends after the grace window rather than immediately. Unconditional:
      // the monitor itself no-ops when the voice bar is off.
      this.lastVoiceAt = Date.now();
      this.startSilenceMonitor();
      console.log(
        `[TranslationBridge:${this.targetLanguage}] Bridge is active`
      );
    } catch (error) {
      console.error(
        `[TranslationBridge:${this.targetLanguage}] Failed to start:`,
        error
      );
      this.status = "error";
      throw error;
    }
  }

  /**
   * Force a LiveKit reconnection scenario on this bridge's room. **Testing only.**
   *
   * A full reconnect is what caused the 2026-07-12 outage, and it is not something you can
   * wait for: it's the SDK's escalation when a resume fails, triggered by server-side
   * events, not by elapsed time. Without this, verifying the fix means running a service and
   * hoping. With it, the check takes seconds and can be repeated.
   *
   * This is also the only way to test the fix against the *real* SDK rather than against our
   * model of it — the e2e fakes encode our reading of LiveKit's documented reconnect
   * sequence, and this is what confirms that reading is right.
   */
  async simulateScenario(kind: SimulateScenarioKind): Promise<void> {
    if (!this.room) throw new Error("Bridge is not connected to a room");
    console.warn(
      `[TranslationBridge:${this.targetLanguage}] Simulating LiveKit scenario ${SimulateScenarioKind[kind] ?? kind}`
    );
    this.record("livekit_scenario_simulated", {
      scenario: SimulateScenarioKind[kind] ?? String(kind),
    });
    await this.room.simulateScenario(kind);
  }

  /**
   * Act as if Gemini had just sent a goAway. **Testing only.** Gemini sends one ~9
   * minutes into each session, so without this, checking the swap means talking for
   * nine minutes and watching. The old session isn't actually ending, so everything
   * after the warning (standby, waiting for a pause, the drain) runs for real.
   */
  simulateGoAway(timeLeftMs: number = 50_000): void {
    if (!this.geminiWs || !this.geminiSetupComplete) throw new Error("No active Gemini session");
    console.warn(`[TranslationBridge:${this.targetLanguage}] Simulating Gemini goAway (timeLeft ${timeLeftMs}ms)`);
    this.record("gemini_goaway_simulated", { timeLeftMs });
    this.processServerContent({ goAway: { timeLeft: `${timeLeftMs / 1000}s` } });
  }

  async stop(): Promise<void> {
    console.log(
      `[TranslationBridge:${this.targetLanguage}] Stopping bridge`
    );
    this.status = "closed";

    // Stop the silence monitor so it can't suspend/resume after teardown.
    if (this.silenceTimer) {
      clearInterval(this.silenceTimer);
      this.silenceTimer = null;
    }
    if (this.stallWatchdog) {
      clearInterval(this.stallWatchdog);
      this.stallWatchdog = null;
    }
    // Status is already "closed", so each close() short-circuits its reconcile.
    this.closePipes("stop");

    this.teardownGeminiSide();

    if (this.room) {
      await this.room.disconnect();
      this.room = null;
    }

    this.audioSource = null;
    this.localTrack = null;
    this.suspended = false;
  }

  /**
   * Close the Gemini side completely: the active socket, any pending replacement, any
   * scheduled retry, and the gap buffer. Used by stop() and by failure paths (room
   * disconnect, watchdog escalation) where the bridge is done but must not leave a
   * paid-for socket behind. The sockets' close handlers see a non-active status (or
   * suspended) and won't reconnect.
   */
  private teardownGeminiSide(): void {
    this.epoch++;
    this.reconnecting = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pendingWs) {
      this.closeSocket(this.pendingWs);
      this.pendingWs = null;
    }
    this.dropStandby();
    this.endDrain("teardown");
    this.goAwayDeadlineAt = 0;
    if (this.geminiWs) {
      this.closeSocket(this.geminiWs);
      this.geminiWs = null;
    }
    this.geminiSetupComplete = false;
    this.pendingFrames = [];
    this.bufferedSilenceRun = 0;
  }

  private async joinLiveKitRoom(): Promise<void> {
    // Generate a token for the bot participant using the server SDK
    const { AccessToken } = await import("livekit-server-sdk");

    const at = new AccessToken(this.livekitApiKey, this.livekitApiSecret, {
      identity: this.identity,
      name: `Translator (${this.targetLanguage.toUpperCase()})`,
    });

    at.addGrant({
      roomJoin: true,
      room: this.sessionId,
      canPublish: true,
      canSubscribe: true,
    });

    const token = await at.toJwt();

    // Create and connect to the room
    this.room = new Room();

    this.room.on(RoomEvent.Disconnected, (reason: DisconnectReason) => {
      console.log(
        `[TranslationBridge:${this.targetLanguage}] Disconnected from room (reason: ${DisconnectReason[reason] ?? reason})`
      );
      this.record("livekit_disconnected", { reason: DisconnectReason[reason] ?? String(reason) });
      // stop() disconnects the room deliberately, with status already "closed" — done.
      if (this.status === "closed") return;
      // Any other disconnect (duplicate identity, LiveKit server restart, connectivity
      // loss past the SDK's resume) is a failure. "error" marks the bridge recreatable —
      // ensureBridge treats it as stale, and listeners re-request the language when they
      // see the translator gone. Drop the Gemini side too, so the bridge can't linger as
      // a zombie holding a paid-for session that no audio will ever reach.
      this.status = "error";
      this.closePipes("room_disconnected");
      this.teardownGeminiSide();
    });

    this.room.on(RoomEvent.Reconnecting, () => {
      console.log(`[TranslationBridge:${this.targetLanguage}] LiveKit reconnecting`);
      this.record("livekit_reconnecting");
    });

    // A *full* reconnect (the 2026-07-12 outage) rebuilds session state: remote
    // participants and their tracks come back as new objects and the old AudioStream
    // ends. Recovery is not handled here — it falls out of the reconcile triggers wired
    // in subscribeToOrganizer, which is the point of that shape.
    this.room.on(RoomEvent.Reconnected, () => {
      console.log(`[TranslationBridge:${this.targetLanguage}] LiveKit reconnected`);
      this.record("livekit_reconnected");
    });

    // The organizer's track going away must *end its pipe*, not merely be logged. Until
    // 2026-08-01 these two handlers only logged, and the read loop for an unsubscribed
    // track stayed alive: silent while the organizer was gone, then feeding Gemini again
    // alongside the rejoin's new pipe. See OrganizerPipe.
    this.room.on(
      RoomEvent.TrackUnsubscribed,
      (track: RemoteTrack, _pub: RemoteTrackPublication, participant: RemoteParticipant) => {
        if (participant.identity !== this.organizerIdentity) return;
        console.log(
          `[TranslationBridge:${this.targetLanguage}] Organizer audio track unsubscribed`
        );
        this.record("livekit_organizer_track_unsubscribed", { pipes: this.pipes.size });
        // By identity, not wholesale: if this event arrives late, after a rejoin has
        // already opened a pipe for a different track, only the named one may close.
        this.pipes.get(track)?.close("track_unsubscribed");
      }
    );

    this.room.on(
      RoomEvent.TrackSubscriptionFailed,
      (trackSid: string, participant: RemoteParticipant, reason?: string) => {
        console.error(
          `[TranslationBridge:${this.targetLanguage}] Track subscription failed (sid: ${trackSid}, participant: ${participant.identity}): ${reason ?? "unknown"}`
        );
        this.record("livekit_track_subscription_failed", {
          trackSid,
          participantIdentity: participant.identity,
          reason: reason ?? "unknown",
        });
      }
    );

    this.room.on(RoomEvent.ParticipantDisconnected, (participant: RemoteParticipant) => {
      if (participant.identity !== this.organizerIdentity) return;
      console.log(`[TranslationBridge:${this.targetLanguage}] Organizer left the room`);
      this.record("livekit_organizer_disconnected", { pipes: this.pipes.size });
      // Scoped to the pipes *this participant object* opened. There is no track argument
      // on this event, but there is a participant, and that is the precise thing: their
      // audio is gone, nobody else's is.
      //
      // Closing by identity instead — or closing everything — is wrong in the one case
      // that matters, because LiveKit does not guarantee the leave beats the rejoin. When
      // it doesn't, an identity-wide close retires the pipe the rejoin just opened, and
      // nothing brings it back: the SDK deletes `remoteParticipants` *by identity* before
      // emitting this event, so the rejoined participant is already out of the room's map
      // and reconcile has nothing to re-subscribe. The bridge then sits `active` and deaf,
      // which is the failure mode this whole file exists to prevent.
      const closed = this.closePipes("organizer_disconnected", { owner: participant });
      // A matching close() reconciles on its way out. If nothing matched, converge anyway
      // — reconcile is idempotent, and a departure is exactly when the room changed shape.
      if (closed === 0) this.reconcile("organizer_disconnected");
    });

    await this.room.connect(this.livekitUrl, token, {
      autoSubscribe: false,
      dynacast: false,
    });

    console.log(
      `[TranslationBridge:${this.targetLanguage}] Joined room as ${this.identity}`
    );

    // Create an AudioSource to publish translated audio
    // Gemini outputs 24kHz mono PCM
    this.audioSource = new AudioSource(this.sampleRate, this.channels);
    this.localTrack = LocalAudioTrack.createAudioTrack(
      `translated-audio-${this.targetLanguage}`,
      this.audioSource
    );

    const publishOptions = new TrackPublishOptions();
    publishOptions.source = TrackSource.SOURCE_MICROPHONE;

    await this.room.localParticipant!.publishTrack(
      this.localTrack,
      publishOptions
    );

    // Save published track SID for transcription
    const pubs = this.room.localParticipant!.trackPublications;
    for (const [, pub] of pubs) {
      if (pub.track === this.localTrack) {
        this.publishedTrackSid = pub.sid || "";
        break;
      }
    }

    console.log(
      `[TranslationBridge:${this.targetLanguage}] Published translated audio track (sid: ${this.publishedTrackSid || 'pending'})`
    );
  }

  private geminiWsUrl(): string {
    return `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${this.geminiApiKey}`;
  }

  /** Open the initial Gemini socket and resolve once its setup completes. */
  private async connectGemini(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.geminiWsUrl());
      this.geminiWs = ws;
      this.wireGeminiSocket(ws, { role: "initial", onInitialError: reject });

      const checkSetup = setInterval(() => {
        if (this.geminiSetupComplete) {
          clearInterval(checkSetup);
          resolve();
        }
      }, 100);

      setTimeout(() => {
        if (!this.geminiSetupComplete) {
          clearInterval(checkSetup);
          reject(new Error("Gemini setup timeout"));
        }
      }, 15000);
    });
  }

  /**
   * Attach handlers to a Gemini socket. Used for both the initial connection and
   * reconnect replacements, so their behavior never diverges. A "pending"
   * replacement is swapped in as the active socket once its setup completes
   * (make-before-break); content messages from any socket that isn't the current
   * `this.geminiWs` are ignored.
   */
  private wireGeminiSocket(
    ws: WebSocket,
    opts: {
      role: "initial" | "pending";
      trigger?: ReconnectTrigger;
      attempt?: number;
      onInitialError?: (err: Error) => void;
    }
  ): void {
    let openedAt = 0;
    let ready = false;
    // The life of the bridge this socket belongs to; see the epoch field.
    const wiredEpoch = this.epoch;

    ws.on("open", () => {
      openedAt = Date.now();
      console.log(
        `[TranslationBridge:${this.targetLanguage}] Gemini WebSocket open (${opts.role})`
      );
      this.sendGeminiSetup(ws);
    });

    ws.on("message", (data: WebSocket.Data) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(data.toString());
      } catch (error) {
        console.error(
          `[TranslationBridge:${this.targetLanguage}] Error parsing Gemini message:`,
          error
        );
        return;
      }

      if (!ready) {
        console.log(
          `[TranslationBridge:${this.targetLanguage}] Gemini message (pre-setup, ${opts.role}):`,
          JSON.stringify(message).slice(0, 500)
        );
      }

      if (message.setupComplete) {
        // The bridge may have moved on while this socket was setting up — suspended
        // for silence, stopped, or failed with its room. Swapping in then would strand
        // an open, paid-for socket in a bridge that believes it has none. (status
        // "starting" is fine: that's the initial socket completing during start().)
        if (
          wiredEpoch !== this.epoch ||
          this.suspended ||
          this.status === "closed" ||
          this.status === "error"
        ) {
          console.log(
            `[TranslationBridge:${this.targetLanguage}] Dropping stale setupComplete (${opts.role})`
          );
          this.record("gemini_stale_socket_dropped", { role: opts.role, trigger: opts.trigger });
          this.closeSocket(ws);
          return;
        }
        ready = true;
        this.onSocketReady(ws, opts.role, openedAt ? Date.now() - openedAt : 0, opts.trigger);
        return;
      }

      // A retired socket still finishing its last words: publish them, nothing else.
      if (ws === this.drainingWs) {
        this.handleContent(message, { draining: true });
        return;
      }
      // Otherwise only the active socket's content drives audio/transcript output.
      // (A standby has had no input, so it has nothing to say yet.)
      if (ws !== this.geminiWs) return;
      this.processServerContent(message);
    });

    ws.on("error", (error) => {
      console.error(
        `[TranslationBridge:${this.targetLanguage}] Gemini WebSocket error (${opts.role}):`,
        error
      );
      if (opts.role === "initial" && !ready) {
        opts.onInitialError?.(error instanceof Error ? error : new Error(String(error)));
      }
    });

    ws.on("close", (code: number, reason: Buffer) => {
      const reasonStr = reason.toString();
      const wasActive = ws === this.geminiWs;
      const wasPending = ws === this.pendingWs;
      console.log(
        `[TranslationBridge:${this.targetLanguage}] Gemini WebSocket closed (${opts.role})`,
        { code, reason: reasonStr, wasActive, wasPending }
      );
      this.record("gemini_session_closed", {
        code,
        reason: reasonStr,
        role: opts.role,
        wasActive,
        wasPending,
        socketLifetimeMs: openedAt ? Date.now() - openedAt : 0,
        framesSent: this.framesSentToGemini,
        framesReceived: this.framesReceivedFromGemini,
        totalReconnects: this.reconnectCount,
      });
      if (!this.expectedClose.has(ws)) {
        this.lastGeminiError = { code, reason: reasonStr, at: Date.now(), kind: classifyGeminiError(reasonStr) };
      }
      // A draining socket ending is the normal end of a drain, whoever closed it.
      if (ws === this.drainingWs) {
        this.endDrain("closed");
        return;
      }

      if (opts.role === "initial" && !ready) {
        opts.onInitialError?.(
          new Error(`Gemini WebSocket closed before setup: code=${code} reason=${reasonStr}`)
        );
        return;
      }

      // While suspended for silence we deliberately closed the socket and nulled
      // `geminiWs`; the resume path reopens it. Don't treat that as a session drop.
      if (this.status !== "active" || this.suspended) return;

      if (wasActive) {
        // The live session died (with or without a goAway). If a replacement is
        // already ready, it takes over now: the pause never came in time. Otherwise
        // stop sending audio to the dead socket and reconnect (no-op if a goAway
        // replacement is already in flight).
        this.geminiSetupComplete = false;
        if (this.standbyWs) {
          this.promoteStandby("old_closed");
          return;
        }
        this.beginReconnect("close");
      } else if (wasPending || ws === this.standbyWs) {
        // A replacement died before it could take over — retry with backoff,
        // keeping `reconnecting` set so we don't also start a parallel attempt.
        if (ws === this.standbyWs) this.dropStandby();
        this.pendingWs = null;
        const attempt = (opts.attempt ?? 0) + 1;
        const trigger = opts.trigger ?? "close";
        const backoffMs = nextBackoffMs(attempt);
        this.record("gemini_reconnect_retry", { trigger, attempt, backoffMs });
        this.reconnectTimer = setTimeout(() => this.openReplacement(trigger, attempt), backoffMs);
      }
      // A stale socket we already swapped away from: nothing to do.
    });
  }

  /** Promote a socket to active once its setup completes. */
  private onSocketReady(
    ws: WebSocket,
    role: "initial" | "pending",
    setupLatencyMs: number,
    trigger?: ReconnectTrigger
  ): void {
    this.sessionConnectedAt = Date.now();
    this.geminiSetupComplete = true;
    this.lastGeminiError = null;

    if (role === "pending") {
      this.pendingWs = null;
      this.record("gemini_session_setup_complete", {
        isReconnect: true,
        trigger,
        totalReconnects: this.reconnectCount,
        setupLatencyMs,
      });
      // The old session is still serving and Gemini said how long it has left: hold
      // the replacement until the speaker pauses, or until the deadline.
      const old = this.geminiWs;
      const waitMs = Math.min(
        MAX_STANDBY_MS,
        this.goAwayDeadlineAt - SWAP_DEADLINE_MARGIN_MS - Date.now()
      );
      if (
        trigger === "goaway" &&
        old &&
        old !== ws &&
        old.readyState === WebSocket.OPEN &&
        this.goAwayDeadlineAt > 0 &&
        waitMs > 0
      ) {
        this.standbyWs = ws;
        this.standbyTrigger = trigger;
        this.standbyReadyAt = Date.now();
        this.standbyTimer = setTimeout(() => this.promoteStandby("deadline"), waitMs);
        console.log(
          `[TranslationBridge:${this.targetLanguage}] Replacement ready (${setupLatencyMs}ms) — holding for a pause, at most ${waitMs}ms`
        );
        return;
      }
      this.swapIn(ws, trigger ?? "close", "immediate");
      return;
    } else {
      console.log(
        `[TranslationBridge:${this.targetLanguage}] Gemini setup complete`
      );
      this.record("gemini_session_setup_complete", {
        isReconnect: false,
        totalReconnects: 0,
        setupLatencyMs,
      });
    }

    this.flushPendingFrames();
  }

  /**
   * Move the input to `ws` and retire the current socket into a drain. `how` says what
   * set the moment: a pause, the deadline, the old socket dying, or (for close/resume
   * reconnects, where nothing is left to wait for) immediately.
   */
  private swapIn(
    ws: WebSocket,
    trigger: ReconnectTrigger,
    how: "pause" | "deadline" | "old_closed" | "immediate"
  ): void {
    const old = this.geminiWs;
    this.geminiWs = ws;
    this.geminiSetupComplete = true;
    this.reconnecting = false;
    this.reconnectCount++;
    this.goAwayDeadlineAt = 0;
    if (old && old !== ws) this.beginDrain(old);
    const waitedMs = how === "immediate" ? 0 : Date.now() - this.standbyReadyAt;
    console.log(
      `[TranslationBridge:${this.targetLanguage}] Gemini swapped in (trigger=${trigger}, at=${how}, waited=${waitedMs}ms, draining=${!!this.drainingWs}, total=${this.reconnectCount})`
    );
    this.record("gemini_swapped", { trigger, at: how, waitedMs, totalReconnects: this.reconnectCount });
    this.flushPendingFrames();
  }

  /** Swap the ready standby in now. */
  private promoteStandby(how: "pause" | "deadline" | "old_closed"): void {
    const ws = this.standbyWs;
    if (!ws) return;
    const readyAt = this.standbyReadyAt;
    const trigger = this.standbyTrigger;
    this.dropStandby({ close: false });
    if (ws.readyState !== WebSocket.OPEN) {
      // Died while waiting without its close event reaching us yet; start over.
      this.reconnecting = false;
      this.beginReconnect(trigger);
      return;
    }
    this.standbyReadyAt = readyAt;
    this.sessionConnectedAt = readyAt;
    this.swapIn(ws, trigger, how);
  }

  /** Forget the standby (closing it unless it's about to be promoted). */
  private dropStandby(opts: { close: boolean } = { close: true }): void {
    if (this.standbyTimer) {
      clearTimeout(this.standbyTimer);
      this.standbyTimer = null;
    }
    const ws = this.standbyWs;
    this.standbyWs = null;
    if (ws && opts.close) this.closeSocket(ws);
  }

  /** Stop feeding `old` but keep publishing what it still says (see "Session swaps"). */
  private beginDrain(old: WebSocket): void {
    if (this.drainingWs) this.endDrain("superseded");
    if (old.readyState !== WebSocket.OPEN) return;
    // Tell it the input has ended, so it finishes the utterance it's in rather than
    // waiting for more. Harmless if the model ignores it.
    try {
      old.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
    } catch {
      // closing; the drain ends on its close event
    }
    this.drainingWs = old;
    this.drainStartedAt = Date.now();
    this.drainFrames = 0;
    this.drainSilentSkipped = 0;
    this.drainTimer = setTimeout(() => this.endDrain("timeout"), MAX_DRAIN_MS);
  }

  /** Close the draining socket, if any, and report how much its drain recovered. */
  private endDrain(reason: "replacement_audio" | "timeout" | "closed" | "superseded" | "teardown"): void {
    const ws = this.drainingWs;
    if (!ws) return;
    this.drainingWs = null;
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    this.closeSocket(ws);
    const drainMs = Date.now() - this.drainStartedAt;
    console.log(
      `[TranslationBridge:${this.targetLanguage}] Drain ended (${reason}) after ${drainMs}ms, ${this.drainFrames} audio chunks from the old session, ${this.drainSilentSkipped} silent chunks from the new one held back`
    );
    this.record("gemini_drain_ended", {
      reason,
      drainMs,
      audioChunks: this.drainFrames,
      replacementSilentChunks: this.drainSilentSkipped,
    });
  }

  /** Close a socket on purpose, so its close event isn't reported as a Gemini error. */
  private closeSocket(ws: WebSocket): void {
    this.expectedClose.add(ws);
    try {
      ws.close();
    } catch {
      // already closing
    }
  }

  /** Start a reconnect unless one is already in flight. */
  private beginReconnect(trigger: ReconnectTrigger): void {
    if (this.reconnecting || this.status !== "active") return;
    this.reconnecting = true;
    this.openReplacement(trigger, 0);
  }

  /** Open a replacement socket; it swaps in once its setup completes. */
  private openReplacement(trigger: ReconnectTrigger, attempt: number): void {
    this.reconnectTimer = null;
    if (this.status !== "active" || this.suspended) {
      this.reconnecting = false;
      return;
    }
    console.log(
      `[TranslationBridge:${this.targetLanguage}] Opening replacement Gemini socket (trigger=${trigger}, attempt=${attempt})`
    );
    this.record("gemini_reconnect_attempt", { trigger, attempt });
    const ws = new WebSocket(this.geminiWsUrl());
    this.pendingWs = ws;
    this.wireGeminiSocket(ws, { role: "pending", trigger, attempt });
  }

  /**
   * Periodically suspend the Gemini socket after a long silence. Resumption is
   * driven per-frame (the first non-silent frame reopens the socket), but this
   * timer also catches the case where the mic is muted and no frames arrive at
   * all — then `lastVoiceAt` simply stops advancing and the window elapses.
   *
   * That muted-mic path is why an off voice bar is checked here and not left to
   * fall out of the per-frame test: with no frames at all there is nothing to read
   * as voice, so the clock would elapse on a bridge that is meant never to suspend.
   * This is the one place the switch is read; everywhere else the bar is just a bar.
   */
  private startSilenceMonitor(): void {
    if (this.silenceTimer) return;
    if (this.silenceThresholdDbfs === SILENCE_GATING_OFF_DBFS) return;
    this.silenceTimer = setInterval(() => {
      if (this.status !== "active" || this.suspended) return;
      if (this.lastVoiceAt && Date.now() - this.lastVoiceAt > SILENCE_SUSPEND_MS) {
        this.suspendForSilence();
      }
    }, SILENCE_CHECK_INTERVAL_MS);
    // Don't keep the process alive solely for the silence monitor.
    this.silenceTimer.unref?.();
  }

  /**
   * Tear down the Gemini socket after a sustained silence. The LiveKit room and the
   * published translated track are left untouched, so subscribers stay connected —
   * the translated audio just goes quiet until we resume. Any in-flight reconnect is
   * cancelled: there's nothing to reconnect to while we're intentionally down.
   */
  private suspendForSilence(): void {
    if (this.suspended) return;
    const silentMs = this.lastVoiceAt ? Date.now() - this.lastVoiceAt : null;
    console.log(
      `[TranslationBridge:${this.targetLanguage}] Suspending Gemini after ${silentMs}ms of silence`
    );
    // Set suspended before closing so the socket's close handler treats this as an
    // intentional teardown rather than a session drop to reconnect from. The shared
    // teardown also drops any stale gap buffer (from here we only keep a short
    // silence pre-roll) and bumps the epoch, so an in-flight setupComplete from
    // before the suspend can't swap a socket back in.
    this.suspended = true;
    this.teardownGeminiSide();

    this.record("gemini_suspended_silence", {
      silentMs,
      framesSent: this.framesSentToGemini,
      framesReceived: this.framesReceivedFromGemini,
    });
  }

  /**
   * Reopen the Gemini socket on the first sign of speech after a silence suspend.
   * Reuses the make-before-break reconnect path (trigger "resume"); frames that
   * arrive before the replacement finishes setup are counted as dropped, so the
   * first word after silence may be clipped by the socket setup latency.
   */
  private resumeFromSilence(): void {
    if (!this.suspended) return;
    const silentMs = this.lastVoiceAt ? Date.now() - this.lastVoiceAt : null;
    console.log(
      `[TranslationBridge:${this.targetLanguage}] Voice detected — resuming Gemini after ${silentMs}ms of silence`
    );
    this.suspended = false;
    this.record("gemini_resumed_voice", { silentMs });
    this.beginReconnect("resume");
  }

  private sendGeminiSetup(ws: WebSocket): void {
    const setupMessage = {
      setup: {
        model: `models/${this.geminiModel}`,
        outputAudioTranscription: {},
        // Only the primary bridge transcribes the source audio, so the spoken-language
        // transcript is produced once regardless of how many languages run. There is no
        // source-language field to set here: Gemini Live Translate detects the input
        // language itself, which is what makes a non-English speaker work at all.
        ...(this.writesSourceTranscript ? { inputAudioTranscription: {} } : {}),
        generationConfig: {
          responseModalities: ["AUDIO"],
          translationConfig: {
            targetLanguageCode: this.targetLanguage,
            echoTargetLanguage: true,
          },
        },
        realtimeInputConfig: {
          automaticActivityDetection: {
            disabled: false,
          },
        },
      },
    };

    // One line: pretty-printed, this was ~25 lines per socket and a quarter of the log.
    console.log(
      `[TranslationBridge:${this.targetLanguage}] Sending Gemini setup: ${JSON.stringify(setupMessage)}`
    );

    ws.send(JSON.stringify(setupMessage));
  }

  /** Handle a content message from the active Gemini socket. */
  private processServerContent(message: Record<string, unknown>): void {
    // goAway: the server warns before terminating. Reconnect now (make-before-break)
    // so the replacement is ready before this socket actually closes.
    const goAway = (message.goAway ?? message.go_away) as
      | { timeLeft?: unknown; time_left?: unknown }
      | undefined;
    if (goAway) {
      const raw = goAway.timeLeft ?? goAway.time_left;
      const timeLeftMs = parseGoAwayTimeLeftMs(raw);
      const sessionAgeMs = this.sessionConnectedAt ? Date.now() - this.sessionConnectedAt : null;
      console.log(`[TranslationBridge:${this.targetLanguage}] Gemini goAway received`, {
        raw,
        timeLeftMs,
        sessionAgeMs,
      });
      this.record("gemini_goaway", {
        timeLeftRaw: typeof raw === "string" ? raw : JSON.stringify(raw ?? null),
        timeLeftMs,
        sessionAgeMs,
      });
      // Gemini said this socket is ending, so its close won't be an error.
      if (this.geminiWs) this.expectedClose.add(this.geminiWs);
      // Unknown lead time → no waiting for a pause; swap as soon as the replacement is up.
      this.goAwayDeadlineAt = timeLeftMs != null ? Date.now() + timeLeftMs : 0;
      this.beginReconnect("goaway");
      return;
    }

    // sessionResumptionUpdate arrives about once a second and is deliberately unused
    // (see "Session swaps" above for why); it used to be logged each time, ~20k a month.

    this.handleContent(message);
  }

  /**
   * Publish audio and transcript from a content message: the active socket's, or
   * (`draining`) the retired one's last words.
   */
  private handleContent(message: Record<string, unknown>, opts: { draining?: boolean } = {}): void {
    const serverContent = (message as { serverContent?: { modelTurn?: { parts?: Array<{ inlineData?: { data?: string } }> }; outputTranscription?: { text?: string }; inputTranscription?: { text?: string } } }).serverContent;
    const parts = serverContent?.modelTurn?.parts;

    if (parts?.length) {
      for (const part of parts) {
        if (part.inlineData?.data) {
          this.framesReceivedFromGemini++;
          if (this.framesReceivedFromGemini <= 3 || this.framesReceivedFromGemini % 100 === 0) {
            console.log(
              `[TranslationBridge:${this.targetLanguage}] Received audio frame #${this.framesReceivedFromGemini} from Gemini (${part.inlineData.data.length} bytes base64)`
            );
          }
          if (opts.draining) {
            this.drainFrames++;
          } else if (this.drainingWs) {
            // The replacement, while the old session is still finishing. Its silence
            // would only be spliced between the old session's last words, so hold it
            // back; its first voiced chunk ends the drain (see VOICED_OUTPUT_DBFS).
            if (base64PcmDbfs(part.inlineData.data) < VOICED_OUTPUT_DBFS) {
              this.drainSilentSkipped++;
              continue;
            }
            this.endDrain("replacement_audio");
          }
          // Queue frame for sequential capture (avoid promise pile-up)
          this.queueAudioFrame(part.inlineData.data);
        }
      }
    }

    // Transcription (target language): Gemini Live Translate streams a continuous
    // flow of deltas with no turnComplete, so persist each delta straight into the
    // shared Yjs transcript, which is the single source of truth for viewers.
    if (serverContent?.outputTranscription?.text) {
      this.transcript?.append(this.targetLanguage, serverContent.outputTranscription.text);
    }

    // Input transcription (the spoken language) — only on the primary bridge.
    if (this.writesSourceTranscript && serverContent?.inputTranscription?.text) {
      this.transcript?.append(this.sourceLanguage, serverContent.inputTranscription.text);
    }
  }

  /**
   * Replay input frames buffered while the socket was down into the freshly-ready
   * session, then report any that overflowed the buffer (genuine loss). Called from
   * onSocketReady, so `this.geminiWs` is the new active socket. Because only never-
   * sent frames are buffered, this never re-sends audio — the transcript can't double.
   */
  private flushPendingFrames(): void {
    const frames = this.pendingFrames;
    this.pendingFrames = [];
    this.bufferedSilenceRun = 0;

    if (frames.length > 0) {
      const bufferedMs = frames.length * INPUT_FRAME_MS;
      console.log(
        `[TranslationBridge:${this.targetLanguage}] Flushing ${frames.length} buffered input frames (${bufferedMs}ms) into the fresh session`
      );
      for (const f of frames) this.sendFrameData(f);
      this.record("gemini_input_flushed", { frames: frames.length, bufferedMs });
    }

    if (this.framesDroppedWhileDown > 0) {
      console.log(
        `[TranslationBridge:${this.targetLanguage}] Dropped ${this.framesDroppedWhileDown} input audio frames (buffer overflow) while reconnecting`
      );
      this.record("gemini_input_dropped", { frames: this.framesDroppedWhileDown });
      this.framesDroppedWhileDown = 0;
    }
  }

  /**
   * Queue an audio frame for sequential capture.
   * Chains each captureFrame call to avoid promise pile-up.
   */
  private queueAudioFrame(base64Audio: string): void {
    this.captureChain = this.captureChain.then(() =>
      this.publishTranslatedAudio(base64Audio)
    );
  }

  private async publishTranslatedAudio(base64Audio: string): Promise<void> {
    if (!this.audioSource || this.status === "closed") return;

    try {
      const pcmBuffer = Buffer.from(base64Audio, "base64");
      const int16 = new Int16Array(
        pcmBuffer.buffer,
        pcmBuffer.byteOffset,
        pcmBuffer.byteLength / 2
      );

      const frame = new AudioFrame(int16, this.sampleRate, this.channels, int16.length);
      await this.audioSource.captureFrame(frame);

      const now = Date.now();
      if (this.lastAudioFrameTime && now - this.lastAudioFrameTime > 2000) {
        const gapMs = now - this.lastAudioFrameTime;
        console.log(
          `[TranslationBridge:${this.targetLanguage}] Audio resumed after ${gapMs}ms gap (frame #${this.framesReceivedFromGemini})`
        );
        // The user-visible "hang" duration — the headline metric for this work.
        this.record("gemini_audio_gap", { gapMs });
      }
      this.lastAudioFrameTime = now;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("InvalidState") || msg.includes("closed")) {
        console.warn(
          `[TranslationBridge:${this.targetLanguage}] AudioSource closed — stopping capture`
        );
        this.audioSource = null;
      } else {
        console.error(
          `[TranslationBridge:${this.targetLanguage}] Error capturing audio frame:`,
          error
        );
      }
    }
  }

  private async subscribeToOrganizer(): Promise<void> {
    if (!this.room) return;
    const room = this.room;

    // autoSubscribe is off, so we drive subscription ourselves — but we do it by
    // *reconciling* against the room's current state, never by trusting a single event.
    // Every trigger below runs the same idempotent reconcile; none of them is individually
    // load-bearing. That's deliberate: the two outages this bridge has had were both a
    // missing event (a late publish, then a full reconnect that re-creates participants
    // without re-emitting TrackPublished), and enumerating events correctly is a game we
    // kept losing. Missing one trigger here costs nothing as long as another still fires.
    room.on(RoomEvent.ParticipantConnected, () => this.reconcile("participant_connected"));
    room.on(RoomEvent.TrackPublished, () => this.reconcile("track_published"));
    room.on(RoomEvent.Reconnected, () => this.reconcile("reconnected"));

    // Piping is separate from subscribing: a track can be delivered to us more than once,
    // and must reach Gemini exactly once. The dedupe is cleared when a stream ends, so a
    // track that comes back after a reconnect pipes again.
    room.on(
      RoomEvent.TrackSubscribed,
      (track: RemoteAudioTrack, pub: RemoteTrackPublication, participant: RemoteParticipant) => {
        if (participant.identity !== this.organizerIdentity) return;
        if (pub.kind !== TrackKind.KIND_AUDIO) return;
        if (this.pipes.has(track)) return;
        this.pipeTrackToGemini(track, participant);
      }
    );

    this.reconcile("start");
    this.startStallWatchdog();
  }

  /**
   * Drive the room's subscriptions toward "we are subscribed to the organizer's audio".
   * Safe to call at any time, from any trigger, as often as we like.
   */
  private reconcile(trigger: string): void {
    if (!this.room || this.status === "closed" || this.status === "error") return;
    const subscribed = reconcileOrganizerAudio({
      organizerIdentity: this.organizerIdentity,
      participants: this.room.remoteParticipants.values(),
      isAudio: (pub) => pub.kind === TrackKind.KIND_AUDIO,
    });
    this.record("organizer_audio_reconciled", { trigger, publications: subscribed });
  }

  /**
   * Watch for a silent input. This is the layer that doesn't need to know *why* the
   * audio stopped — the previous outage's trigger was one nobody had enumerated, and
   * the next one's won't be either. Fires only once per stall window, so a genuinely
   * muted speaker produces one event rather than a retry storm.
   */
  private startStallWatchdog(): void {
    if (this.stallWatchdog) return;
    this.stallWatchdog = setInterval(() => {
      if (this.status !== "active") return;
      const now = Date.now();
      // Frames since the last recovery mean it worked — the escalation clock resets.
      if (this.lastOrganizerFrameAt > this.lastStallRecoveryAt) {
        this.consecutiveStallRecoveries = 0;
      }
      if (
        !shouldRecoverStalledInput({
          now,
          lastFrameAt: this.lastOrganizerFrameAt,
          lastRecoveryAt: this.lastStallRecoveryAt,
          stallMs: INPUT_STALL_MS,
        })
      ) {
        return;
      }
      this.lastStallRecoveryAt = now;
      const stalledMs = now - this.lastOrganizerFrameAt;

      // Level 2: reconcile has had its chances and frames never came back. Only when
      // the organizer's mic *looks* live — a muted/unpublished mic is expected silence,
      // and recreating the bridge wouldn't end it (just churn a Gemini session).
      if (this.organizerHasUnmutedAudio()) {
        this.consecutiveStallRecoveries++;
        if (this.consecutiveStallRecoveries >= STALL_ESCALATE_AFTER) {
          console.error(
            `[TranslationBridge:${this.targetLanguage}] No organizer audio for ${stalledMs}ms after ${this.consecutiveStallRecoveries} reconcile attempts — tearing down for recreation`
          );
          this.record("organizer_audio_unrecoverable", {
            stalledMs,
            recoveries: this.consecutiveStallRecoveries,
          });
          // stop() leaves the room, so listeners see the translator vanish and
          // re-request the language, which recreates the bridge from scratch.
          void this.stop();
          return;
        }
      } else {
        this.consecutiveStallRecoveries = 0;
      }

      console.warn(
        `[TranslationBridge:${this.targetLanguage}] No organizer audio for ${stalledMs}ms — reconciling subscription (pipes=${this.pipes.size})`
      );
      this.record("organizer_audio_stalled", { stalledMs, pipes: this.pipes.size });
      this.reconcile("stall");
    }, STALL_CHECK_INTERVAL_MS);
    // Don't hold the process open on this timer alone.
    this.stallWatchdog.unref?.();
  }

  /**
   * Does the organizer currently have an audio publication that isn't muted? Frames
   * should be flowing from such a mic, so their sustained absence marks the input
   * pipe as broken rather than merely quiet. `muted` can be undefined on some SDK
   * paths; treat unknown as live so a broken pipe is never mistaken for a muted mic.
   */
  private organizerHasUnmutedAudio(): boolean {
    if (!this.room) return false;
    for (const participant of this.room.remoteParticipants.values()) {
      if (participant.identity !== this.organizerIdentity) continue;
      for (const [, pub] of participant.trackPublications) {
        if (pub.kind !== TrackKind.KIND_AUDIO) continue;
        if (pub.muted !== true) return true;
      }
    }
    return false;
  }

  /**
   * Retire pipes: all of them by default, or narrowed to those belonging to `owner`, and
   * never `keep`. Returns how many it closed — nonzero from the supersede path means the
   * room handed us a second pipe without any event we recognized as the first one ending.
   */
  private closePipes(
    why: string,
    opts: { owner?: RemoteParticipant; keep?: RemoteTrack } = {}
  ): number {
    let closed = 0;
    // Snapshot: close() mutates the map.
    for (const [track, pipe] of [...this.pipes]) {
      if (track === opts.keep) continue;
      if (opts.owner && pipe.owner !== opts.owner) continue;
      pipe.close(why);
      closed++;
    }
    return closed;
  }

  private pipeTrackToGemini(track: RemoteAudioTrack, owner: RemoteParticipant): void {
    // A bridge past its life doesn't open pipes. LiveKit events are FFI-queued, so one can
    // land during stop()'s `await room.disconnect()` or after a fatal Disconnected — and a
    // pipe created then is unreachable by every teardown path that already ran, leaving a
    // live native AudioStream and a read loop on a bridge the supervisor has discarded.
    // Same guard, same reason, as reconcile().
    if (this.status === "closed" || this.status === "error") return;

    // **At most one pipe feeds Gemini at a time.** One 100ms stream is 10 frames/sec; two
    // concurrent pipes are 20, and Gemini can only emit at 1x, so the translation falls a
    // second behind per second of speech with no way to catch up (2026-08-01: the
    // organizer's rejoin opened a second pipe and the lag grew for 11 minutes).
    //
    // The room events that *should* end the old pipe are handled in joinLiveKitRoom, but
    // this line is the one that does not depend on getting the event vocabulary right —
    // the same reason reconcile exists. All organizer audio is the same microphone, so a
    // newly subscribed track always supersedes whatever came before it.
    const superseded = this.closePipes("superseded", { keep: track });
    if (superseded > 0) {
      // Reaching here means an unsubscribe/disconnect we didn't see. Not fatal (the pipe
      // is closed now), but it is the signal that the event wiring below missed a case.
      console.warn(
        `[TranslationBridge:${this.targetLanguage}] Superseded ${superseded} orphaned organizer pipe(s) — a teardown event was missed`
      );
      this.record("organizer_audio_pipe_superseded", { count: superseded });
    }

    const seq = ++this.pipeSeq;

    const audioStream = new AudioStream(track, {
      sampleRate: this.inputSampleRate,
      numChannels: this.channels,
      frameSizeMs: 100,
    });

    // Process frames as they arrive via ReadableStream reader
    const reader = audioStream.getReader();

    // The stream *ending* is an event, not an exit. A bare `break` here is what made the
    // 2026-07-12 outage silent: LiveKit's full reconnect ended this stream, the loop fell
    // out, and nothing logged it. Forget the track so that if it comes back we pipe it
    // again, then reconcile in case the replacement is already sitting in the room.
    const pipe: OrganizerPipe = {
      seq,
      owner,
      closed: false,
      close: (why: string) => {
        if (pipe.closed) return;
        pipe.closed = true;
        // Only forget the track if this pipe is still the registered one: a newer pipe
        // over the same track object must not be unregistered by an older one's teardown.
        if (this.pipes.get(track) === pipe) this.pipes.delete(track);
        console.log(
          `[TranslationBridge:${this.targetLanguage}] Pipe closed (${why}) — seq=${seq}, pipes=${this.pipes.size}`
        );
        this.record("organizer_audio_pipe_closed", { why, seq, pipes: this.pipes.size });
        // Best-effort: ends the read loop with done=true on a real AudioStream, and frees
        // the FFI stream rather than waiting for GC. `closed` above already made the pipe
        // harmless, so every failure mode here is tolerable and none may propagate.
        try {
          const cancelled = reader.cancel?.(why);
          if (cancelled && typeof cancelled.catch === "function") {
            cancelled.catch(() => {});
          }
        } catch {
          // A reader that refuses to cancel is exactly the case `closed` covers.
        }
        // A superseding pipe is already live — reconciling would only churn subscriptions.
        if (why !== "superseded") this.reconcile(why);
      },
    };
    this.pipes.set(track, pipe);

    console.log(
      `[TranslationBridge:${this.targetLanguage}] Subscribed to organizer audio track, piping to Gemini (seq=${seq}, pipes=${this.pipes.size})`
    );
    this.record("organizer_audio_piped", { seq, pipes: this.pipes.size });

    const readLoop = async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return;
        // Re-checked every frame rather than trusted to cancel(): a retired pipe must not
        // reach Gemini even if its stream keeps yielding.
        if (pipe.closed) return;
        this.sendAudioToGemini(value);
      }
    };

    readLoop()
      .then(() => {
        // Retired first, then the stream ended — i.e. our own cancel() landing. Expected.
        if (pipe.closed) return;
        console.warn(
          `[TranslationBridge:${this.targetLanguage}] Organizer audio stream ended (seq=${seq})`
        );
        this.record("organizer_audio_stream_ended", { seq });
        pipe.close("stream_ended");
      })
      .catch((err: Error) => {
        // Ditto: cancel() rejects the in-flight read on some ReadableStream implementations.
        if (pipe.closed) return;
        console.error(
          `[TranslationBridge:${this.targetLanguage}] Audio stream error:`,
          err
        );
        this.record("organizer_audio_stream_error", { message: err.message, seq });
        pipe.close("stream_error");
      });
  }

  private sendAudioToGemini(frame: AudioFrame): void {
    // Liveness is stamped where organizer audio *enters* the bridge, before the Gemini
    // check below: a stalled Gemini socket is a different failure with its own recovery,
    // and conflating them would have the watchdog papering over the wrong pipe. Stamp on
    // every organizer frame (silence included) — the input pipe being alive is the point,
    // independent of whether this frame is voice.
    this.lastOrganizerFrameAt = Date.now();

    // Silence gating. `isVoice` (strict bar) drives the suspend clock and resume; the
    // raw level is passed on so the gap-collapse can tell a faint consonant (kept)
    // from genuine dead air (droppable).
    const dbfs = frameRmsDbfs(frame.data);
    this.noteInputLevel(dbfs);
    // A ready standby takes over once the input has been quiet for PAUSE_FRAMES. The
    // count runs whether or not a standby is waiting, so one that becomes ready in the
    // middle of a pause takes over on the next quiet frame. Either way the frame that
    // triggers it is quiet, and it goes to the new session.
    this.quietFrames = dbfs < this.pauseDbfs ? this.quietFrames + 1 : 0;
    if (this.standbyWs && this.quietFrames >= PAUSE_FRAMES) this.promoteStandby("pause");
    const isVoice = dbfs >= this.silenceThresholdDbfs;
    if (isVoice) {
      this.lastVoiceAt = Date.now();
      if (this.suspended) this.resumeFromSilence();
    }

    // Still suspended → a quiet frame with no session to feed. Keep only a short
    // rolling pre-roll (so the resume flush carries the speech onset into the fresh
    // session) and send nothing — the whole point is not to pay Gemini for silence.
    if (this.suspended) {
      this.bufferFrame(frame.data, { preroll: true, dbfs });
      return;
    }

    const canSend =
      !!this.geminiWs &&
      this.geminiWs.readyState === WebSocket.OPEN &&
      this.geminiSetupComplete;

    if (canSend) {
      this.sendFrameData(frame.data);
    } else {
      // Socket down but we're meant to be live (a reconnect gap, or the setup latency
      // right after a silence resume). Buffer instead of dropping so the words aren't
      // lost — they're flushed into the fresh session on setupComplete.
      this.bufferFrame(frame.data, { preroll: false, dbfs });
    }
  }

  /**
   * Accumulate input levels and, once a minute, log their spread (primary bridge only:
   * every bridge hears the same input). This is the data for choosing the voice bar.
   */
  private noteInputLevel(dbfs: number): void {
    if (!this.writesSourceTranscript) return;
    const now = Date.now();
    if (!this.levelWindowStartedAt) this.levelWindowStartedAt = now;
    this.levelWindow.push(dbfs); // muted frames stay -Infinity; summarizeLevels sets them apart
    if (now - this.levelWindowStartedAt < LEVEL_SUMMARY_MS) return;
    const summary = summarizeLevels(this.levelWindow, this.pauseDbfs);
    this.levelWindow = [];
    this.levelWindowStartedAt = now;
    console.log(
      `[TranslationBridge:${this.targetLanguage}] Input level, last minute: p10=${summary.p10} p50=${summary.p50} p90=${summary.p90} dBFS; below pause bar ${summary.belowPausePct}%, ${summary.pauses} pauses; muted ${summary.mutedPct}%`
    );
    this.record("input_level_summary", summary);
    try {
      this.onInputLevel?.({
        at: now,
        ...summary,
        pauseDbfs: this.pauseDbfs,
        voiceDbfs: Number.isFinite(this.silenceThresholdDbfs) ? this.silenceThresholdDbfs : null,
      });
    } catch (e) {
      // A display aid must never take down the audio path that calls it.
      console.warn(`[TranslationBridge:${this.targetLanguage}] Publishing input level failed:`, e);
    }
  }

  /**
   * Hold an undelivered input frame for later flush. `preroll` marks the intentional
   * rolling window kept during silence (bounded tightly, evictions expected);
   * otherwise it's a live gap (bounded loosely, and an eviction is genuine lost
   * speech worth counting). In a gap we collapse long runs of *below-floor* dead air
   * so the flushed backlog — and thus the catch-up latency — is mostly speech, while
   * anything above the floor (including faint consonants) is always kept. Frames are
   * copied because the AudioStream reuses the backing buffer between reads.
   */
  private bufferFrame(int16: Int16Array, opts: { preroll: boolean; dbfs: number }): void {
    if (!opts.preroll) {
      if (opts.dbfs < SILENCE_FLOOR_DBFS) {
        if (this.bufferedSilenceRun >= MAX_GAP_SILENCE_FRAMES) return; // drop dead air
        this.bufferedSilenceRun++;
      } else {
        this.bufferedSilenceRun = 0;
      }
    }

    const cap = opts.preroll ? SILENCE_PREROLL_FRAMES : MAX_BUFFERED_FRAMES;
    this.pendingFrames.push(new Int16Array(int16));
    while (this.pendingFrames.length > cap) {
      this.pendingFrames.shift();
      if (!opts.preroll) this.framesDroppedWhileDown++;
    }
  }

  /** Serialize and send one PCM16 frame to the active Gemini socket. */
  private sendFrameData(int16Data: Int16Array): void {
    if (!this.geminiWs || this.geminiWs.readyState !== WebSocket.OPEN) return;
    try {
      const buffer = Buffer.from(int16Data.buffer, int16Data.byteOffset, int16Data.byteLength);
      const base64 = buffer.toString("base64");

      this.framesSentToGemini++;
      if (this.framesSentToGemini <= 3 || this.framesSentToGemini % 500 === 0) {
        console.log(
          `[TranslationBridge:${this.targetLanguage}] Sent audio frame #${this.framesSentToGemini} to Gemini (${base64.length} bytes base64, ${int16Data.length} samples, pipes=${this.pipes.size})`
        );
      }

      const message = {
        realtimeInput: {
          audio: {
            mimeType: `audio/pcm;rate=${this.inputSampleRate}`,
            data: base64,
          },
        },
      };

      this.geminiWs.send(JSON.stringify(message));
    } catch (error) {
      console.error(
        `[TranslationBridge:${this.targetLanguage}] Error sending audio to Gemini:`,
        error
      );
    }
  }
}
