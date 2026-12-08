# Decisions log

> **Draft** — the format is still being settled. See "Open questions" at the end.

A dated record of decisions that the code can't explain by itself: choices about data, policy,
or operations, and anything decided "for now" that someone is expected to revisit. Add new
entries at the top, and don't edit old ones: when a decision changes, write a new entry that
links back to the old one.

**This log, not an ADR, is the default.** Write an ADR (`adr-NNN-*.md`) only when the decision
is big enough to compare options in writing *before* building. When an ADR is accepted, add a
one-line entry here that links to it, so this file stays the single timeline of what was
decided.

**What goes in an entry:** the date, what was decided, why, and who decided (or who is waiting
on it). If it is provisional, say what would change it and where the affected data or code
lives. Point at code by file and symbol (see "Writing docs and comments" in CLAUDE.md).
Incident history for live audio goes in [live-audio-journal.md](live-audio-journal.md) instead.

---

## 2026-12-01 — Slide library seeded with unreviewed LLM drafts of songs

**Decision:** The production slide library, previously empty, was seeded with 2,118
song-slide translations (French, Haitian Creole and Spanish, 706 each). They come from the 2026
Sunday docs and are saved with provenance `llm`. None of them has been reviewed by a person.

**Why:** library entries are reused as they are, without calling the model, and a fresh LLM
draft isn't reliably better than one that has already been shown in a service.

**Where weeks disagreed (698 slides):** for Spanish, the more formal version was kept (vosotros,
Jehová); for the other languages, the version most weeks agreed on, then the most recent. The
source Sunday of every pick and the rejected alternatives are recorded in
`audio-cache/slide-library-import-2026-12-01.json` on the production host.

**Provisional:** the Spanish register (vosotros vs. ustedes) and the RVR terminology are waiting
on a decision by Spanish-speaking members. If the answer is ustedes, the import file lists the
affected entries. Until someone saves over an entry in the slide-review screen, its being in the
library doesn't mean a person approved it.

## 2026-10-05 — ADR-001 accepted: the server owns slide publishing and translation

The Proclaim service now only pushes snapshots, and the server publishes them and does the
translating. See [adr-001-server-owned-slide-sync.md](adr-001-server-owned-slide-sync.md).

---

## Open questions about this log

- Backfill earlier decisions (for example, write keys starting in `observe` mode, or the
  current session being owned by the server, #111)? Or start from here and add older ones only
  when someone asks "why"?
- Should the dated "Implementation notes" sections in ADRs move here?
- Who other than developers needs to read this (for example, the people deciding on Spanish
  register)? If they do, an entry also needs to make sense to someone who doesn't read code.
