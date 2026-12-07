# Translation Pipeline


The unit of translation is a **block**, not a line of markdown — everything in
[translationUtils.ts](../src/translationUtils.ts) takes `TranslationBlock[]` (`type`, `level`,
`content`), and `fetchAndCacheTranslations` is the entry point ([useTranslationManager.ts](../src/useTranslationManager.ts)
drives it). Translation is incremental: only blocks with no cache entry are sent.

1. **Cache lookup** (`buildBlockTranslationRequests`): empty blocks are
   dropped, and each block's *trimmed* content is looked up under `${language}:${content}`
2. **Context provision**: a few already-translated blocks before each untranslated run are marked
   as context and sent along, rendered back to markdown (`blockToMarkdownLine`) so the model sees
   the heading/bullet structure
3. **Grouping** (`findContiguousBlocks`): contiguous runs become one `TranslationTodo` per request
4. **Batch translation**: `POST /api/requestTranslatedBlocks` ([server.ts](../server.ts)) runs the
   batches through Gemini
5. **Cache update** (`updateTranslationCache`): results are written into the shared
   `notesTranslationCache` Y.Map, so every viewer gets them without re-asking

There is no reassembly step: viewers render per block, looking each one up in the cache
([BilingualBlockViewer.tsx](../src/BilingualBlockViewer.tsx)).
