# Campaign analytics: design, privacy rules and rollout

Status: **prepared, OFF by default, not deployed.** Nothing is enabled in production.

## What measures what

| Question | Measured by | Enabled by |
|---|---|---|
| Traffic and referrers | Cloudflare Web Analytics (cookieless, Cloudflare-native, no cost) | Owner turns it on for the Pages project in the Cloudflare dashboard |
| Campaign attribution (Facebook, YouTube, Instagram, TikTok) | UTM tags on campaign links, captured on first visit as first-touch attribution | `VITE_ANALYTICS_ENABLED=true` and visitor consent |
| Registrations | `signup_completed` event (campaign-level, no identity) | Same flag. Hook point listed below |
| Analyzer use, free vs paid | `analysis_completed` with `tier` = `free` or `paid` (from the account tier already loaded in the client) | Same flag. Hook point listed below |
| Purchases | `purchase_completed` with an optional bounded amount in cents | Same flag. Hook point listed below |

Ad-platform pixels (Meta Pixel, TikTok Pixel, Google/YouTube tag) and server-side Conversions APIs are **not built and remain off**. See the tradeoffs below.

## What is built

- `shared/campaignAnalytics.ts`: the schema. Event names, route labels, UTM slug rules, the sanitizer and the storage mapping. Shared by browser and server.
- `functions/api/analytics-event.ts`: `POST /api/analytics-event`. It validates strictly, drops crawler, uptime and tool traffic, inserts into the D1 table `campaign_events` through the `CAMPAIGN_DB` binding, and returns 204. It is a no-op when the binding is absent.
- `src/lib/analytics.ts`: browser helpers (`setAnalyticsConsent`, `captureFirstTouch`, `trackEvent`). They do nothing without the build flag and consent.
- `wrangler.pages.jsonc`: no analytics binding yet. The D1 binding needs a database id from provisioning (see below), so it is not added until that exists. Nothing in the repo deploys a database.
- Tests: `tests/security/campaign-analytics.test.ts` (29 tests) and `tests/security/analytics-client-consent.test.ts` (5 tests).

## Storage and dashboard

- Table: `d1/analytics/0001_campaign_events.sql` (staging first). The database has CHECK constraints so it refuses events outside the allowlist, even if the endpoint were bypassed.
- Provisioning (owner or coordinator): create a staging D1 database, apply the migration, then add `d1_databases` with the new database id as `CAMPAIGN_DB` to `wrangler.pages.jsonc`. Verify the staging database is separate from production before enabling.
- Admin dashboard: the Analytics section of the admin console, backed by `GET /api/admin/campaign-analytics?start=YYYY-MM-DD&end=YYYY-MM-DD` (default: last 30 days, at most 366 days). It shows pageviews, registrations, free and paid analyses, campaign sources and conversion rates. Revenue, pending payments and access codes come from the existing payment routes, not from analytics.
- Known limits: pageviews are not unique people (no visitor identifiers). Analyzer failures are not recorded yet (only completions are wired). Reported purchase value is client-reported, so verified revenue is always taken from the payment ledger.

## Hard privacy rules (enforced in code and tests)

1. **Allowlist only.** The sanitizer rejects any unknown key, event, route or value. Rejection means a 400 and nothing is stored. It never silently strips fields.
2. **Never stored:** case content, document text, names, emails, phone numbers, addresses, child details, free text, user or session IDs, IP-derived data, full URLs, query strings and hashes, `utm_term`.
3. **Campaign values are slugs only** (`a-z0-9-`, max 40 characters), and anything shaped like an email, phone number or URL is refused even if it matches the slug pattern.
4. **Routes are labels, not URLs.** `/document-analyzer?file=…` is stored as `/document-analyzer`. Case workspaces, the professional workspace, admin and invitation routes are stored as `other`.
5. **No cookies, no user identifiers.** Attribution lives in `localStorage` only after consent, and withdrawing consent deletes it.
6. **Analytics never breaks a user flow.** Failed writes are dropped, and the endpoint always answers with a generic status.

## Ontario and Canadian privacy notes

- PIPEDA and the Ontario expectations apply to personal information. The stored data here is aggregate campaign counts with no identifiers, which is the minimum needed to measure campaigns. Parents are in sensitive situations, so the aim is to collect as little as possible.
- Local storage of first-touch UTM values is tracking-adjacent. Consent is therefore required before it is written, and the design treats consent as the gate.
- **Before enabling in production:** a consent notice must be shown and the Privacy Policy (`/privacy`) must describe the campaign measurement. Those texts need Chris's approval. This is an external-facing change.

## Tradeoffs of ad-platform pixels (recommendation: do not enable yet)

- **Meta, TikTok and Google pixels** give better ad optimization, but they send visitor data to third parties, including on pages a parent may be reading about a child-protection matter. They also normally require a cookie banner that blocks loading until consent. Their use with this audience carries reputational and privacy risk that outweighs the gain at current volume.
- **Conversions APIs** send server-side events to ad platforms. They need hashed identifiers (email or phone), which this design deliberately does not collect, so they would break the privacy rules above.
- **Recommended instead:** use the UTM links and the first-party counts above to see which platform produces registrations and purchases. Revisit pixels only after a privacy review and an explicit owner decision.

## Rollout steps (all need owner approval where marked)

1. Owner enables Cloudflare Web Analytics for the `cyfsa-navigator-git-staging` Pages project in the Cloudflare dashboard. This is free and cookieless. *(owner)*
2. Staging deploy of this branch, then a staging check: POST a valid event and an invalid one to `/api/analytics-event`, and confirm a 204 and a 400. *(needs a staging deploy approval)*
3. Owner reviews the consent notice and the Privacy Policy text. *(owner)*
4. Wire the events at these points, each as a one-line `trackEvent` call after the existing success path. The auth, payment and analyzer logic is not changed:
   - `signup_completed`: after the signup success branch in the sign-up flow (`src/App.tsx` `/signup` route).
   - `analysis_completed` (with `tier`): on the document analyzer's single-file completion. The tier is omitted when the account balance is not loaded, rather than guessed.
   - `purchase_completed`: on the existing purchase-confirmation page, with the amount passed as `valueCents`.
5. Call `captureFirstTouch()` once on app start, and `trackEvent('page_view')` on route change. Both are no-ops until consent is granted.
6. Owner sets `VITE_ANALYTICS_ENABLED=true` for staging only, and checks the staging database. *(owner)*
7. Production enablement needs Chris's explicit approval, plus a production deploy approval.

## Open items and blockers

- The consent banner UI is not built. This is deliberate: its wording needs Chris's approval.
- The Privacy Policy update needs Chris's approval.
- Steps 4 to 5 (wiring the events into the signup, analyzer and purchase flows) are not done. They touch flows the project rules say to preserve, so they should be a follow-up PR reviewed on its own.
- The D1 database and the Cloudflare Web Analytics toggle are not provisioned or verified against the live Cloudflare account. Provisioning needs owner or coordinator approval and a staging-scoped token.
