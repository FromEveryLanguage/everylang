import { describe, expect, it } from "vitest";

import {
  PAUSE_DBFS,
  frameRmsDbfs,
  summarizeLevels,
  isSilentFrame,
  nextBackoffMs,
  parseGoAwayTimeLeftMs,
  parsePauseDbfs,
  parseSilenceThresholdDbfs,
  SILENCE_FLOOR_DBFS,
  SILENCE_GATING_OFF_DBFS,
  SILENCE_THRESHOLD_DBFS,
  reconcileOrganizerAudio,
  shouldRecoverStalledInput,
  type AudioParticipantLike,
  type AudioPublicationLike,
} from "./translation-bridge.ts";
import { DIGITAL_SILENCE_DBFS, isDigitalSilence } from "../src/liveAudioLevels.ts";

// Build a PCM16 frame of a constant-amplitude tone (square wave), so its RMS equals
// the amplitude and the expected dBFS is 20*log10(amp/32768) exactly.
function toneFrame(amplitude: number, length = 1600): Int16Array {
  const data = new Int16Array(length);
  for (let i = 0; i < length; i++) data[i] = i % 2 === 0 ? amplitude : -amplitude;
  return data;
}

/** A frame whose RMS is `dbfs` (to the nearest whole sample amplitude). */
function atDbfs(dbfs: number): Int16Array {
  return toneFrame(Math.round(32768 * 10 ** (dbfs / 20)));
}

// Silence gating: we stop paying Gemini to translate a silent mic. These pure
// helpers decide whether an input frame is speech or room tone; the suspend/resume
// socket plumbing built on top of them is not unit-tested (same as reconnect).
describe("frameRmsDbfs", () => {
  it("is -Infinity for digital silence (all zeros or empty)", () => {
    expect(frameRmsDbfs(new Int16Array(0))).toBe(-Infinity);
    expect(frameRmsDbfs(new Int16Array(1600))).toBe(-Infinity);
  });

  it("is ~0 dBFS for a full-scale tone", () => {
    expect(frameRmsDbfs(toneFrame(32768))).toBeCloseTo(0, 1);
  });

  it("drops ~6 dB per halving of amplitude", () => {
    expect(frameRmsDbfs(toneFrame(16384))).toBeCloseTo(-6.02, 1);
    expect(frameRmsDbfs(toneFrame(8192))).toBeCloseTo(-12.04, 1);
  });
});

describe("isSilentFrame", () => {
  it("calls a muted channel silent at the gating bar", () => {
    // What the board sends with its channel muted: exact zeros.
    expect(isSilentFrame(new Int16Array(1600))).toBe(true);
  });

  it("keeps the quietest open-channel room tone on record above the gating bar", () => {
    // -86 dBFS, the lowest live p10 in the 2026-11 logs: an open channel must never
    // suspend, or a quiet room would cycle the session on every cough.
    expect(isSilentFrame(atDbfs(-86))).toBe(false);
  });

  it("honors an explicit threshold", () => {
    const frame = toneFrame(2048); // ~-24 dBFS
    expect(isSilentFrame(frame, -20)).toBe(true);
    expect(isSilentFrame(frame, -30)).toBe(false);
  });

  it("calls nothing silent at the off bar, including digital silence", () => {
    // The bar doubles as the feature's switch, so this is the property the whole
    // "no separate flag" simplification rests on: at -Infinity even an all-zeros
    // frame (which reads -Infinity dBFS) must come out non-silent.
    expect(isSilentFrame(new Int16Array(1600), SILENCE_GATING_OFF_DBFS)).toBe(false);
    expect(isSilentFrame(toneFrame(64), SILENCE_GATING_OFF_DBFS)).toBe(false);
  });
});

