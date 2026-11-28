# PR #214 Stage 2 protocol: compact Forensic output (2026-11-28)

**Status: NOT AUTHORISED. No paid run has been made under this protocol.** The Stage 1 measurements are from the
owner-authorised USD 5 run recorded in `paid-comparison-budget-20261128.md`. This document adds no new measurement.

## 1. What Stage 1 established, and what it did not

| Measure | Standard | Compact | Source |
|---|---|---|---|
| Wall clock | 128.7 s | 58.1 s | REAL, Stage 1 |
| Red flags; quotes verified | 10; 10/10 | 10; 10/10 | REAL |
| Verdicts | 9 SUPPORTED, 1 OVERSTATED | 8 SUPPORTED, 2 OVERSTATED | REAL |
| Finding-level equivalence | **not recorded** (no text saved) | **not recorded** | — |

- Compact's faster time and equal finding count do **not** establish equivalent analytical quality. Stage 1 saved no
  finding text, so no finding can be matched between arms.
- The overstatement change is one finding out of ten in each arm (1 → 2). On n = 10 this is not statistically
  distinguishable (two-sided Fisher's exact test p = 1.0). It is still unexplained and must be investigated, not ignored.

## 2. Investigation method (offline, no provider cost)

`eval/paid-comparison/finding-compare.ts` compares two saved finding sets. It matches findings by category and
normalised quote, then reports:

- **material omissions**: baseline findings with no candidate match, plus findings whose severity dropped or whose
  verdict moved to UNSUPPORTED or MISQUOTED;
- **additions**: candidate-only findings;
- **severity changes**, **verdict changes** (with SUPPORTED → OVERSTATED counted separately), and
  **legal-reference changes** (citation integrity);
- **removed (unsupported) findings** on each side.

It is covered by `eval/paid-comparison/finding-compare.test.ts` (9 tests, passing). The comparator does not yet decide
whether a change is *correct*: that needs human or Opus-level review of the matched and unmatched texts.

## 3. Stage 2 design (proposal; requires separate authorisation)

- Synthetic documents only (no customer data), run through the existing harness with `--save-findings`.
- Two arms (standard and compact), same documents, same model, repeated so that run-to-run variance can be seen.
- Acceptance questions, answered by the comparator and by reviewer reading:
  1. Are there material omissions in compact? (Target: none on a finding a reviewer rates material.)
  2. Are the extra OVERSTATED verdicts real overstatements, or a severity-scale drift? Each one must be read.
  3. Do legal citations match the document and the statute text exactly?
  4. Are there unsupported conclusions in compact that standard does not make?
- Cost must be estimated at the rate card and re-approved. Stage 1 cost USD 3.51 on the rate card. Nothing is run
  until the owner authorises a cap.

## 4. Latency: the target is not yet met

- Targets from the directive: Basic 5–15 s, Forensic 15–30 s for suitable short documents.
- Measured Forensic compact on the Stage 1 document: 58.1 s. The latency model's split + 6-way configuration is
  **simulated** at about 39 s. Even that is above the 30 s ceiling. It is not a measurement and must not be reported as one.
- Basic has no measured latency on this branch.
- Browser end-to-end latency (extraction, queueing, processing, persistence, rendering) has not been measured.

## 5. Not started in this turn

These directive items need implementation and measurement, not documents:

- parallel red-flag verification and parallel chronology with cross-document context;
- selective Sonnet for lower-complexity sections, with Opus kept for legal reasoning;
- reuse of verified Basic findings during a Forensic upgrade;
- progressive report rendering that keeps final verification intact;
- browser end-to-end latency measurement.

## 6. Prerequisites before any deployment (not run; not authorised)

- Executor deploy with `ANALYZER_FORENSIC_OUTPUT=compact` (currently default-off in config) needs separate approval.
- Ledger migration `supabase/migrations_pending_approval/create_navigator_analysis_ledger.sql` is unapplied. Applying
  it to the staging database is a live migration and needs approval.
- Production reads the staging-named database (`nxfhvebzzobegubefcda`); this must be confirmed by the owner before any
  change that affects production data.
