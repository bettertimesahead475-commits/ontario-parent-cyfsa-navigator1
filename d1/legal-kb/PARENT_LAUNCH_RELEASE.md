# General Legal Assistant: expanded reviewed parent starter

Candidate only. No automatic migration or production enablement. Based on repository commit `2ccbe895f3411f7ed43153283e5ee5cad55f40c7`.

## Seed and explicit opt-in

1. Verify the intended isolated D1 target and confirm the official source snapshot is still the one reviewed. Keep the existing seven rows from `seed-on-cyfsa-part-v-starter-2026-12-06.sql`.
2. Send the two statements in `seed-on-parent-launch-support-2026-12-08.sql` together as one D1 batch. No `BEGIN`/ `COMMIT` in the statements. Reapplying does not overwrite existing rows. Investigate conflicts; don't delete or replace a conflicting row to force activation.
3. Check the expected row identities, metadata and hashes in `parent-launch-reviewed-manifest.json`. The candidate route independently requires all sixteen exact rows, with both content and metadata hashed. One missing, wrong, or superseded row blocks the released endpoint before writes. Unknown configured versions fail closed. Other corpora (including document review, staging and temporal imports) are not candidates in either verified mode.
4. Opt in by setting `LEGAL_CHAT_VERIFIED_CORPUS_VERSION=on-parent-launch-support-2026-12-08` on the candidate deployment only. Existing feature, account and store gates remain required. Both verified versions use no model provider even if the model flag is true. Switch back to `on-cyfsa-part-v-starter-2026-12-06` for the seven-row verified rollback; do not unset the variable to roll back.

## What it covers

* The seven original CYFSA sections remain, plus sections 78, 87(8), 93, 96, 97, 98, 100 and 105, reviewed against [Ontario e-Laws CYFSA](https://www.ontario.ca/laws/statute/17c14) on December 8, 2026 (consolidation beginning July 1, 2026).
* Adds Family Law Rules **subrule 33(6)**, affidavit evidence at a temporary care and custody hearing unless the court orders otherwise, reviewed against [Ontario e-Laws Family Law Rules](https://www.ontario.ca/laws/regulation/990114) on December 8, 2026 (consolidation beginning September 18, 2026). The document-review Rule 33(6.1) row concerns status-review service, not affidavit evidence. If an independent temporal import contains Rule 33(6), it remains outside this route; the corpus makes no claim about when this subrule originally commenced.
* All sixteen rows are editorial plain-language summaries, not statutory wording. Database dates are conservative snapshot floors, not commencement dates or historical versions. General chat gives source information only, not personalized conclusions, document assessment, complete deadline calculations, Charter or SCC analysis, or an exhaustive statement of Ontario law. Document review remains separate.

| Synthetic question | What a useful source-grounded answer says |
| --- | --- |
| Does hearsay count as admissible evidence? | CYFSA s. 93 permits relevant statements or reports to be admitted; admission isn't proof and doesn't decide weight. |
| Can I post on social media? Is there a publication ban? | CYFSA s. 87(8) prohibits public sharing of information identifying the listed people; removing names alone may not remove identifying details. |
| What does subsection 98(2) say? | CYFSA s. 98 distinguishes a court order from a Society request; an assessment must be necessary and the requested evidence not otherwise available. |
| What kind of evidence does Rule 33(6) require? | Family Law Rules r. 33(6) makes affidavits the default in a temporary care and custody hearing unless the court orders otherwise. |
| Is affidavit evidence required under Rule 33(6.1)? | General chat does not match that exact rule; it does not substitute Rule 33(6). |

No real client cases or paid calls are required for candidate testing.
