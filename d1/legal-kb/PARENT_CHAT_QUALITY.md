# Parent Legal Assistant: release checks

The target is excellent support for Ontario parents, not a claim of being in the top 0.05%.
The public assistant uses the pinned, reviewed Ontario corpus. It is not a lawyer, does not decide
what happened in a family, and does not ingest or retrieve case files. These tests are a release floor,
not evidence of a percentile ranking or legal review.

## Required public-chat behaviour

- Understand everyday descriptions without a section number. Answer the question first, with short
  sentences. Explain a legal term the first time it matters. Give one practical next step and ask one
  focused question only if the answer depends on it.
- Use a checked source for each legal explanation. Don't infer a date, an order, a missed deadline,
  a legal outcome or that an allegation was proven. Distinguish the temporary order from the final outcome.
- Preserve the source and next step when a conversation is reopened. Only reuse short, allowed
  topic markers after verifying the session owner. A new or unrelated conversation has no inherited context.
- Do not accept supplied message history, case documents, or cross-account context in the public chat.
  If the legal source, jurisdiction, or applicable date cannot be checked here, say so and don't guess.

The synthetic rubric is executable in `api/legalIntelligence/legal-chat-route.test.ts`;
the browser acceptance is in `e2e/legal-assistant-starter.spec.ts`.

## Before claiming performance beyond these checks

Use a blinded, independently lawyer-reviewed set of withheld scenarios and separately test task success,
readability, citation-to-claim support, case-context fidelity, and safe handling of uncertainty. Run the
same questions, documents and scoring conditions against named comparators. Without that evidence,
say which workflows were tested and don't claim a ranking. Case Binder grounding, exact page attribution,
consent and account isolation require their own hosted synthetic acceptance before turning on document chat.
