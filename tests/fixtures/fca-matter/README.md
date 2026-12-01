# Synthetic Final Case Assessment matter (fictional)

Five fictional documents about one fictional family, with `[Page N]` markers as the extractor produces for PDFs.
`expected.json` lists, for each material point, the supporting and conflicting passages (document, page, exact quote)
and the evidence type, plus statement pairs for the deterministic contradiction check. `fca-matter-fixture.test.ts`
proves every quote is located word for word on the stated page, so the set can grade a future FCA output without
model calls. All names, dates and events are invented.
