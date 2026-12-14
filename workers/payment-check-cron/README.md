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

Optional plain variables: `ADMIN_ALERT_EMAIL` (alert recipient, default `chris@cyfsanavigator.com`),
`AUTO_APPROVE_ENABLED` (`"true"` turns on automatic approval, anything else keeps alert-only) and
`TRANSACTIONAL_EMAIL_ALLOWLIST` (optional, limits customer emails to listed addresses for a first live test).

**Database target:** `SUPABASE_URL` must be the project the live site uses. As of 2026-12-06 that is `nxfhvebzzobegubefcda`
(see `functions/api/_supabase-target.ts`). Its two Worker tables do not exist yet: apply
`supabase/migrations_pending_approval/create_payment_check_tables.sql` first (owner approval needed).

## Google OAuth configuration (owner, once; free)

1. Google Cloud Console → create or pick a project → enable the **Gmail API**.
2. OAuth consent screen: user type **External** (or Internal if the sender is a Workspace account), app name "CYFSA Navigator", support email the owner. Add the owner's Gmail as a **test user** while the app is in Testing.
3. Scopes to request:
   - `https://www.googleapis.com/auth/gmail.modify`
   - `https://www.googleapis.com/auth/gmail.send`
4. Credentials → Create OAuth client ID → **Web application**. Add `https://developers.google.com/oauthplayground` as an authorised redirect URI. The Playground can then mint refresh tokens without a callback route in this app. (The Express callback in `api/services/gmailAgent.ts` exists only on the retired server.) Copy the client id and secret into the secrets above.
5. Consent: in the Playground ("Use your own OAuth credentials"), sign in as `ontarioparentassist@gmail.com` and approve both scopes. Copy the refresh token into `GMAIL_REFRESH_TOKEN` and `GMAIL_OAUTH_REFRESH_TOKEN`, and set `GMAIL_SENDER_ADDRESS` to that address. Use one combined grant, or two grants on the same client. Do not save the Playground output anywhere else.
6. Refresh tokens for an External app in Testing expire after 7 days. Publish the consent screen (or move to Internal) before relying on this in production.

Never paste tokens or secrets into logs, source, issues or PR text. The Worker logs only error codes and counts.

## Automatic approval (`AUTO_APPROVE_ENABLED=true`)

The Worker approves an order by itself only when every check passes (`interac-verify.ts`, `auto-approve.ts`):

1. **Real Interac email.** From address on `payments.interac.ca`, and the newest `Authentication-Results` header (added by
   Google on arrival, so a sender cannot forge it) shows DKIM pass for an Interac domain and DMARC pass for
   `payments.interac.ca`.
2. **Money actually deposited.** The email says the funds were automatically deposited (Autodeposit). A transfer waiting
   to be accepted can still be cancelled by the sender, so it never approves anything.
3. **One reference, one amount.** Exactly one `PS-…` reference in the payer's message. The deposit wording and an amount
   must appear above the payer's message, and every amount outside it must agree, so memo text cannot fake either.
4. **Matching order.** One pending order with that reference (a shared reference is refused), a package that can be
   activated, a customer email, an amount from the price up to $1 over, an email received after the order was placed,
   and no refund on record (unreadable refund history refuses).
5. **Once only.** Compare-and-set from `pending` to `approved`; each Gmail message is processed once. If the audit record
   cannot be written the approval is undone.

Then the customer gets the payment-received and receipt emails and activates the order from their own signed-in account
("Activate now" under Your orders, `/api/claim-purchase`). No access code is created or emailed by the Worker, so nothing
in an email can be used by someone else. The owner gets an alert for every automatic approval and for every email that
failed a check (with the reason), exactly as before.

**Which inbox.** Customers pay `ontarioparentassist@gmail.com` (the site's `PAYMENT_EMAIL`, default in
`functions/api/_payment-email.ts`), and Autodeposit is registered for that address. The Worker's read grant
(`GMAIL_REFRESH_TOKEN`) must be signed in as that same Gmail account, so Interac's emails arrive directly with no
forwarding. (`chris@cyfsanavigator.com` is forwarded by ImprovMX, which can break the sender checks, so it is not used for
payments.) Alerts still go to `chris@cyfsanavigator.com`.

Autodeposit is also registered for `chris@cyfsanavigator.com` and `donations.ontarioparentassist@gmail.com`, but the site
never shows those for payments. The Worker only approves Interac emails that land in the inbox it reads. An e-Transfer
sent to either other address is approved by hand in the admin console, unless its notification reaches this same inbox,
and a forwarded notification may fail the sender check and fall back to a manual alert anyway. Check one real notification in the alert before setting
`AUTO_APPROVE_ENABLED`.

Before switching it on: Autodeposit must be registered at the bank for the address customers pay (the site's `PAYMENT_EMAIL`), and
the Gmail account the Worker reads must be the one that receives those Interac emails. The parser has been tested against
the Interac wording known when it was written; check the first real automatic approval (or failed check) in the alert.

## Behaviour

- Duplicate protection: `gmail_processed_messages` by message id, `stale_payment_alerts` by reference number. Both checks **fail closed**: if they cannot be read, no alert is sent for that item.
- With automatic approval off, a payment match only alerts the owner, who approves it in the admin console.
- Known residual risk: if an alert is sent but recording it fails, the next run alerts again. A unique constraint on `gmail_processed_messages.message_id` prevents this.

## Tests

`npx vitest run workers/payment-check-cron` (mocks and an in-memory Google and Supabase fake; no network, no credentials).
