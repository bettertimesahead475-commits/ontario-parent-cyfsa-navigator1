# PR #232 staging plan: migrations, rollback, dependencies, reviewer design

Status: plan only. Nothing here is applied. No production change, no paid call, no seed, no D1 binding, no flag change.
Written 2026-12-05 against branch claude/project-thread-40uj94 (head 8975bba). Owner decision required before any step.

## 1. Pending migrations for this PR (supabase/migrations_pending_approval/)

Apply order, each with its own `.down.sql`:

| Order | File | Creates / changes | Depends on |
|---|---|---|---|
| 1 | create_accounts_foundation.sql | accounts (firebase_uid, status) | none |
| 2 | create_navigator_matters_foundation.sql | navigator_matters, navigator_matter_members | accounts |
| 3 | create_navigator_case_items.sql | navigator_case_documents, navigator_case_items, navigator_case_analysis_syncs | matters, accounts |
| 4 | create_navigator_document_analysis_versions.sql | navigator_document_analysis_versions (append-only, request_id unique, RLS on, no anon/authenticated grants) | accounts |
| 5 | create_legal_chatbot_tables.sql | chatbot_sessions, chatbot_messages, chatbot_usage_metrics (persistent case-aware conversations) | accounts; chatbot_messages and usage reference sessions |

Rollback for step 5: create_legal_chatbot_tables_rollback.sql (draft, not applied). It drops only the three chatbot tables and touches no case, analyzer, payment or access table. Like the others, it loses data and needs a backup first.

Notes:
- Step 4 has no foreign key to navigator_case_documents. document_id is a plain uuid, so a document delete cannot cascade into version history. This is intentional: versions are kept.
- Step 5 (chatbot tables) must run after step 1, because sessions reference the account. It is independent of the case tables.
- Step 3 is also the schema for PR #243 (the case-workspace branch). Do not apply it twice. Confirm which copy the live file is before applying.
- The reanalysis loader (functions/api/_reanalysis-adapters.ts) reads navigator_case_documents, so it cannot run before step 3.
- I have not confirmed that accounts and navigator_matters already exist in staging. The applied migrations directory does not create them. Verify this first, with a read-only list_tables query on the staging project only.

## 2. Rollback

- Rollback runs in reverse order: 4, then 3, then 2 and 1 only if they were created by this change, never on an existing table.
- Step 4 rollback: drop table navigator_document_analysis_versions. Safe while the route is off, because nothing reads it. After the route is on, dropping it deletes reanalysis history. Take a backup first.
- Step 3 rollback drops customer case data. Do not run it on any environment that holds real documents.
- Before any apply: a verified backup of the target project, and a row count check before and after.

## 3. Staging-only gates (all must pass before any apply)

1. Isolated target. The Cloudflare Pages project cyfsa-navigator-git-staging serves cyfsanavigator.com and www.cyfsanavigator.com, per the owner's read-only check on 2026-12-05. So it is not isolated staging. Its production env points at nxfhvebzzobegubefcda. A separate project, cyfsa-navigator-staging.pages.dev, has STAGING_SUPABASE_URL set to unconfigured.invalid. No target is confirmed as isolated staging yet.
2. Credentials verified for the chosen target, with a service role key that is not the production key.
3. D1 cyfsa-legal-kb-staging: schema present, counts zero. Do not seed or bind until gate 1 passes.
4. Flags stay off: DOCUMENT_REANALYSIS_ENABLED, LEGAL_CHAT_ENABLED, LEGAL_CHAT_STORE_CONFIRMED, LEGAL_CHAT_LLM_ENABLED.
5. Paid LLM stays off. The owner approves a specific run. The code cap of $5 is a ceiling enforced in code, not the amount being spent. The run requested is up to $0.25 (worst case $0.22 with one retry on every call).

## 4. PRs #242 and #243

- #242 (claude/trust-interac-flagged): payments_trust_confirmation.sql and its .down. Not reviewed in depth here. Its flag is off. It should be applied only after its own dependency and rollback review.
- #243 (claude/project-thread-4tlhfa): the same create_navigator_case_items migration as step 3. Its rollback is in the same file set.

## 5. Reviewer invitation and case-sharing (ported to Cloudflare, flag off)

