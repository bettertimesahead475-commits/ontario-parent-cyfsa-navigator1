# Ontario Legal Assistant source dates

The four entries emitted by `scripts/db/export-ontario-legal-kb.mjs` are editorial summaries, not quotations of official law. The corpus records its retrieval date (2026-12-07), the applicable official consolidation start per source, and a conservative shared evidence window ending 2026-11-18. These boundaries are not statements about when a law first came into force or when it later ceased applying. Unreviewed periods are not inferred.

| Entry | Official consolidation start | Effective-date evidence |
| --- | --- | --- |
| [CYFSA s. 88 and s. 90(1)](https://www.ontario.ca/laws/statute/17c14) | 2026-07-01 | [Order in Council 614/2018](https://www.ontario.ca/page/schedule-order-council-6142018) supports initial commencement 2018-04-30, not unchanged wording or applicability since then. Section 88 includes several permitted dispositions, not a universal final-hearing date. |
| [Family Law Rules r. 33(1)](https://www.ontario.ca/laws/regulation/990114) | 2026-09-18 | [O. Reg. 298/18, s. 17(1) and s. 24(3)](https://www.ontario.ca/laws/regulation/r18298) supports 2018-04-30 for the current first-hearing row, not an effective date for all of the subrule. |
| [Family Law Rules r. 33(6)](https://www.ontario.ca/laws/regulation/990114) | 2026-09-18 | Original effective date not verified; stored as null. |

The SQL `sections.effective_date` column remains a non-null compatibility/version key. This exporter keys it on the official consolidation start and never presents it as a legal effective date. In this corpus, `historical_applicability` stores versioned provenance, and `verified_effective_date` is separately scoped in that provenance. The loader rejects malformed managed provenance and citation retrieval does not substitute the historical key. Earlier rows are kept; where a provenance-backed entry overlaps an older unverified row from the same official source and provision, retrieval does not fall back to the older row to make a dated claim.

For staging, back up or snapshot the rows already present, compare by official source and exact provision, and retain independent version IDs. Replay must be idempotent. Never use the generated SQL with an unverified database binding or a production target. No new schema migration is needed.