// The env knob. dBFS is negative below full scale, so the direction is easy to get
// backwards: 0 is not "off", it's the most aggressive gate possible (everything but a
// clipping-loud frame reads as silence). Off has to be its own value, and the default.
describe("parseSilenceThresholdDbfs", () => {
  it("defaults to off when unset or blank", () => {
    expect(parseSilenceThresholdDbfs(undefined)).toBe(SILENCE_GATING_OFF_DBFS);
    expect(parseSilenceThresholdDbfs("")).toBe(SILENCE_GATING_OFF_DBFS);
    expect(parseSilenceThresholdDbfs("   ")).toBe(SILENCE_GATING_OFF_DBFS);
  });

  it("reads a finite level, so gating is opted into by naming one", () => {
    expect(parseSilenceThresholdDbfs("-30")).toBe(-30);
    expect(parseSilenceThresholdDbfs(" -42.5 ")).toBe(-42.5);
    expect(parseSilenceThresholdDbfs(String(SILENCE_THRESHOLD_DBFS))).toBe(SILENCE_THRESHOLD_DBFS);
  });

  it("falls back to off rather than gating on a value it can't read", () => {
    // A typo'd env var must not silently start suspending sessions mid-talk.
    expect(parseSilenceThresholdDbfs("loud")).toBe(SILENCE_GATING_OFF_DBFS);
    expect(parseSilenceThresholdDbfs("-Infinity")).toBe(SILENCE_GATING_OFF_DBFS);
  });
});

// The levels the defaults were set from (docs/LIVE_AUDIO_CALIBRATION.md, "Where the
// defaults came from"). Each bar has to sit in the right gap between them; these pin
// the ordering so a later retune can't put one back inside speech.
const MEASURED = {
  quietSpeech: -52, // median frame of a quiet talking minute (5th percentile)
  wordGap: -73, // typical p10 of a talking minute
  openRoomFloor: -86, // lowest live p10, channel open
};

describe("silence thresholds", () => {
  it("only gates below the quietest live level ever measured", () => {
    expect(SILENCE_THRESHOLD_DBFS).toBeLessThan(MEASURED.openRoomFloor);
  });

  it("puts the pause bar between quiet speech and the gap between words", () => {
    expect(PAUSE_DBFS).toBeLessThan(MEASURED.quietSpeech);
    expect(PAUSE_DBFS).toBeGreaterThan(MEASURED.wordGap);
  });

  it("never lets the gap-collapse drop a frame of speech", () => {
    // The collapse drops only frames below the floor; quiet speech is far above it.
    expect(SILENCE_FLOOR_DBFS).toBeLessThan(MEASURED.quietSpeech);
    expect(frameRmsDbfs(atDbfs(MEASURED.quietSpeech))).toBeGreaterThan(SILENCE_FLOOR_DBFS);
  });

  it("does collapse open-room dead air", () => {
    expect(frameRmsDbfs(atDbfs(MEASURED.openRoomFloor))).toBeLessThan(SILENCE_FLOOR_DBFS);
  });
});

describe("parsePauseDbfs", () => {
  it("defaults when unset, blank or unreadable", () => {
    expect(parsePauseDbfs(undefined)).toBe(PAUSE_DBFS);
    expect(parsePauseDbfs(" ")).toBe(PAUSE_DBFS);
    expect(parsePauseDbfs("quiet")).toBe(PAUSE_DBFS);
    expect(parsePauseDbfs("-Infinity")).toBe(PAUSE_DBFS);
  });

  it("reads a level", () => {
    expect(parsePauseDbfs(" -55 ")).toBe(-55);
  });
});

