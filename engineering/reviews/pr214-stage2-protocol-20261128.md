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

**Arms.** One synthetic document, 2 repetitions, interleaved, each with `--save-findings`:
- `sectioned-standard`: the baseline.
- `sectioned-compact`: Stage 1 winner, now the configured default.
- `sectioned-compact-split-light`: the strongest built configuration:
  - compact output;
  - red flags in two parts, each verified as soon as it is ready;
  - chronology in two parts;
  - concurrency 6;
  - overview, chronology, guidance and timeline on `claude-sonnet-5`;
  - red flags, thresholds and verification on Opus.

**Command (owner-approved only):**
`PAID_COMPARISON_AUTHORIZED=approved-usd-11 ANTHROPIC_API_KEY=… npx tsx eval/paid-comparison/run.ts --doc eval/paid-comparison/synthetic-affidavit-13k.txt --out ../paid-comparison-stage2.json --cap 11 --synthetic-document --save-findings --repeat 2 --arms sectioned-compact-split-light,sectioned-compact,sectioned-standard`

Then, offline: `npx tsx eval/paid-comparison/compare.ts ../paid-comparison-stage2.json`. This pairs each arm with the standard run of the same repetition, and standard with itself. The standard-versus-standard pair is the noise floor: what a re-run alone changes.

**Cost, at the guard's rate card** (USD 10/50 Opus, 2/10 Sonnet; billed cost is about half for Opus):
- Stage 1 measured: standard 2.13 and compact 1.38 per run.
- Split-light is estimated at about 1.0, because the four light sections cost about a fifth on Sonnet and red-flag input is read twice.
- Two repetitions come to about 9.0.
- Cap: **USD 11 at the rate card**, about USD 5.50 billed at most. The split arm runs first, because about eight parallel calls reserve about USD 2.5 at worst.

**Acceptance, per pair, beyond the noise floor**, answered by the comparator plus reading of every flagged item:
1. No material omission that a reviewer rates material.
2. Each SUPPORTED → OVERSTATED change is read; none is a real overstatement introduced by the candidate.
3. No legal-reference regression; citations match the statute text.
4. No unsupported conclusion that the baseline does not make.
5. Chronology keeps date order and the contradictions.
6. Real wall-clock time: candidate at or under 30 s for split-light (target), and measured, not modelled.

## 4. Latency

- Targets: Basic 5–15 s, Forensic 15–30 s for suitable short documents.
- **Measured:** Forensic compact 58.1 s (Stage 1).
- **Simulated** on the real scheduler, with Stage 1's per-call durations (`eval/perf/forensic-latency-model.test.ts`; split parts and per-part verification are estimates):
  - compact, 6 at a time: 55.9 s;
  - + red flags in two parts, with per-part verification: 33.1 s;
  - + chronology in two parts: 32.0 s.
  - The light-model effect is not modelled: no Sonnet section durations have been measured.
  - None of these is a measurement.
- Basic latency and browser end-to-end latency (extraction, queueing, processing, persistence, rendering) have not been measured.

## 5. Status of the directive's optimisation items

| Item | Status |
|---|---|
| Parallel red flags with per-part verification | Built, flag `ANALYZER_FORENSIC_REDFLAG_PARTS=2`, tested; unmeasured |
| Parallel chronology with whole-document context | Built, flag `ANALYZER_FORENSIC_CHRONOLOGY_PARTS=2`, tested; unmeasured |
| Selective Sonnet | Built, flag `ANALYZER_FORENSIC_LIGHT_SECTIONS`; Opus enforced for red flags, thresholds and verification; unmeasured |
| Basic → Forensic reuse | Audited, not built: no Basic section matches its Forensic counterpart (6 vs 10 red flags, 15 vs 25 chronology entries, Sonnet vs Opus), and overview and guidance are off the critical path, so about 0 s gain |
| Progressive rendering | The overstated progress label is fixed. Provisional content during queued Forensic jobs is not built: it needs partial-section storage, a status-endpoint change and UI |
| Browser end-to-end measurement | Not done; needs authorised infrastructure |

## 6. Prerequisites before any deployment (not run; not authorised)

- Executor deploy: the repo config now sets `ANALYZER_FORENSIC_OUTPUT=compact` (verified absent from the deployed worker). The deploy needs separate approval.
- Ledger migration `supabase/migrations_pending_approval/create_navigator_analysis_ledger.sql` is unapplied. Applying
  it to the staging database is a live migration and needs approval.
- Production reads the staging-named database `nxfhvebzzobegubefcda`. This is verified from the live Cloudflare Pages and executor configuration (read-only, 2026-11-28).