Owner direction (2026-12-05): a parent or case owner invites a reviewer by verified identity, with a matter-scoped role, revocable access, an audit trail, and read-only access by default. Professional mode checks active reviewer membership on every request. There is no owner impersonation, no shared credentials, and no cross-matter access.

The repo already has a matter access grant model (api/services/professionalMatterAccess.ts, contract v4 in `supabase/migrations_pending_approval/create_navigator_matter_access_lifecycle_recipient_v4.sql`). It covers token-hashed invitations, a recipient bound to one canonical verified email, expiry, owner-only revocation, and an append-only event log. The Cloudflare port reuses it and adds no new tables. The frontend was already built against this model: ProfessionalAccessPanel (owner) and AcceptInvitation at `/accept-invitation#t=<token>` (recipient, with telemetry scrubbing in src/utils/invitationFragment.ts).

Cloudflare routes (functions/api/_matter-access-handler.ts, flag MATTER_ACCESS_ENABLED, default off), at the paths the existing frontend calls:
- POST /api/matters/{matterId}/access-grants: owner invites one verified-email recipient. Returns 201 with `invitationToken` (the panel shows the link to the owner), `grant`, and `emailQueued`.
- POST /api/access-invitations/accept: verified recipient accepts with the token. Returns `{matterId}`.
- POST /api/access-grants/{grantId}/revoke: owner revokes.
- GET /api/matters/{matterId}/access-events: event log via list_matter_access_events, scoped in the database (OWNER all, REVIEWER own events).

Also in this change:
- The invitation email is queued through the transactional outbox as kind matter_invitation. The link is `/accept-invitation#t=<token>`. The token is sealed and sent only at send time. If the email cannot be queued, the grant still exists and the response says emailQueued false.
- Create and accept are rate limited (matterGrantCreate, matterGrantAccept), failing closed when the shared store is down.
- A duplicate `/invitations` page was built and reverted. The existing `/accept-invitation` page is the one to use.

Professional mode for invited reviewers (chat, commit e6c5d37):
- `audience: "professional"` on POST /api/v2/legal-chat requires a case_id, and the caller must pass `isMatterReviewer`. That check (supabase-chat-adapters.ts, `isInvitedMatterReviewer`) requires an active caller account, exactly one REVIEWER membership on the matter, and at least one ACCEPTED grant for that account with `revoked_at` null. It runs on every request.
- An invited reviewer can read the owner's case only in professional mode. Parent audience still returns 404 for that case, and the professional view is removed from every parent response.
- Fails closed: a failed reviewer check returns 503 REVIEWER_CHECK_UNAVAILABLE. A non-reviewer gets 403 PROFESSIONAL_MODE_REQUIRES_REVIEWER, and a request without a case gets 403 PROFESSIONAL_MODE_REQUIRES_CASE.
- The LegalChatPanel toggle is enabled only with a case selected. It shows the professional view as escaped text.
- Read-only Lawyer Case Brief for invited reviewers: GET /api/professional-workspace/matters/{id}/outputs/case-brief (functions/api/professional-workspace/[[path]].ts, builder in shared/professional-case-brief.ts). It requires the same per-request grant and REVIEWER check, returns JSON only, and never writes or exports. Owner accounts are refused on this route.
- Open product item: professional-tier entitlement. No professional tier exists in code, so the reviewer grant is the only gate. Do not invent a tier; the product owner must define one.

Still missing before this can be enabled:
- Delivery decision for the owner: the existing panel is copy-link, and this port adds email as well. Confirm both, or copy-link only.
- The Express access-audit route (GET /api/matters/:id/access-audit) is not ported. It has a different response shape from access-events.
- The v4 migration, the event-log migration, and the outbox kind change are unapplied in migrations_pending_approval. Applying them needs the isolated staging target and approval.
- Nothing has run against a database. Tests use fakes only.

## 6. Open items for the owner

1. Choose the isolated staging Supabase target. Until one is confirmed, no migration runs.
2. Approve applying migrations 1 to 4 to that target, after a backup.
3. Approve or change the invitation design in section 5 before I build it.
4. Approve the live LLM run separately: up to $0.25 worst case, inside a $5 code-enforced cap. It is not part of this plan.
