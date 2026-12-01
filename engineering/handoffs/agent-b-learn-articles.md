# Agent B handoff: five public CYFSA articles (/learn)

Branch `devin/1796086355-exports-articles`, based on `engineering/integration` `b1d5484`.
Full suite: 5786 passed, 655 skipped, 0 failed (395 files passed, 25 skipped) before the inline-bold fix; the
fix added `src/components/LearnArticlePage.test.tsx` (5 tests, pass). `tsc` clean. `npm run build`: 23 public pages prerendered.

## What ships
- Routes: `/learn` (index) and five articles from the PR #177 drafts:
  `/learn/child-in-need-of-protection`, `/learn/five-day-rule-cyfsa-s-88`, `/learn/cas-plan-of-care`,
  `/learn/access-orders-cas`, `/learn/appeal-child-protection-order`.
- Content: `src/data/learnArticles.ts` (single source). Renderer: `src/components/LearnArticlePage.tsx`.
- Wired into `PUBLIC_ROUTE_META`, `public/sitemap.xml`, `ROUTE_SOURCES` in `scripts/prerender.mjs` (which now
  creates `dist/learn/`), the App router and the "Your Rights" nav menu ("Plain-Language Articles").
- Each page: legal-information disclaimer, source-checked date, inline links to the exact CYFSA section on Ontario
  e-Laws, "Limits of this article", references (statute only), and practical steps labelled as suggestions.

## Source verification (1 December 2026)
- Official e-Laws CYFSA page (consolidation from July 1, 2026; last amendment 2025, c. 12, Sched. 1). Section anchors
  in `CYFSA_ANCHORS` were read from that page (s. 114 = BK162, s. 116 = BK164 corrected from a first guess).
- Every "quoted" passage is checked word for word against `legal-reference/CYFSA_full_text_*.txt` by
  `src/data/learnArticles.test.ts`; that test also fails on any `s. N` reference that is not a link (it caught one).
- No case law is cited: CanLII returned 403 and no authority could be verified. No appeal deadline is stated
  (set by court rules, not s. 121). Five-day counting, s. 89, s. 94 and s. 105 are listed as out-of-scope limits.
- Claims corrected from the drafts: "main protection orders" removed; s. 104(5)-(7) limits added; s. 121(2) assessment
  exception, (5) adoption and (9) transition added.

## Not done / for the lead and Claude
- Breadcrumb JSON-LD stays two-level (Home > page), like other routes.
- Live axe on the six pages: only finding is the nav "Free Help Center" contrast, fixed in PR #218.
- `content/articles/drafts/README.md` now marks the drafts superseded.
- Claude-owned files touched: `src/App.tsx`, `scripts/prerender.mjs`, `public/sitemap.xml` (route wiring only).
