# Educational article drafts (superseded)

Status: **superseded.** The published versions are in `src/data/learnArticles.ts` (served at `/learn/...`). The owner authorized publication after source verification instead of individual lawyer review; every quotation is checked against the statute by `src/data/learnArticles.test.ts` and every section reference links to Ontario e-Laws. These drafts are kept for history only. Nothing in this
folder is built, routed, served or listed in the sitemap. Publishing one means adding a public route (and its
`PUBLIC_ROUTE_META`, `ROUTE_SOURCES` and sitemap entries) in a separate, owner-approved change.

Rules used for every draft:
- Statute quotations are copied verbatim from `legal-reference/CYFSA_full_text_2026-06-24_consolidation.txt`
  (consolidation date not yet confirmed against e-Laws; see `legal-reference/README.md`). The reviewer should check
  each quotation against the current e-Laws text before publication.
- No case law, timelines, court rules or procedures that are not in that file. Where a reader needs them, the draft
  says so and points to a lawyer or Legal Aid Ontario (1-800-668-8258, the number the site already uses).
- No claims about outcomes, success rates, or CYFSA Navigator features beyond what ships today.
- Each draft ends with "Questions for the reviewing lawyer" listing what the author could not verify.

| # | File | Working title | Proposed path | Sections relied on |
|---|---|---|---|---|
| 1 | `01-child-in-need-of-protection.md` | What "child in need of protection" means in Ontario | `/learn/child-in-need-of-protection` | s. 74(2), s. 101(1) |
| 2 | `02-five-day-rule.md` | CAS took my child: what must happen within five days | `/learn/five-day-rule-cyfsa-s-88` | ss. 81, 88, 90(1) |
| 3 | `03-plan-of-care.md` | The society's plan of care: what s. 100 requires | `/learn/cas-plan-of-care` | s. 100 |
| 4 | `04-access-visits.md` | Visits with your child in CAS care: access orders | `/learn/access-orders-cas` | s. 104(1)–(4) |
| 5 | `05-appeals.md` | Appealing a child protection order in Ontario | `/learn/appeal-child-protection-order` | s. 121 |
