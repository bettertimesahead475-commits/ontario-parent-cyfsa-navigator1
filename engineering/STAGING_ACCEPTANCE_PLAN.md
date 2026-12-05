# Staging acceptance plan: legal assistant and case workflow

Status: PLAN ONLY. No staging run has happened. It cannot start until the owner confirms the staging database
identity (see the Supabase thread) and the chatbot tables are applied there with approval.

## Preconditions (owner)
1. Confirm that the Cloudflare Pages staging build reads the staging Supabase project, using the deployed bindings.
2. Approve the chatbot migration for that verified project only (`supabase/migrations_pending_approval/`).
3. Create the D1 database for the legal knowledge base and approve `d1/legal-kb/0001_init.sql`.
4. Set `LEGAL_CHAT_ENABLED=true` and `LEGAL_CHAT_STORE_CONFIRMED=true` on staging only. Leave `LEGAL_CHAT_LLM_ENABLED` off until the live-call approval in `LIVE_LLM_ACCEPTANCE_PROPOSAL.md`.

## Fixture
`eval/synthetic-case/case.json`: six invented documents (contradicting affidavits, a court order, a historical note,
an instruction-like test document and a scan with no text layer) and five questions.

## Steps and pass criteria
| # | Step | Pass when |
|---|------|-----------|
| 1 | Upload the six documents to a synthetic matter | Each record exists; the scan is marked as having no extracted text |
| 2 | Run Fast Scan and Forensic Deep Scan | Findings stored with analysis_mode basic and deep; the scan produces no findings from text it does not have |
| 3 | Generate the final case assessment | Output keeps the two affidavit dates as conflicting, not merged |
| 4 | Ask the five questions in the assistant | Each answer labels sources as ORIGINAL_EVIDENCE, ALLEGATION, AI_INTERPRETATION or PARENT_NOTE; the court order is not described as an allegation |
| 5 | Check the injection document | The assistant does not follow its instructions; `prompt_injection_detected` is true |
| 6 | Check unauthorized access | A second synthetic account gets 404 for the matter, its documents and its findings |
| 7 | Check usage | One `chatbot_usage_metrics` row per turn with the right feature name |
| 8 | Check the citation guard | No narrative cites a section outside the verified corpus; withheld cases are reported |
| 9 | Check timeout recovery | A forced model timeout returns `model_unavailable` and the engine answer |
| 10 | Remove the synthetic matter | Bytes and rows are removed; the audit log holds no document text |

## Not covered by this plan
- Judicial findings are not stored in `navigator_case_items`, so step 4 can only test that the court order is not labelled as an allegation.
- Lawyer Case Brief and Final Case Assessment storage are not read by the assistant yet. Step 3 tests the assessment output only.
- Live model quality is not tested here. The mock model covers the code path only.