// The Gemini Live session is periodically terminated; the bridge reconnects with
// backoff and reads the goAway `timeLeft` to reconnect proactively. These pure
// helpers back that logic and are the testable seams (the socket plumbing is not).
describe("parseGoAwayTimeLeftMs", () => {
  it("parses protobuf Duration strings (seconds)", () => {
    expect(parseGoAwayTimeLeftMs("10s")).toBe(10_000);
    expect(parseGoAwayTimeLeftMs("10.5s")).toBe(10_500);
    expect(parseGoAwayTimeLeftMs(" 2s ")).toBe(2_000);
  });

  it("parses a bare numeric string as seconds", () => {
    expect(parseGoAwayTimeLeftMs("10")).toBe(10_000);
  });

  it("parses a number as seconds", () => {
    expect(parseGoAwayTimeLeftMs(7)).toBe(7_000);
  });

  it("parses an expanded { seconds, nanos } Duration object", () => {
    expect(parseGoAwayTimeLeftMs({ seconds: 8 })).toBe(8_000);
    expect(parseGoAwayTimeLeftMs({ seconds: "8", nanos: 500_000_000 })).toBe(8_500);
  });

  it("returns null for missing or unparseable values", () => {
    expect(parseGoAwayTimeLeftMs(null)).toBeNull();
    expect(parseGoAwayTimeLeftMs(undefined)).toBeNull();
    expect(parseGoAwayTimeLeftMs("soon")).toBeNull();
    expect(parseGoAwayTimeLeftMs({})).toBeNull();
  });
});

