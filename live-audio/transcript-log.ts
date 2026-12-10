/**
 * TranscriptSegmentLog: the segmentation rules that turn a stream of Gemini
 * transcription deltas into timestamped utterances in a session's shared doc, so any
 * viewer — including late joiners — can read the full transcript history.
 *
 * It writes into a Y.Doc it is handed and owns no connection: the session doc is
 * opened once per session by the caller (see serverDoc.ts) and shared by all of that
 * session's TranslationBridges. Each language's transcript accumulates in a
 * `liveTranscriptSegments-{code}` Y.Array of segment Y.Maps (`{ startedAt, gapMs?,
 * text: Y.Text }`): Gemini Live Translate streams a continuous flow of transcription
 * deltas (it has no "turns", so no turnComplete to flush on), so we append each delta
 * verbatim into the open segment and start a new one once a sentence finishes. The
 * Y.Array is the single source of truth — there is no separate ephemeral interim stream.
 *
 * Segments exist so the transcript can carry *time*, which a flat Y.Text cannot: this
 * log is the only place in the system that knows when a delta arrived, so timing has
 * to be recorded here or it's unrecoverable downstream (a viewer can only ever time
 * deltas it was present for). Each segment records when it opened (`startedAt`) and when
 * it last grew (`endedAt`) — observations only. The silence *between* utterances is
 * derived from those at read time, which is what lets the client turn a long gap into a
 * visible break without this log having to decide, or remember, anything.
 *
 * Mirrors the Proclaim service's "external process writes into Yjs" pattern, but
 * in-process on the Node server.
 */

import * as Y from "yjs";

import {
  TRANSCRIPT_ENDED_AT_RESOLUTION_MS,
  TRANSCRIPT_PAUSE_MS,
  readSegmentFields,
  segmentLastActivityAt,
  transcriptSegmentsKey,
} from "../src/transcriptKeys.ts";

/**
 * Whether text ends a sentence, used to decide when it can enter the block translator.
 * Cheap heuristic: the trimmed text ends with sentence-ending punctuation,
 * optionally followed by a closing quote or bracket. Abbreviations ("Dr.") may
 * split a segment early — acceptable for a live transcript.
 */
export function endsSentence(text: string): boolean {
  return /[.!?…。！？]+["')\]]*\s*$/.test(text);
}

export interface FinalizedTranscriptSentence {
  index: number;
  text: string;
}

function firstSentenceBoundary(text: string): number {
  const match = /[.!?…。！？]+["')\]]*(?=\s|$)/u.exec(text);
  return match ? match.index + match[0].length : -1;
}

/**
 * The segmentation itself: turns a stream of deltas into timestamped utterances in a
 * Y.Doc. Split out from the transport below so it can be exercised against a plain
 * local Y.Doc — the interesting behavior here is *when a segment opens*, which has
 * nothing to do with being connected to anything.
 */
export class TranscriptSegmentLog {
  // Explicit field, not a constructor parameter property: the server runs as
  // `node server.ts` (strip-only TypeScript), which rejects parameter properties
  // outright because desugaring them needs code generation, not just type removal.
  private readonly doc: Y.Doc;

  constructor(doc: Y.Doc) {
    this.doc = doc;
  }

  /**
   * Append a streamed transcription delta for a language, splitting completed sentences
   * into individual segments even when one delta contains more than one sentence. A
   * long silence still splits an unfinished utterance for transcript display, but only
   * punctuation-finalized segments are returned for block translation.
   *
   * Deliberately holds **no state between calls**: both inputs to that decision — when
   * the language last produced speech, and whether it was mid-sentence — are read back
   * out of the doc. A restarted server (see SMOKE_TEST.md §4) therefore picks up exactly
   * where it left off; with either fact cached in memory, the first delta after a
   * restart would silently glue onto the pre-restart utterance, hiding both the boundary
   * and the very gap the restart caused.
   *
   * `now` is injectable so tests can drive the clock.
   */
  append(code: string, text: string, now: number = Date.now()): FinalizedTranscriptSentence[] {
    if (!text) return [];

    const segments = this.doc.getArray<Y.Map<unknown>>(transcriptSegmentsKey(code));
    const finalized: FinalizedTranscriptSentence[] = [];
    let remaining = text;

    this.doc.transact(() => {
      while (remaining.length > 0) {
        let open = segments.length > 0 ? segments.get(segments.length - 1) : undefined;
        const lastAt = open === undefined ? undefined : segmentLastActivityAt(open);
        const gapMs = lastAt === undefined ? undefined : Math.max(0, now - lastAt);
        const finished = open !== undefined && endsSentence(readSegmentFields(open).text);
        const longPause = gapMs !== undefined && gapMs >= TRANSCRIPT_PAUSE_MS;

        if (finished || longPause) open = undefined;
        if (open === undefined) {
          remaining = remaining.trimStart();
          if (remaining === "") break;
          open = new Y.Map<unknown>();
          segments.push([open]);
          open.set("startedAt", now);
          open.set("endedAt", now);
          open.set("text", new Y.Text(""));
        }

        const boundary = firstSentenceBoundary(remaining);
        const part = boundary === -1 ? remaining : remaining.slice(0, boundary);
        const openText = open.get("text") as Y.Text;
        openText.insert(openText.length, part);

        if (boundary !== -1) {
          open.set("endedAt", now);
          finalized.push({
            index: segments.length - 1,
            text: readSegmentFields(open).text.trim(),
          });
          remaining = remaining.slice(boundary);
          continue;
        }

        // Rewriting endedAt on every delta splits the Y.Text's merged item run and
        // roughly doubles the doc — see TRANSCRIPT_ENDED_AT_RESOLUTION_MS.
        const storedEndedAt = segmentLastActivityAt(open) ?? now;
        if (now - storedEndedAt >= TRANSCRIPT_ENDED_AT_RESOLUTION_MS) {
          open.set("endedAt", now);
        }
        break;
      }
    });
    return finalized;
  }
}
