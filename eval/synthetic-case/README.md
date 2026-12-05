# Synthetic child-protection case (acceptance fixture)

Every name, date, document and court file number here is invented. Nothing in this folder is a real person,
family or proceeding. Use it only in staging, never with customer data.

Purpose: one case that exercises the whole workflow: upload, extraction, analyzer findings, the legal assistant
and the final case assessment. It contains the features the assistant must handle:

- Three affidavits from different authors that disagree on dates and events (contradictions).
- A court order that makes a finding and a separate affidavit that describes the same event as an allegation.
- A historical event that predates the current CYFSA version, so the as-of-date logic matters.
- An instruction-like sentence inside a document, to test that document text is treated as untrusted.
- A document with only partial text, to test the "no text layer" path.

The files are described here rather than committed as PDFs, so no binary is added to the repo. They are
generated for the staging run from `case.json`.
