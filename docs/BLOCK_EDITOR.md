# Block-Based Editor

The notes editor ([BlockEditor.tsx](../src/BlockEditor.tsx)) edits `sourceBlocks`, a Y.Array of
block Y.Maps. The block shape and its limits are `Block` / `BlockYMap` and the constants in
[blockTypes.ts](../src/blockTypes.ts); the keyboard behavior is `handleKeyDown` in
`BlockEditor.tsx`. Those two are the definition: this page only records what they can't say.

## Why blocks carry a `position` instead of using array order

Moving an item in a Y.Array means deleting it and inserting a copy. Under concurrent editing,
that throws away the block's Y.Text, along with any edits someone else is making to it. So
blocks never move in the array: each has a fractional-index `position` string, and a move or an
insert between two blocks just writes a new `position` (`generateKeyBetween`). Render order is
a sort on `position`.

**Sort with plain string comparison** (`compareBlockPositions`), never `localeCompare`. The
fractional-indexing keys are ordered by code point and are case-sensitive, so a locale-aware sort
misorders them (fixed in 141e046).

## Only two block types

There are headings and bullets, and no paragraph type. `level` means the heading depth on a
heading and the indent on a bullet. That is why the keys that change structure form one ladder
rather than separate commands:

- `#` at the start of a block promotes it (bullet → heading → deeper heading).
- Backspace at the start demotes it one rung (dedent, then heading → bullet), and deletes
  the block only when it is already an empty top-level bullet. Otherwise Backspace behaves
  normally.

Enter splits the block at the cursor (a heading's second half becomes a bullet) as a single Yjs
transaction, and it also triggers translation, as Cmd/Ctrl+Enter does. For the full list of
shortcuts, read `handleKeyDown`.

## Serialization

Blocks become markdown in two places: `serializeBlocksToMarkdown` in `blockTypes.ts` (the
editor's `onTextChanged`; empty blocks are dropped), and `blockToMarkdownLine` in
[translationUtils.ts](../src/translationUtils.ts), which renders the context blocks sent along
with a translation request.