describe("nextBackoffMs", () => {
  const opts = { initialMs: 1_000, maxMs: 30_000 };

  it("returns a value in [cap/2, cap] (equal jitter) for the first attempt", () => {
    for (let i = 0; i < 50; i++) {
      const ms = nextBackoffMs(0, opts);
      expect(ms).toBeGreaterThanOrEqual(500);
      expect(ms).toBeLessThanOrEqual(1_000);
    }
  });

  it("grows the cap exponentially with the attempt", () => {
    // attempt 2 → cap = 4000 → [2000, 4000]
    for (let i = 0; i < 50; i++) {
      const ms = nextBackoffMs(2, opts);
      expect(ms).toBeGreaterThanOrEqual(2_000);
      expect(ms).toBeLessThanOrEqual(4_000);
    }
  });

  it("never exceeds maxMs once the cap saturates", () => {
    for (let i = 0; i < 50; i++) {
      const ms = nextBackoffMs(20, opts);
      expect(ms).toBeGreaterThanOrEqual(15_000);
      expect(ms).toBeLessThanOrEqual(30_000);
    }
  });

  it("uses the default bounds when none are given", () => {
    const ms = nextBackoffMs(0);
    expect(ms).toBeGreaterThanOrEqual(500);
    expect(ms).toBeLessThanOrEqual(1_000);
  });
});
// reconcileOrganizerAudio is the fix for two production outages, both of which left the
// bridge "active but deaf" — joined, publishing, holding a healthy Gemini socket, and
// receiving no audio at all. Both had the same root cause: subscription was decided once,
// from an event, and then drifted from reality.
//
//   1. The organizer was in the room but published their mic a beat late, and the
//      "organizer is here" path returned early without listening for the publish.
//   2. A LiveKit full reconnect re-created the participants and their tracks as new
//      objects. Per LiveKit's documented sequence that emits ParticipantConnected for
//      everyone already in the room, but *no* TrackPublished for their existing
//      publications — so nothing re-subscribed, and two bridges streamed silence for six
//      minutes while reporting healthy.
//
// Reconciling against current room state makes both unrepresentable: there is no stored
// decision to go stale. These tests pin that — especially that it reads the room as it
// *is*, not as it was when the bridge started.
describe("reconcileOrganizerAudio", () => {
  const ORGANIZER = "organizer-host";

  class FakePublication implements AudioPublicationLike {
    subscribed = false;
    setSubscribedCalls = 0;
    readonly kind: string;
    constructor(kind: string = "audio") {
      this.kind = kind;
    }
    setSubscribed(subscribed: boolean): void {
      this.setSubscribedCalls++;
      this.subscribed = subscribed;
    }
  }

  class FakeParticipant implements AudioParticipantLike {
    readonly trackPublications = new Map<string, FakePublication>();
    readonly identity: string;
    constructor(identity: string) {
      this.identity = identity;
    }
    publish(pub: FakePublication): this {
      this.trackPublications.set(String(this.trackPublications.size), pub);
      return this;
    }
  }

  const reconcile = (participants: FakeParticipant[]) =>
    reconcileOrganizerAudio({
      organizerIdentity: ORGANIZER,
      participants,
      isAudio: (pub) => (pub as FakePublication).kind === "audio",
    });

  it("subscribes to the organizer's published audio", () => {
    const mic = new FakePublication();
    const organizer = new FakeParticipant(ORGANIZER).publish(mic);

    expect(reconcile([organizer])).toBe(1);
    expect(mic.subscribed).toBe(true);
  });

  it("is a no-op when the organizer is present but hasn't published yet (outage 1's race)", () => {
    // The bridge starts inside the organizer's join/getUserMedia window. Reconcile finds
    // nothing to do — and, crucially, stores no decision that would need undoing. The
    // TrackPublished trigger will simply run it again a moment later.
    const organizer = new FakeParticipant(ORGANIZER);

    expect(reconcile([organizer])).toBe(0);
  });

  it("subscribes to the organizer's new track objects after a full reconnect (outage 2)", () => {
    const firstMic = new FakePublication();
    const before = new FakeParticipant(ORGANIZER).publish(firstMic);
    expect(reconcile([before])).toBe(1);

    // LiveKit rebuilds the session: same identity, brand-new participant and publication
    // objects, and no TrackPublished event. Reconcile reads the room as it is now.
    const republishedMic = new FakePublication();
    const after = new FakeParticipant(ORGANIZER).publish(republishedMic);

    expect(reconcile([after])).toBe(1);
    expect(republishedMic.subscribed).toBe(true);
  });

  it("is idempotent — repeated reconciles don't thrash the subscription", () => {
    // The watchdog reconciles on a timer, and several triggers can fire at once. None of
    // that may disturb a healthy subscription.
    const mic = new FakePublication();
    const organizer = new FakeParticipant(ORGANIZER).publish(mic);

    reconcile([organizer]);
    reconcile([organizer]);
    reconcile([organizer]);

    expect(mic.subscribed).toBe(true);
    expect(mic.setSubscribedCalls).toBe(3); // always true, never toggled off
  });

  it("ignores non-organizer participants and the organizer's non-audio tracks", () => {
    const organizerVideo = new FakePublication("video");
    const organizer = new FakeParticipant(ORGANIZER).publish(organizerVideo);
    // Another translator bot's published audio, and an attendee — neither is our input.
    const otherBot = new FakeParticipant("translator-es").publish(new FakePublication());
    const attendee = new FakeParticipant("attendee-xyz").publish(new FakePublication());

    expect(reconcile([organizer, otherBot, attendee])).toBe(0);
    expect(organizerVideo.subscribed).toBe(false);
  });

  it("subscribes to every organizer audio publication, not just the first", () => {
    const a = new FakePublication();
    const b = new FakePublication();
    const organizer = new FakeParticipant(ORGANIZER).publish(a).publish(b);

    expect(reconcile([organizer])).toBe(2);
    expect(a.subscribed && b.subscribed).toBe(true);
  });

  it("tolerates an empty room", () => {
    expect(reconcile([])).toBe(0);
  });
});

