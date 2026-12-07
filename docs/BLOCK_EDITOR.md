# Block-Based Editor


The app includes a **block-based collaborative editor** ([BlockEditor.tsx](../src/BlockEditor.tsx)) for managing the source text for the outline:

## Architecture
- **Yjs-backed blocks**: Each block stored as `Y.Map` in a `Y.Array`
- **Fractional indexing**: Blocks use fractional-index positions for stable ordering
- **Auto-sizing textareas**: Textareas grow/shrink to fit content
- **Parent-child structure**: `BlockEditor` manages state, `BlockItem` components handle individual blocks

## Block Structure
Blocks live in the `sourceBlocks` Y.Array. Each is a `Y.Map` with ([blockTypes.ts](../src/blockTypes.ts)):
- `id`: UUID for stable identity
- `type`: 'heading' | 'bullet' (only two — there is no paragraph type)
- `position`: Fractional-index string for ordering
- `level`: 0-5 (`MAX_INDENT_LEVEL`); on a heading it selects the heading depth, on a bullet the indent
- `content`: Y.Text for collaborative editing (the `Block` interface exposes it as a plain
  string snapshot for rendering)

## Features
- **Live collaboration**: Multiple users can edit different blocks simultaneously via Yjs
  (each textarea is bound to its Y.Text with `y-textarea`)
- **Markdown serialization**: Blocks convert to markdown — `level + 2` `#`s for headings,
  two-space indentation for bullets
- **Keyboard shortcuts** (all in `handleKeyDown`, [BlockEditor.tsx](../src/BlockEditor.tsx)):
  - `Enter`: Split at the cursor into a new block below (a heading splits into a bullet)
  - `Cmd/Ctrl+Enter`: Trigger translation
  - `Backspace` at start: Demote — dedent, then heading→bullet, then delete if empty
  - `#` at start: Promote bullet→heading, or deepen the heading level
  - `Tab` / `Shift-Tab`: Indent / dedent
  - `Cmd/Ctrl+H`: Toggle heading
  - `Cmd/Ctrl+↑` / `Cmd/Ctrl+↓`: Move the block up/down
  - `↑` at start / `↓` at end: Move focus to the previous/next block
- **Empty block filtering**: Empty blocks aren't serialized to markdown

## Textarea Auto-sizing
The editor uses a custom auto-sizing solution:
```typescript
// Reset height to measure scrollHeight accurately
textarea.style.height = '0px';
// Set height to content height
textarea.style.height = textarea.scrollHeight + 'px';
```
This ensures textareas are exactly the right height without extra lines.
