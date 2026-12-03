# Specification: privacy-first analytics and conversion tracking

Status: implemented on `feature/privacy-first-analytics-20261203` (from release candidate `f06bdde`). **Off by default.**
Not deployed. No production migration applied. The release candidate (`fix/parent-report-20261201`, PR #225) is not modified.

Task register: T-27 (see `engineering/TASK_REGISTER.md`).

## 1. Audit of existing capability (2026-12-03)

| Source | Finding | Decision |
|---|---|---|
| Cloudflare Web Analytics | Not installed. No beacon token in `index.html` or the Pages build. Owner must create the free site token in the Cloudflare dashboard. | Recommended for traffic (unique visitors, page views, referrers, devices, countries, performance). Owner step; no snippet is added by this branch. |
| Cloudflare dashboard traffic | Available to the owner now (free). | Used for unique visitors, which this app does not measure itself. |
| Vercel Web Analytics / Speed Insights | Removed from the Cloudflare site (T-17, `002ba9a`). The Vercel host is not serving production. | Not reused. |
| Application instrumentation | `src/utils/telemetrySanitizer.ts` strips invitation tokens from URLs for a Vercel collector. No event pipeline exists. | Reuse the sanitizing approach. No event pipeline is reused. |
| Firebase | Used for sign-in only (`verifyFirebaseRequest`). No Firebase Analytics. | Not used (it would add cross-site identifiers). |
| Payment records | `payments` table: `reference_number`, `amount`, `plan`, `status` (`pending`, `approved`, `activated`, `rejected`, `expired`), `submitted_at`, `approved_at`. | Authoritative source for revenue. |
| Refunds | Written to the admin audit store (Storage), not to the `payments` row. The `payments` table cannot show refunds. | Refunds reported as **unavailable** from SQL; only refunds visible in the supplied data are counted. Documented limitation. |
| Registration and usage | `accounts`, `free_usage`. No event history. | Registrations counted from ingested events only. |
| Owner administration | `requireAdmin` (Firebase sign-in plus allowlisted admin email). | Reused for the owner summary and export. |
| UTM helper | `api/services/marketing/utm.ts` tags outgoing social links. Not a reader. | Campaign naming aligned with it. The new sanitizer is stricter. |

## 2. Scope and principles

- **Non-blocking.** The ingest endpoint always returns `204` and never reads or writes customer workflow state. A failure is swallowed. Registration, uploads, analyzers, reports, checkout and payment confirmation do not call analytics on their critical path.
- **Default off.** `ANALYTICS_ENABLED` must be exactly `"true"` to store events. The client helper is compiled only when `VITE_ANALYTICS_ENABLED` is `"true"`.
- **No persistent individual identifiers.** No cookies, no fingerprinting, no user IDs, no IP address stored. Country comes from the edge header and is stored at country level only.
- **No sensitive data.** Events contain only: an allowlisted event name, an allowlisted page key, a sanitized campaign, a device category, a country code, and a timestamp. Strict schema: any unknown field rejects the event.
- **Authoritative revenue.** Revenue comes from `payments`, never from checkout initiation. Settlement logic is unchanged.

## 3. Events (allowlist)

| Event | Source | Notes |
|---|---|---|
| `page_view` | client | Page key only (allowlisted) |
| `registration_completed` | client, after success | Success only |
| `free_scan_started` | client | |
| `free_scan_completed` | client, after success | |
| `checkout_initiated` | client, when the payment request is created | Not revenue |
| `institutional_inquiry_submitted` | client, after success | |
| `sponsorship_inquiry_submitted` | client, after success | |

Confirmed purchases, refunds and pending payments come from `payments` and the audit store, not from events. This avoids double counting.

Duplicate handling: the server treats events as countable as sent. Client de-duplication is per page load for `page_view`. Revenue is de-duplicated by `reference_number`.

## 4. Pages (allowlist)

Only these page keys are accepted: `landing`, `pricing`, `analysis_example`, `cas_powers_rights`, `privacy`, `data_deletion`, `free_scan`, `registration`, `checkout`, `institutional`, `sponsorship`, `other_public`. Any other value is stored as `other_public`. No raw paths are stored.

## 5. Campaign attribution

Parameters accepted: `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, `utm_term` (term only when a slug).

- `utm_source` must be one of: `youtube`, `facebook`, `instagram`, `tiktok`, `organic_search`, `institutional_email`, `partnership`, `direct`.
- `utm_medium`: `^[a-z0-9_]{1,40}$`.
- `utm_campaign`, `utm_content`, `utm_term`: `^[a-z0-9_-]{1,60}$`. Values containing `@`, spaces or other characters are rejected.
- Rejected values are dropped, and the rejection is counted, not stored. Dropping is per field; a page view is still counted.

Example: `https://cyfsanavigator.com/?utm_source=youtube&utm_medium=organic_video&utm_campaign=parent_education&utm_content=affidavit_explained`

### Attribution limits (must be stated in every report)

- Attribution is **per page view** only. Nothing is stored in the browser, so a registration or purchase days later is **not** linked to the campaign that brought the visitor. Revenue therefore appears as "unattributed" in this version.
- Campaign attribution for revenue requires a later, separately approved design (a stored, non-identifying campaign key on the registration or payment). Until then the dashboard reports campaign-level revenue as **unavailable**, not zero.
- UTM values are self-declared by links; they can be wrong or missing.

## 6. Revenue derivation (from `payments`)

- Confirmed: `status` in (`approved`, `activated`), counted once per `reference_number`.
- Pending: `status = pending` with `submitted_at` within the last **24 hours**.
- Abandoned checkout: `status = pending` and `submitted_at` older than **24 hours**. Abandoned checkouts are never revenue.
- Refunds: only refunds present in supplied data are subtracted. The summary reports `refunds: "unavailable"` when refund data cannot be read from the authoritative store, rather than assuming zero.
- Gross confirmed, refunds, net collected, count by plan, average transaction value, and daily/weekly/monthly totals by `approved_at`.
- Revenue by campaign: reported as unattributed in this version (see section 5).

## 7. Owner dashboard and exports

- Endpoint: `GET /api/analytics/summary?from=YYYY-MM-DD&to=YYYY-MM-DD&period=day|week|month&format=json|csv`. Requires a verified admin (`requireAdmin`). Range capped at 400 days.
- Returns totals, conversion rates, revenue, traffic by source, campaign performance, inquiries, and time series.
- Zero activity is shown as `0`. Unavailable data is shown as `null` with a reason. The two are never conflated.
- CSV and JSON export contain only aggregates: reporting period, campaign identifiers, traffic, conversion totals, revenue, attribution limitations and data freshness. No customer identity, authentication identifier, case information or individual history.
- **Dashboard UI: not implemented in this branch.** The JSON endpoint is the data contract for a dashboard page to be built and reviewed separately.

## 8. Privacy and Canadian obligations

- The data collected is aggregate and non-identifying. It is not personal information on its own, but it is collected alongside a child-protection service and must be treated with care.
- Reviewed before launch by the owner (not legal advice): update the privacy notice to describe page-view counts and campaign tags; provide no third-party sharing; avoid advertising pixels.
- Retention: events are deleted after **400 days** by a scheduled SQL job (see the migration file). Revenue is derived from `payments`, which has its own retention.
- Access: only the service role writes; only verified owner admins read through the endpoint. Row-level security is enabled with no policies.
- Deletion requests: no per-person data exists in the event table, so deletion requests are answered from `payments`/`accounts`, not analytics.

## 9. Deployment, migration and rollback

- Migration (pending, not applied): `supabase/migrations_pending_approval/create_analytics_events.sql`, with `.preflight.sql` and `.down.sql`.
- Enable on Cloudflare only after owner approval: set `ANALYTICS_ENABLED=true` as a Pages variable. Leave it unset to disable.
- Rollback: unset `ANALYTICS_ENABLED`. Events stop being stored immediately. The `.down.sql` drops the table only when empty, or with explicit owner approval.
- The release candidate is unaffected: no existing handler, analyzer, payment or queue code is modified.

## 10. Testing

Offline only (`api/analytics.test.ts`): event validation and rejection, sensitive-field exclusion, campaign sanitization, revenue dedupe, pending vs abandoned windows, refund unavailability, zero vs unavailable, aggregate and CSV export, owner authorization (401/403), range limits, and ingest failure isolation (always 204).
