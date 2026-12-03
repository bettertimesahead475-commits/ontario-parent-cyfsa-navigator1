# Agent B — T-11 follow-up (branded-PDF disclaimer page) and T-12 follow-up (remaining contrast)

Branch `devin/1796086355-exports-repairs-pdf-contrast`, based on `engineering/integration` `b1d5484`.

Full suite on this branch: 5775 passed, 655 skipped, 0 failed (395 files passed, 25 skipped); `tsc` clean.

## Branded-PDF disclaimer-only last page (open item from `agent-b-pdf2.md`)

Root cause: `printBrandedDocument` placed the disclaimer after all cards. When the last card filled a page, Chromium
did not pull earlier lines forward for `break-before: avoid`, so the 2-line disclaimer went alone onto a new page.

Fix (`src/utils/printExport.ts`): `keepEndMatterWithLastContent` runs on the export window after `document.close()`.
It wraps the last block of the last card (last list item, paragraph or watch-for item) together with a print-only copy
of the disclaimer in one `break-inside: avoid` wrapper. The on-screen preview keeps the original disclaimer; in print
the original is hidden and the copy is shown. List items are not duplicated; an `<ol>` split keeps its numbering.
Every `printBrandedDocument` caller gets this (Family Rights, CAS Procedure, 45-Day Roadmap, Five-Day Rule, Charter
Rights, Investigation, Defence Strategies).

Evidence (Letter, real Chrome, built app served by `vite preview`, `/api` mocked to 401, no outside requests;
pdftotext per page):

| PDF | Pages | Text lines per page |
|---|---|---|
| Family Rights | 8 | 32, 34, 34, 31, 32, 32, 29, 5 (last = final fact-vs-fiction item + disclaimer) |
| CAS Procedure | 5 | 39, 32, 33, 32, 9 |
| 45-Day Roadmap | 4 | 26, 25, 27, 6 |
| Investigation | 3 | 24, 26, 10 |
| Charter Rights | 2 | 26, 23 |
| Defence Strategies | 1 | 23 |
| Five-Day Rule | 1 | 15 |

Sweep: Family Rights and CAS Procedure were also printed with the page content shifted down by 0–900 px in 30 px
steps, with web fonts allowed and with web fonts blocked (134 PDFs in all). In every PDF the disclaimer appears exactly
once, it is on the last page, and the last page always carries other content. Before the fix the Family Rights PDF ended
with a disclaimer-only page (`agent-b-pdf2.md`).

A first version hid the print copy (screen rule placed after the `@media print` rule); the sweep caught it as "no
disclaimer in any PDF". The test `src/utils/printExport.endmatter.test.ts` now checks the rule order and the DOM changes.

Guide, template, Quick Review, Forensic, FCA and Lawyer Brief exports use other renderers and were not changed; their
pagination results remain those in `agent-b-pdf2.md` and the earlier export handoffs.

## Contrast (axe WCAG 2.1 AA items left open in `agent-b-a11y1.md`)

| Location | Before | After | Ratio after |
|---|---|---|---|
| Nav "Free Help Center" (`App.tsx`) | slate-400 | slate-500 | 4.76 on white |
| Signed-out analyzer note (`RequireAuth.tsx`) | slate-400 | slate-600 | 7.25 on #f8fafc |
| Pricing unavailable features (7) | slate-400 | slate-500 | 4.76 |
| Pricing "✓ Included" | emerald-600 | emerald-700 | 5.36 |
| Pricing "Preview Only" | slate-400 | slate-500 | 4.76 |
| Pricing payment badges | gray-400 | gray-500 | 4.84 |
| Analyzer toolbar labels (3) | slate-500 | slate-600 | 6.92 on slate-100 |
| Recorder note | brand-900/70 | brand-900/80 | 5.57 on brand-50, 5.17 on brand-100 |
| Redaction note (`RedactionToggle.tsx`) | slate-400 | slate-600 | 7.25 on #f8fafc |

Also: the CYFSA Guide topic list (`#topic-cards-list`) is a scroll region with no focusable content
(`scrollable-region-focusable`); it is now `tabIndex={0}`, `role="region"`, `aria-label="CYFSA topics"`.

axe-core 4.10.2 (wcag2a/2aa/21a/21aa) on the built app, signed out: `/`, `/pricing`, `/document-analyzer`, `/rights`,
`/cyfsa-guide`, `/five-day-rule`, `/lawyers`, `/analysis-example` — 0 violations after the fixes. (An early run on
`/cyfsa-guide` reported amber-badge contrast of 2.45; it was the card fade-in animation, gone after a 3 s settle.)
Signed-in analyzer states (toolbar, recorder, redaction note) were checked by computed ratio only, not by a fresh axe run.

## Task register (Claude-owned, not edited here)

T-11 (PR #169 + this branch), T-12 (PR #170 + this branch) and T-18 (PR #166) are implemented; please set them to
`done` with these PRs as evidence.
