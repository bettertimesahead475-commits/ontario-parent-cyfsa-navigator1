/**
 * The scripted Analyzer report for synthetic walkthrough documents. The browser harness (e2e/backend.ts) answers
 * /api/analyze with it, and the isolated QA site does too when QA_SCRIPTED_MODEL is on (functions/api/_qa-scripted-model.ts),
 * so a QA walkthrough never reaches a paid model. Synthetic documents only.
 */

/** Phrases the synthetic documents contain, each with the category the mocked analysis gives it. */
export const MOCK_FINDINGS: Array<{ phrase: string; category: string; explanation: string }> = [
  { phrase: "No warrant was produced to the Respondent.", category: "Procedural concern", explanation: "The affidavit says no warrant was produced to the respondent." },
  { phrase: "A warrant was produced to the Respondent on March 4.", category: "Procedural concern", explanation: "The second record says a warrant was produced on March 4." },
  { phrase: "The parent missed the scheduled visits in March.", category: "Procedural concern", explanation: "The parent missed the scheduled visits in March." },
  { phrase: "The parent attended the scheduled visits in March.", category: "Procedural concern", explanation: "The parent attended the scheduled visits in March." },
  // FairFile's walkthrough files (e2e/fixtures/casecore).
  { phrase: "Sam was left alone in the apartment for about an hour", category: "Allegation", explanation: "A neighbour's report that the child was left alone." },
  { phrase: "Our incident report dated February 20, 2026 is enclosed with this letter.", category: "Missing record", explanation: "The letter refers to an incident report that is not attached." },
  { phrase: "Morgan Lee no longer lives with the family.", category: "Changed circumstances", explanation: "The household has changed since the affidavit." },
  { phrase: "Alex Moreau attended the access visit with Casey on time", category: "Positive record", explanation: "The parent attended the access visit." },
];

/**
 * Dated events the mocked analyzers report, keyed by the sentence in the synthetic document that states them.
 * Each date is stated in the document (the fixtures say all dates are in 2026), so the timeline must reproduce it.
 */
export const MOCK_CHRONOLOGY: Array<{ phrase: string; date: string; event: string; location: string }> = [
  { phrase: "The worker attended on 2026-03-02 and did not show a warrant.", date: "2026-03-02", event: "Worker attended the visit and did not show a warrant", location: "Page 1, paragraph 2" },
  { phrase: "A warrant was produced to the Respondent on March 4.", date: "2026-03-04", event: "Warrant produced to the Respondent (case note)", location: "Page 1, paragraph 1" },
  { phrase: "The parent missed the scheduled visits on 2026-03-09.", date: "2026-03-09", event: "Parent recorded as missing the scheduled visits (applicant's account)", location: "Page 1, paragraph 4" },
  { phrase: "The parent attended the scheduled visits in March.", date: "2026-03-12", event: "Parent recorded as attending the scheduled visits (visit note)", location: "Page 1" },
];

/** Outstanding requirements the record states, each with the wording the mocked analyzer reports. */
export const MOCK_REQUIREMENTS: Array<{ phrase: string; requirement: string }> = [
  { phrase: "Outstanding requirement: the signed warrant", requirement: "Produce the signed warrant and the date it was served on the Respondent" },
  { phrase: "Outstanding requirement: the visit log for March", requirement: "Produce the March visit log showing who attended and when" },
];

/** Wording only a Forensic Deep Scan adds, so the test can prove the deep analyzer ran and its result was kept. */
export const DEEP_ONLY_CHECK = "Deep scan: confirm each dated event against the original court file";

/** Synthetic analysis report for a document, chosen by the text the browser sent. Quotations are copied verbatim. */
export function mockedAnalysisFor(text: string, mode: string, modelUsed = "e2e-scripted"): Record<string, unknown> {
  const deep = mode === "full";
  const redFlags = MOCK_FINDINGS.filter(f => text.includes(f.phrase)).map(f => ({
    category: f.category, explanation: f.explanation, phraseDetected: f.phrase, locationInDocument: "Page 1, paragraph 1", severity: "high",
  }));
  const chronology = MOCK_CHRONOLOGY.filter(c => text.includes(c.phrase)).map(c => ({
    date: c.date, event: c.event, locationInDocument: c.location,
  }));
  const missingEvidence = MOCK_REQUIREMENTS.filter(r => text.includes(r.phrase)).map(r => r.requirement);
  const whatToVerify = deep && redFlags.length > 0 ? [DEEP_ONLY_CHECK] : [];
  return { mode, redFlags, chronology, missingEvidence, whatToVerify, metadata: { modelUsed } };
}
