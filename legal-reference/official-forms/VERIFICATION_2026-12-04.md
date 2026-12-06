# Official Ontario court-form retrieval and verification, 2026-12-04

Scope: Forms 8B, 14A, 33B.1, 33C and 35.1A (Chris's directive, section 9).

## Method

- Source: the official index page https://ontariocourtforms.on.ca/en/family-law-rules-forms/ (fetched 2026-12-04 from the Cloudflare branch build environment).
- Each form's PDF and DOCX were downloaded from the links the index page lists. Files are in `retrieved-2026-12-04/`. SHA-256 values are in `retrieved-2026-12-04/SHA256SUMS.txt`.
- Each DOCX hash was compared with the hashes the repository already pins in `api/services/*SemanticFieldMap.ts`.

## Results

| Form | Official title (index) | Version / effective (index) | Index-listed files | DOCX SHA-256 | Matches repo pin? | Field map in repo |
|---|---|---|---|---|---|---|
| 8B | Application (child protection and status review) | Feb. 1, 2022 / May 1, 2022 | form-8b-feb-2022-en.pdf; form-8b-feb_1_2022-en.docx | 02a5c3fd…c5e7799 | Yes (pinned by 8B semantic maps) | Yes: three frozen passes (admin/child party, requested order, final) |
| 14A | Affidavit (general) | Sept. 1, 2005 / May 1, 2006 | flr-14a-sept105-en-fil.pdf; flr_14a_sept105_en_fil.docx | bfc552bf…1801261 | Yes (form14aSemanticFieldMap) | Yes |
| 33B.1 | Answer and plan of care (parties other than CAS) | Dec. 1, 2020 / March 1, 2021 | form-33b-1-en-dec20.pdf; form-33b-1-en-dec20.docx | 79d718a2…8a6e | No pin exists | **No.** Gap. |
| 33C | Statement of agreed facts (child protection) | March 1, 2018 / April 30, 2018 | form_33c_2018.pdf; form_33c_2018.docx | d73d4f9d…5407b | Yes (form33cSemanticFieldMap, which records the same hash) | Yes |
| 35.1A | Affidavit (child protection information) | Dec. 1, 2020 / March 1, 2021 | form-35-1a-en-dec20.pdf; form-35-1a-en-dec20.docx | 4efdb1ba…28fbcc | Yes (form351aSemanticFieldMap) | Yes |

Titles, version dates and filenames match `api/services/officialFormSourceManifest.ts`, which was observed on 2026-09-22.

## What this verifies, and what it does not

- **Verified:** the five forms are listed on the official index page today, the downloaded DOCX bytes match the hashes the existing field maps were built against (for four of five forms), and the field maps therefore still apply to those bytes.
- **Not verified:** that each version is the current official revision in law. The index lists these as current, but the Ontario Courts site does not itself state currentness. Professional legal validation is still required.
- PDF hashes are recorded, but no field map pins them. The PDF files carry 2026 modification dates. Their bytes may differ from the DOCX, so they should not be treated as the same artifact.
- Form 33B.1 has no field map and no populate or export code. It is the only gap among the five.
- Nothing here signs, swears, files or submits any form. The templates are blank, public government documents, not customer data.

## Not done (blockers for the registry)

1. Staging registry tables (`navigator_official_form_*`) are empty. Seeding them requires a write, which the staging rules do not allow through MCP. The seed needs an approved migration or script.
2. Storage bucket for template bytes does not exist in staging.
3. Form 33B.1 field map: grid-and-caption reading, UNVERIFIED, NOT LEGALLY APPROVED (`api/services/form33b1StructuralFieldMap.ts`). The child table (12–91), caregiver table (92–112) and information table (131–146) are read from their DOCX grids with column spans. Requested-order and claims controls (147–168, except 150 and 167) are caption-level only. Signature (168) and instruction lines (150, 167) stay UNRESOLVED. Professional review is still required.

## Cloudflare wiring added (not deployed)

- `functions/api/official-forms/[[path]].ts`: read-only registry routes (list, verified current version, template metadata). Storage location is never returned.
- R2 template binding is not added to `wrangler.pages.jsonc`. The Pages config test parses that file as strict JSON, so a comment breaks it. The binding stays unconfigured until the owner creates a bucket. No bucket is created or bound.

## Re-verification, same day (later fetch)

- Index: all five rows re-read. Titles, version dates, effective dates and filenames match `officialFormSourceManifest.ts` and the stored files. No discrepancies.
- Files: all ten PDF and DOCX files re-downloaded and compared with the stored copies. All identical by SHA-256.
- Field maps, checked against the DOCX bytes by an independent count of `ffData` controls (ordinal, name and type):
  - 8B: 115 controls, 115 mapped across the three passes, 0 mismatches.
  - 14A: 13 controls, 13 mapped, 0 mismatches.
  - 33C: 46 controls, 46 mapped, 0 mismatches.
  - 35.1A: 68 controls, 68 mapped, 0 mismatches.
- Limit: this checks structure (which control is which, and its type). It does not re-verify the semantic meaning assigned to each control. That needs professional review.
- 33B.1: structural placeholder only, as above.