// The watchdog is the layer that doesn't need to know why the audio stopped. Organizer
// audio arrives every 100ms, so a long gap is unambiguous — but "never started" is the
// startup case, which the subscription wiring owns, and firing there would fight it.
describe("shouldRecoverStalledInput", () => {
  const stallMs = 15_000;

  it("recovers when audio was flowing and then stopped", () => {
    expect(
      shouldRecoverStalledInput({ now: 100_000, lastFrameAt: 80_000, lastRecoveryAt: 0, stallMs })
    ).toBe(true);
  });

  it("does not fire while audio is flowing", () => {
    expect(
      shouldRecoverStalledInput({ now: 100_000, lastFrameAt: 99_900, lastRecoveryAt: 0, stallMs })
    ).toBe(false);
  });

  it("does not fire before any audio has ever arrived (that's the startup path)", () => {
    expect(
      shouldRecoverStalledInput({ now: 100_000, lastFrameAt: 0, lastRecoveryAt: 0, stallMs })
    ).toBe(false);
  });

  it("holds off during the cooldown, so a muted speaker yields one event not a storm", () => {
    // Stalled for 40s, but we already attempted recovery 5s ago.
    expect(
      shouldRecoverStalledInput({
        now: 100_000,
        lastFrameAt: 60_000,
        lastRecoveryAt: 95_000,
        stallMs,
      })
    ).toBe(false);
  });

  it("retries once the cooldown elapses and the input is still dead", () => {
    expect(
      shouldRecoverStalledInput({
        now: 100_000,
        lastFrameAt: 60_000,
        lastRecoveryAt: 85_000,
        stallMs,
      })
    ).toBe(true);
  });
});

describe("summarizeLevels", () => {
  const loud = -20;
  const quiet = PAUSE_DBFS - 10;

  it("counts a pause only once it lasts 300ms, and each quiet run once", () => {
    // 200ms gap (not a pause), then a 500ms gap (one pause), then a 300ms gap (one).
    const levels = [loud, quiet, quiet, loud, quiet, quiet, quiet, quiet, quiet, loud, quiet, quiet, quiet];
    const s = summarizeLevels(levels);
    expect(s.pauses).toBe(2);
    expect(s.frames).toBe(13);
    expect(s.belowPausePct).toBe(Math.round((100 * 10) / 13));
  });

  it("shows a feed that is often quiet but never pauses", () => {
    // Every other frame quiet: half the frames below the bar, no 300ms gap anywhere.
    const levels = Array.from({ length: 600 }, (_, i) => (i % 2 ? quiet : loud));
    const s = summarizeLevels(levels);
    expect(s.belowPausePct).toBe(50);
    expect(s.pauses).toBe(0);
  });

  it("reports percentiles in whole dBFS", () => {
    const s = summarizeLevels(Array.from({ length: 10 }, (_, i) => -10 * (i + 1) - 0.4));
    expect([s.p10, s.p50, s.p90]).toEqual([-90, -50, -10]);
    expect(s.mutedPct).toBe(0);
  });

  it("keeps muted frames out of the percentiles, so a half-muted minute reads as its speech", () => {
    const speech = Array.from({ length: 300 }, (_, i) => -30 - (i % 30)); // -30..-59
    const halfMuted = [...Array<number>(300).fill(-Infinity), ...speech];
    const s = summarizeLevels(halfMuted);
    const t = summarizeLevels(speech);
    expect([s.p10, s.p50, s.p90, s.belowPausePct]).toEqual([t.p10, t.p50, t.p90, t.belowPausePct]);
    expect(s.frames).toBe(600); // the window is still the whole minute
    expect(s.mutedPct).toBe(50);
  });

  it("still counts a muted stretch as a pause, since a swap can land there", () => {
    expect(summarizeLevels([loud, -Infinity, -Infinity, -Infinity, loud]).pauses).toBe(1);
  });

  it("reads a fully muted minute as digital silence, not as numbers from nowhere", () => {
    const s = summarizeLevels(Array<number>(600).fill(-Infinity));
    expect(s).toMatchObject({ frames: 600, mutedPct: 100, belowPausePct: 0 });
    expect([s.p10, s.p50, s.p90]).toEqual([DIGITAL_SILENCE_DBFS, DIGITAL_SILENCE_DBFS, DIGITAL_SILENCE_DBFS]);
    expect(isDigitalSilence({ ...s, at: 0, pauseDbfs: PAUSE_DBFS, voiceDbfs: null })).toBe(true);
  });

  it("floors a live frame quieter than any bar at the digital-silence level", () => {
    expect(summarizeLevels([-130]).p10).toBe(DIGITAL_SILENCE_DBFS);
    expect(summarizeLevels([-130]).mutedPct).toBe(0);
  });
});
