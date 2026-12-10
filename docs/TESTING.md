# Testing

## Python tests (Proclaim service)

Tests live in [tests/](../tests/), split to match the modules: `test_slide_feed`,
`test_proclaim_feed`, `test_snapshot_pusher` (send on change + heartbeat, retry forever),
`test_slide_replay` (record → JSONL → replay; the committed synthetic fixture
[tests/fixtures/synthetic_service.jsonl](../tests/fixtures/synthetic_service.jsonl) is replayed
through the server side by `slideSnapshotRoutes.test.ts`; regenerate it with
`uv run tests/fixtures/make_synthetic_service.py`), `test_proclaim_lib`,
`test_service_version` (the self-reported version / "update pending" flag), and
`test_proclaim_launcher` (the auto-update launch wrapper — marked `slow` and deselected
from the default run: it shells out to real git and real subprocess timeouts for ~25s to
cover a file almost no change touches, so run it with `-m slow` when you edit
[proclaim_service_launch.sh](../proclaim_service_launch.sh); CI runs it on every push).
The shared fakes (a scripted feed, canned snapshots) live in
[tests/helpers.py](../tests/helpers.py); timing is scaled down by injecting it (constructor args)
so loops run in milliseconds — no real Proclaim or server needed. Async tests run on the
asyncio backend via the `anyio_backend` fixture in [tests/conftest.py](../tests/conftest.py),
which also sets `SERVER_URL` and puts the repo root on `sys.path`. The library modules are
import-clean (no `SERVER_URL` needed to import them).

## Component Testing Pattern

The codebase favors **separating pure components from Yjs concerns** to enable comprehensive testing:

**Pattern**:
1. **Pure component**: Accepts plain props (e.g. `blocks: Block[]`), no Yjs dependencies
2. **Container component**: Connects to Yjs and passes props to pure component
3. **Tests**: Focus on pure component with mock data

**Benefits**:
- Components testable without Yjs setup
- Clear separation of concerns
- Easy to reason about component behavior
- Fast test execution

**Example**: `BilingualBlockViewer` (pure) + `BilingualBlockViewerContainer` (Yjs connector);
`CurrentSlideViewer` and `SlideReview` follow the same split.

```typescript
// Pure component - easy to test
function BilingualBlockViewer({ blocks, translations, language }: Props) {
  // All logic works with plain arrays/maps
}

// Container - handles Yjs: observe the doc, convert to plain data
function BilingualBlockViewerContainer({ language }: ContainerProps) {
  const sourceBlocks = ydoc.getArray<BlockYMap>('sourceBlocks'); // observeDeep -> bump a version
  const translationCache = useMap('notesTranslationCache');      // observe   -> bump a version
  const blocks = /* yMapToBlock + sort by position */;
  const translations = /* Y.Map -> plain Map */;
  return <BilingualBlockViewer blocks={blocks} translations={translations} language={language} />;
}
```

## Testing Philosophy

- **Unit tests for pure logic**: Test utility functions and pure components in isolation
- **Component tests with React Testing Library**: Test user interactions and state changes
- **Mock external dependencies**: Use fake Audio API, mock fetch calls

**Examples**:
- [useTTS.test.ts](../src/useTTS.test.ts) - Low-level hook tests (race conditions, callbacks, error handling)
- [BilingualBlockViewer.test.tsx](../src/BilingualBlockViewer.test.tsx) - Component tests (playhead, auto-play, user interactions)
- [blockTypes.test.ts](../src/blockTypes.test.ts) - Pure utility function tests

**Test Infrastructure**:
- Vitest for test runner
- @testing-library/react for component testing
- Global Audio mock in [test/setup.ts](../src/test/setup.ts)
- [serverBoot.test.ts](../serverBoot.test.ts) is the one test that boots the *real*
  [server.ts](../server.ts), as a subprocess on a real socket: everything else assembles the
  pieces it wants into a small express app, so nothing else would notice `server.ts` failing
  at import (a new `getEnvOrCrash`, a bad top-level `await`) or middleware registered in the
  wrong order. It runs hermetically — dummy credentials, `LIVEKIT_*` blanked so the live-audio
  supervisor stays off, PostHog pointed at a dead port, state in a temp dir.
