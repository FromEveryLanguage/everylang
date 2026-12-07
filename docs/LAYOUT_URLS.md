# Layout URLs

The landing page covers the usual cases: one tap per language. Anything else is a URL you
type or bookmark, for example a booth display, a second screen, or a combination nobody has
made a card for. This page is for building those URLs by hand.

## The grammar

The path is a list of panes:

- `|` separates **columns**. They sit side by side on a wide screen and stack on a phone.
- `,` stacks panes **within** a column.

So `/a,b|c` is `a` above `b` on the left, with `c` on the right. The definition is
`parseLayoutString` in [src/App.tsx](../src/App.tsx). The pane names are the `PagePart`
branches in the same file; an unknown name renders an "Unknown component" card rather than
breaking the page, so a typo is visible.

Text panes take a language's **display name** (`French`, `Haitian Creole`, URL-encoded as
`Haitian%20Creole` if your tool insists). `listen-` takes a **BCP-47 code** (`fr`, `pt`).
That split is historical, and the cache keys depend on the display names
([LANDING_PAGE.md §7](LANDING_PAGE.md#7-open-questions-for-review)).

## Examples

| You want | URL |
|---|---|
| English speaker: the slide, with the live transcript under it | `/currentSlide,listen-en` |
| French slides and audio, side by side on a laptop | `/slideTranslation-French\|listen-fr` |
| French audio only, no slides | `/listen-fr` |
| Booth screen: original slide beside its French translation | `/currentSlide\|slideTranslation-French` |
| Sermon notes, French beside the original | `/bilingual-French` |
| Note-taker (needs a write key) | `/sourceText\|bilingual-French#editor` |

Append `?locale=fr` (or `es`, `ht`) to switch the interface language, and `?doc=…` to look
at a session other than the current one ([CURRENT_SESSION.md](CURRENT_SESSION.md)).

Inside any layout, a pane's own language picker rewrites the URL in place, so you can start
from a close example and change languages from there. Adding or removing a pane means
editing the URL.

If one of these gets used a lot, that's the case for giving it a card on the landing page.

## Layout System

The UI uses a **URL-based layout system** (`PagePart` in [App.tsx](../src/App.tsx) resolves each name):

- Layouts are encoded in the URL path: `/sourceText|bilingual-French`
- Format: **`|` separates columns, `,` stacks panes within a column.** On a wide screen the
  `|` groups sit side by side (`flex-row`) and each group's `,` members stack (`flex-col`);
  narrow screens stack the columns too. `parseLayoutString` in `App.tsx` is the definition;
  [docs/LAYOUT_URLS.md](LAYOUT_URLS.md) has worked examples.
- Components (the authoritative list is the `PagePart` branch chain in `App.tsx`; this is a
  summary and can fall behind it):
  - `sourceText` — the block editor + translation controls
  - `translatedText-{language}` — translation only
  - `bilingual-{language}` — original + translation
  - `currentSlide`, `slideTranslation-{language}` — the live Proclaim slide, untranslated / translated
  - `slideReview` — pre-service review of slide translations
  - `listen-{bcp47Code}` — live speech translation for a listener (audio + transcript)
  - `broadcast` — the speaker's mic/broadcast pane (editors only)
  - `status` — the service status dashboard
- Note the two namespaces: the text components take a display name (`French`), `listen-` takes a
  BCP-47 code (`fr`) from the larger Gemini Live set ([listenLanguages.ts](../src/listenLanguages.ts))
- Language selection in translated views updates the URL dynamically
- Editor mode is triggered by `#editor` hash in URL
- Example with Proclaim: `/translatedText-French|currentSlide` puts the translation and the current slide side by side; `/translatedText-French,currentSlide` stacks them in one column
- Unknown names render a "Unknown component" card rather than failing the page

## Editor vs Viewer Mode

The app has two modes determined by URL hash (`#editor`):

- **Editor mode** (`#editor`):
  - Can edit source text
  - Can trigger translations
  - Has full Y-Sweet write access

- **Viewer mode** (default):
  - Read-only access to all content
  - Receives real-time updates from editors
  - Read-only Y-Sweet token
  - Can use TTS (auto or manual mode)
