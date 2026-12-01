# Agent B: mandate requirements audit (evidence traceability, case context, Final Case Assessment)

Base: `engineering/integration` `b1d5484`. Read-only code audit; no code changed. Status: **done** (shipped and
tested), **partial**, **missing**, **blocked** (needs an owner decision or input).

## Evidence traceability and extraction

| Requirement | Status | Evidence |
|---|---|---|
| Page boundaries kept for native PDFs | done | `functions/api/_document-extraction.ts` reads each page's text layer (unpdf); `pages[].pageNumber`, `sourceLocation {documentId, fileName, page}`; analyzer text gets `[Page N]` markers (l. 651). |
| Scanned PDF pages OCR'd per page | done | Pages under the letter threshold are split with pdf-lib and sent to Gemini one at a time (header l. 6-8), so each OCR result belongs to a known page. |
| Images / photographs | done | One OCR call; an image is one page. |
| DOCX / plain text: no invented pages | done | `pageAttribution: 'unavailable'`, `pageNumber: null`. No paragraph/section locator yet (partial). |
| Multi-page scans as images | partial | Each image upload is its own page 1; no grouping of several photos into one document. |
| Deterministic quote check (Quick Review / Forensic) | done | `shared/quoteVerification.ts` `locateQuote`; `api/services/analyzerSections.ts:841` sets `quoteVerified`, `quoteVerification`, `quoteLocation {page, offsets}` (`src/types.ts:138-150`). |
| Low-confidence OCR flagged | missing | Gemini OCR returns text only; no confidence value is stored or shown. |
| Printed page vs physical page, paragraph number, bounding boxes | missing | Only the physical page index is stored. pdf.js text items carry positions, but they are discarded. |
| Author/affiant, document date, document type per document | missing | Not captured as structured fields. |
| Clickable reference that opens the original at the page | **blocked** | Originals are not stored anywhere server-side: only extracted text and reports are kept (private `analysis_jobs` bucket). Opening the original needs an owner decision on storing uploads (see Decisions). |
| No private document behind a public URL | done | Only private Supabase Storage, read with the service key after a Firebase UID / matter-owner check (`functions/api/analyze/job/[jobId].ts:84`, `final-case-assessment.ts` `reverifyOwnedMatter`). |

## Case context

| Requirement | Status | Evidence |
|---|---|---|
| Matter with owning account, strict isolation | done | `navigator_matters` / `navigator_matter_members` / `clients`; FCA re-verifies ownership before every read and write. |
| Represented party, applicant/respondent, parents, children and aliases, CAS, workers, proceedings, orders, placements, allegations, objectives | missing | `create_navigator_matters_foundation.sql` comment: "no address/phone/DOB/billing/subscription/opposing-party fields yet, per explicit Phase 3 scope decision." Needs a new pending migration. |
| User can confirm/correct context without changing evidence | missing | Depends on the row above. |

## Final Case Assessment (`functions/api/final-case-assessment.ts`)

| Requirement | Status | Evidence |
|---|---|---|
| Reasons over original sources, not earlier AI reports | done | Prompt is built from saved source texts (l. 191). `priorAnalyses` digests are "Not configured in production". |
| Every point cites sources that exist | done | `validateAssessment` rejects unknown source ids (l. 58-73). |
| Accepts PDFs, scans, Word | missing | Upload is `.txt` only (`FinalCaseAssessment.tsx:100`); server rejects other names. |
| Page-level citations | partial | Every source is stored as `page: 1` (l. 153); the UI says "Text documents are shown as one source page". Not wrong, but multi-page documents cannot be cited by page. |
| Quotations checked | missing | Output has `{text, sources}` only; no quote, so nothing to verify and nothing to highlight. |
| Supporting **and** conflicting evidence per conclusion | missing | One `sources` list per point; no split. |
| Comparable-only contradiction check | partial | `shared/contradictionCandidates.ts` (deterministic: same wording, same day, reports candidates for review only, with alternative explanations) exists and is tested, but `final-case-assessment.ts` does not use it. |
| Fact / judicial finding / allegation / hearsay / opinion / AI inference labels | missing | Not in the schema. |
| Contradiction matrix, allegation register, chronology, placement timeline, compliance, 20-section brief | partial | Sections are `overview, chronology, conflicts, gaps, questions` only. |
| Parent (Grade 10) and counsel formats | missing | One format. |
| No lawyer-approved / affidavit / court-finding framing; no win probability or fitness score | done | Export disclaimer: "not legal advice, not a court filing, and not certified" (`finalAssessmentExport.ts:16`); prompt forbids asserting violations; no scores in schema. |

## Proposed increments (each its own PR, mocked model, synthetic fixtures)
1. **Synthetic multi-document fixture set** - done in this PR: `tests/fixtures/fca-matter/` (affidavit, case note, police report, temporary order, parent letter) and `expected.json` (5 points with type, supporting and conflicting quotes by page; 2 statement pairs). `tests/devin/fca-matter-fixture.test.ts` (8 tests) proves every quote is located `EXACT` on its page and that only the same-day pair becomes a contradiction candidate.
2. **FCA accepts extracted documents:** reuse `_document-extraction.ts` so a PDF/scan/DOCX becomes per-page sources (`page` = real page, `null` for DOCX). API-contract change, needs Claude.
3. **FCA schema v2:** per point `supporting[]` and `conflicting[]` `{sourceId, page, quote}`, an evidence-type label, and server-side `locateQuote` on every quote (unverified quotes shown as unverified, never as evidence). Sections extended toward the 20-part brief.
4. **Two presentations** of the same saved v2 report: parent summary and counsel brief (PDF/TXT), with the existing disclaimers.
5. **Case context** pending migration (parties, children/aliases, CAS, proceedings, orders, placements, allegations), confirm/correct UI. Owner approval before any migration.
6. **Original-document viewer** only if the owner approves storing originals (Decisions).

## Decisions needed from the owner
- **Store original uploads?** Needed for click-to-open-at-page and highlighting. Option: private Supabase bucket, per-owner path, served only through an authenticated function that streams bytes after the ownership check, deletable with the matter. Adds storage of sensitive documents; affects the privacy notice.
- **Model budget for qualifying FCA v2:** increments 1-4 can be built and tested with a mocked model; a real-quality check needs a small number of paid runs on synthetic documents.
