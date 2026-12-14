# Case document retention: draft policy for owner approval

Status: **DRAFT. Not approved. No automatic deletion is active.**

## Current behaviour (enforced in code)
- Original documents, extracted text and the points derived from them are kept until the parent deletes them.
- `retain_until` is left NULL at upload. The retention sweep (`functions/api/_case-retention.ts`) does nothing
  unless it is called with `enforce: true`. No caller does so, and no scheduled Worker is deployed
  (`workers/retention-sweep.ts` and its wrangler config were removed in this change).
- Deletion by the parent is immediate and complete: bytes, derived points, sync records, then the record
  (`removeDocumentRow` in `functions/api/_case-documents.ts`).
- The privacy notice (`PrivacyNoticeTab` section 7) and the deletion page (section 8) say no automatic deletion
  is active and that any future period will be published and announced in advance, with an export opportunity.

## Why no fixed period yet
Child-protection proceedings can run for several years, and a parent may need documents for an appeal or a
later proceeding. A fixed period set without owner review could remove evidence a parent still needs.

## Principles for the approved policy (owner to decide the values)
1. **Active cases are never removed automatically.** A case is active while it has any open proceeding,
   appeal window or pending request, as the owner defines those states.
2. **Customer-controlled deletion** at any time, per document and per case, with a plain description of what is
   removed.
3. **Disclosed periods.** Any automatic period is written in the privacy notice before it takes effect, with
   its start point (for example, case closure) stated.
4. **Advance warning.** The parent is told before any automatic removal, by the means they chose, at a
   minimum of 30 days and a reminder at 7 days (values for owner approval).
5. **Export first.** A full export (original files and extracted text) is available before removal.
6. **Retry-safe removal.** Removal follows the existing bytes-first path, so a failure keeps the record and the
   next run retries it.
7. **No silent loss.** A removal that fails is visible to the parent as failed, never dropped.

## Decisions needed from the owner
- The definition of an active case and of closure.
- The retention period after closure, if any, and whether the parent can extend it.
- The warning periods and channels.
- Whether enforcement is switched on at all before a privacy review.

## Enabling enforcement later (engineering steps, not yet authorized)
1. Owner approves this policy and the privacy notice wording.
2. Set `retain_until` at upload or at case closure according to the approved rule.
3. Add the warning and export steps, with tests.
4. Deploy a scheduled Worker that calls `runRetentionSweep(env, { ..., enforce: true })`, after the owner
   authorizes deployment and the service secret is set.

## Navigator assistant memory (feature-flagged, default OFF)
Navigator memory (`navigator_memory`) holds notes taken from what the parent told the assistant, the parent's quoted
words (`source_quote`), and every earlier version of a corrected note. It follows the same rule as case documents:
**no fixed or automatic retention period.** Nothing is removed on a timer; nothing is kept after the parent deletes it.

What is deleted, and when (all versions and quotes, scoped to the verified Firebase uid, which is text, never a UUID):

| Trigger | What is removed | Where |
|---|---|---|
| Parent deletes one note | The note and its whole correction chain | `navigator_memory_forget_chain` (contract: `engineering/contracts/navigator-memory-sql.md`) |
| Parent chooses "Forget everything" | Every version in that case (or in general notes), active or not; offered even when no note is active | `DELETE /api/v2/navigator-memory?all=true` |
| Parent deletes a conversation | Every version taken from that conversation, before the conversation itself; no earlier version is restored | `purgeSessionMemory`, called by `navigator-history` and `legal-chat-history` |
| Case deletion | Every version for that owner and case | `purgeCaseMemory` (no case-deletion route exists yet; any future one must call it) |
| Account deletion (handled manually by email today) | Every version for that owner | `purgeAccountMemory` (the manual deletion procedure must run it or the equivalent `delete ... where user_id = <uid>`) |

Invited reviewers never read, change or delete the owner's memory: the memory routes need case ownership for reads and
edits, and deletions only ever remove the caller's own rows.

Integration dependencies (Migration Engineer, SQL not in this change): `navigator_memory_forget_chain`, the ownership
checks inside `navigator_memory_apply`, and `on delete cascade` for `source_session_id` / `source_message_id`, so a
conversation removed by any other path cannot leave quotes behind. Until they are applied, keep
`NAVIGATOR_MEMORY_STORE_CONFIRMED` off; single-note deletion answers 503 without the function.
