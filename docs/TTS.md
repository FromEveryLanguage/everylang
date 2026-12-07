# Text-to-Speech (TTS) System

The TTS system provides both manual and automatic text-to-speech playback with a clean separation of concerns:

## Architecture

The TTS system uses a two-layer architecture that separates "how to speak" from "what to read":

**Layer 1: Low-level audio playback** ([useTTS.ts](../src/useTTS.ts))
- Simple hook that manages audio fetching and playback lifecycle
- Handles race conditions (cancel, superseded requests)
- Provides callbacks for completion and errors
- No knowledge of which line to play next - just plays what it's told

**Layer 2: Playback logic** ([BilingualBlockViewer.tsx](../src/BilingualBlockViewer.tsx))
- Decides which lines to play and when
- Manages playhead cursor and auto-play mode
- Responds to user interactions (clicks, auto-mode toggle)
- Pure component (accepts `blocks[]` + `translations`), Yjs integration in
  [BilingualBlockViewerContainer.tsx](../src/BilingualBlockViewerContainer.tsx)

**Backend** ([server.ts](../server.ts))
- ElevenLabs API integration
- Audio file caching in `/audio-cache` (MD5 hash keys)
- Concurrency limiting (`TTS_MAX_CONCURRENT`)
- Exponential backoff on rate limit errors (429)
- In-flight request deduplication

## Playhead-Based Auto-Play

The auto-play system uses a simple **playhead cursor** approach:

**State**:
- `playhead`: Index of last line that finished playing (starts at -1)
- `autoSpeakEnabled`: Whether auto-play mode is active
- `tts.status`: Current playback status (idle | loading | playing | error)

**Logic**:
1. When auto-play is enabled and TTS is idle:
   - Play `lines[playhead + 1]` if it exists
2. When a line finishes playing:
   - Update playhead to that line's index
   - Trigger step 1 again (via useEffect)

**Example**: Starting with 5 lines and playhead = -1:
- Auto-mode enabled → plays line 0
- Line 0 finishes → playhead = 0 → plays line 1
- Line 1 finishes → playhead = 1 → plays line 2
- User adds 2 more lines (now 7 total)
- Line 2 finishes → playhead = 2 → plays line 3
- Continues sequentially through all lines

## Dual Modes

**Manual mode** (default):
- Click any line to speak it
- Click again to cancel
- Playhead still advances when lines finish (for potential auto-mode switch)

**Auto mode**:
- Toggle with "Auto-Speak" button
- Automatically plays from playhead + 1
- Stops when disabled (can resume later from same position)
- No complex catchup logic - just plays sequentially

## Race Condition Handling

The `useTTS` hook carefully prevents race conditions:

```typescript
// Each request is tracked with an identity object
const request = { text, language };
currentRequestRef.current = request;

// Event listeners check if request is still current
audio.addEventListener('ended', () => {
  if (currentRequestRef.current === request) {
    // Only call callback if not cancelled/superseded
    onFinished(text);
  }
});
```

This ensures:
- Callbacks don't fire after `cancel()`
- Callbacks don't fire when a new `speak()` supersedes the request
- Clean state even after errors or rapid interactions

## Key files
- [useTTS.ts](../src/useTTS.ts) - Low-level TTS hook managing audio playback lifecycle
- [useTTS.test.ts](../src/useTTS.test.ts) - Comprehensive tests for useTTS hook
- [BilingualBlockViewer.test.tsx](../src/BilingualBlockViewer.test.tsx) - Component tests for playhead and auto-play
