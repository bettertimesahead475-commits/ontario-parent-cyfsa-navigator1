# Payment check cron (Cloudflare Worker)

Replaces the Vercel cron `/api/admin/check-payments` (every 2 minutes). Cron-only: there is no public route.
Deployment is **not** approved. Do not run `wrangler deploy` until the owner approves the cutover.

## Secrets (names only, never values)

Set with `npx wrangler secret put <NAME> --config wrangler.payment-check-cron.jsonc`.

| Secret | What it is | Used for |
|---|---|---|
| `GMAIL_OAUTH_CLIENT_ID` | OAuth 2.0 client id (Web application) | Both grants |
| `GMAIL_OAUTH_CLIENT_SECRET` | OAuth client secret | Both grants |
| `GMAIL_REFRESH_TOKEN` | Refresh token with `gmail.modify` | Reading the inbox and labelling processed mail |
| `GMAIL_OAUTH_REFRESH_TOKEN` | Refresh token with `gmail.send` | Sending admin alerts (same token the transactional outbox uses) |
| `GMAIL_SENDER_ADDRESS` | The Gmail address that sends alerts | `From:` header |
| `SUPABASE_URL` | Project URL of the environment this Worker serves | PostgREST calls |
| `SUPABASE_SERVICE_ROLE_KEY` | Service-role key for the same project | PostgREST calls |

Optional plain variables: `PAYMENT_EMAIL` (default `chris@cyfsanavigator.com`) and `ADMIN_ALERT_EMAIL` (alert recipient, defaults to `PAYMENT_EMAIL`).

**Database target:** confirm `SUPABASE_URL` against the deployed binding before setting it. Do not infer it from a project name. Migrations stay on hold until this is verified.

## Google OAuth configuration (owner, once; free)

1. Google Cloud Console → create or pick a project → enable the **Gmail API**.
2. OAuth consent screen: user type **External** (or Internal if the sender is a Workspace account), app name "CYFSA Navigator", support email the owner. Add the owner's Gmail as a **test user** while the app is in Testing.
3. Scopes to request:
   - `https://www.googleapis.com/auth/gmail.modify`
   - `https://www.googleapis.com/auth/gmail.send`
4. Credentials → Create OAuth client ID → **Web application**. Add `https://developers.google.com/oauthplayground` as an authorised redirect URI. The Playground can then mint refresh tokens without a callback route in this app. (The Express callback in `api/services/gmailAgent.ts` exists only on the retired server.) Copy the client id and secret into the secrets above.
5. Consent: in the Playground ("Use your own OAuth credentials"), sign in as the sending Gmail account and approve both scopes. Copy the refresh token into `GMAIL_REFRESH_TOKEN` and `GMAIL_OAUTH_REFRESH_TOKEN`. Use one combined grant, or two grants on the same client. Do not save the Playground output anywhere else.
6. Refresh tokens for an External app in Testing expire after 7 days. Publish the consent screen (or move to Internal) before relying on this in production.

Never paste tokens or secrets into logs, source, issues or PR text. The Worker logs only error codes and counts.

## Behaviour

- Duplicate protection: `gmail_processed_messages` by message id, `stale_payment_alerts` by reference number. Both checks **fail closed**: if they cannot be read, no alert is sent for that item.
- A payment match only alerts the owner. Access is granted solely by the owner's admin-secret approval route.
- Known residual risk: if an alert is sent but recording it fails, the next run alerts again. A unique constraint on `gmail_processed_messages.message_id` prevents this.

## Tests

`npx vitest run workers/payment-check-cron` (mocks and an in-memory Google and Supabase fake; no network, no credentials).
