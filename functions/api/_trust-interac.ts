/**
 * Trust-based Interac flow (temporary, behind TRUST_INTERAC_ENABLED === "true", default off).
 *
 * SECURITY DECISION (owner directive, 2026-12-04): this reverses the verified-funds rule from AUDIT H-4 for the flagged
 * path only. A customer who confirms sending an e-Transfer receives the package access code by email at once. The
 * payment stays 'pending' (not verified) until the owner reconciles it. The verified path (admin approve, then
 * /api/claim-purchase) is unchanged.
 *
 * Guarantees, all enforced here or in the database:
 * - One confirmation per payment: a compare-and-set on customer_confirmed_at, so a repeat or concurrent request sends
 *   no second code and no second email.
 * - One deterministic code per payment (HMAC of the reference, distinct from the claim-purchase code).
 * - One open (unverified) confirmation per account at a time.
 * - Payment status is never changed by this path, so no verified revenue is recorded here.
 * - Owner suspension (suspendTrustPayment) blocks further confirmation and expires unused codes.
 */
import { appendAudit, rest, safeSegment, type AdminStoreEnv } from './_admin-store';
import { enqueueTransactionalEmail, type OutboxEnv } from './_email-outbox';
import { PAYMENT_REFERENCE, amountOf, notesEmail, type CustomerPayment } from './_customer-payments';
import { gmailMailer } from './_mailer';

export type TrustEnv = OutboxEnv & { TRUST_INTERAC_ENABLED?: string; SESSION_SECRET?: string };

export type TrustResult = { status: number; code: string; body: Record<string, unknown> };

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_TTL_DAYS = 14;
const enc = encodeURIComponent;

export const trustInteracEnabled = (env: TrustEnv) => env.TRUST_INTERAC_ENABLED === 'true';

/** Deterministic per-payment code. Distinct prefix from claim-purchase, so the two cannot collide. */
export async function trustOrderCode(reference: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`trust-interac:${reference}`)));
  return [...mac.slice(0, 12)].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('').match(/.{4}/g)!.join('-');
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const fail = (status: number, code: string, error: string): TrustResult => ({ status, code, body: { error, code } });

export async function confirmTrustPayment(
  env: TrustEnv,
  input: { uid: string; email: string; reference: string },
  fetcher: typeof fetch = fetch,
  now: Date = new Date(),
): Promise<TrustResult> {
  if (!trustInteracEnabled(env)) return fail(404, 'NOT_FOUND', 'Not found.');
  const reference = input.reference.trim().toUpperCase();
  if (!PAYMENT_REFERENCE.test(reference)) return fail(400, 'INVALID_REFERENCE', 'A payment reference (PS-…) is required.');
  const email = input.email.trim().toLowerCase();
  if (!env.SESSION_SECRET) return fail(503, 'NOT_READY', 'Confirmation is not available right now.');

  try {
    const ref = enc(reference);
    const rows = await rest<Array<CustomerPayment & { customer_confirmed_at?: string | null; trust_suspended_at?: string | null }>>(env,
      `payments?select=id,reference_number,plan,amount,status,notes,firebase_uid,customer_confirmed_at,trust_suspended_at&reference_number=eq.${ref}&limit=2`, {}, fetcher);
    const payment = rows.length === 1 ? rows[0] : null;
    // Another account's order, an unknown reference and a duplicated reference all get the same answer.
    if (!payment || payment.firebase_uid !== input.uid || notesEmail(payment.notes) !== email) {
      return fail(404, 'ORDER_NOT_FOUND', 'No order with that reference belongs to this account.');
    }
    if (payment.trust_suspended_at) return fail(403, 'SUSPENDED', 'This order cannot be confirmed. Contact support with your reference number.');
    if (payment.status !== 'pending') return fail(409, 'ORDER_CLOSED', 'This order is already closed.');
    if (payment.customer_confirmed_at) {
      return { status: 200, code: 'ALREADY_CONFIRMED', body: { success: true, alreadyConfirmed: true, emailQueued: false, referenceNumber: reference } };
    }

    // One open (unverified) confirmation per account.
    const open = await rest<Array<{ reference_number: string }>>(env,
      `payments?select=reference_number&firebase_uid=eq.${enc(input.uid)}&status=eq.pending&customer_confirmed_at=not.is.null&trust_suspended_at=is.null&limit=5`, {}, fetcher);
    if (open.some((r) => r.reference_number !== reference)) {
      return fail(429, 'CONFIRMATION_PENDING', 'You already have an e-Transfer awaiting verification. It must be verified before you confirm another.');
    }

    // Compare-and-set claim: only one request wins, so only one code and one email are created.
    const claimedAt = now.toISOString();
    const claimed = await rest<Array<{ reference_number: string }>>(env,
      `payments?reference_number=eq.${ref}&status=eq.pending&customer_confirmed_at=is.null`,
      { method: 'PATCH', body: { customer_confirmed_at: claimedAt }, prefer: 'return=representation' }, fetcher);
    if (!claimed.length) {
      return { status: 200, code: 'ALREADY_CONFIRMED', body: { success: true, alreadyConfirmed: true, emailQueued: false, referenceNumber: reference } };
    }

    const code = await trustOrderCode(reference, env.SESSION_SECRET);
    try {
      await rest(env, 'access_codes', { method: 'POST', prefer: 'return=minimal', body: {
        email, tier: payment.plan, reference_number: reference, amount: amountOf(payment.amount), code_hash: await sha256Hex(code),
        expires_at: new Date(now.getTime() + CODE_TTL_DAYS * 86400000).toISOString(),
      } }, fetcher);
    } catch {
      // Undo the claim so a retry can issue the code. Nothing was sent to the customer.
      await rest(env, `payments?reference_number=eq.${ref}&customer_confirmed_at=eq.${enc(claimedAt)}`,
        { method: 'PATCH', body: { customer_confirmed_at: null }, prefer: 'return=minimal' }, fetcher).catch(() => undefined);
      return fail(503, 'UNAVAILABLE', 'Confirmation is temporarily unavailable. Please try again.');
    }

    const emailQueued = await enqueueTransactionalEmail(env, {
      kind: 'access_code', dedupeKey: reference, reference, email,
      data: { plan: payment.plan, amount: amountOf(payment.amount), reference }, accessCode: code,
    }, fetcher);
    await appendAudit(env as AdminStoreEnv, { action: 'customer-trust-confirm', target: safeSegment(reference), admin: `customer:${safeSegment(input.uid)}`, reason: null, details: { plan: payment.plan, emailQueued } }, fetcher).catch(() => undefined);
    const adminAlertSent = await alertAdminOfConfirmation(env, { reference, plan: payment.plan, amount: amountOf(payment.amount), email, emailQueued }, fetcher);

    return {
      status: 200, code: 'CONFIRMED',
      body: { success: true, status: 'pending_verification', emailQueued, adminAlertSent, referenceNumber: reference,
        message: emailQueued ? 'Your access code has been emailed to you. Payment verification is still pending.' : 'Your code is being prepared. If you do not receive an email, contact support with your reference number.' },
    };
  } catch {
    return fail(503, 'UNAVAILABLE', 'Confirmation is temporarily unavailable. Please try again.');
  }
}

/** One admin alert per confirmation, through the same Gmail sender. Never contains the code. A failure never blocks the customer. */
export async function alertAdminOfConfirmation(
  env: TrustEnv,
  c: { reference: string; plan: string; amount: number; email: string; emailQueued: boolean },
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  const to = (env as TrustEnv & { ADMIN_ALERT_EMAIL?: string }).ADMIN_ALERT_EMAIL;
  if (!to) return false;
  const at = c.email.indexOf('@');
  const masked = at > 0 ? `${c.email[0]}***${c.email.slice(at)}` : '***';
  try {
    await gmailMailer(env, fetcher).send({
      to,
      subject: `[CYFSA Navigator] Trust e-Transfer confirmed - ${c.reference} - awaiting verification`,
      text: 'A customer confirmed sending an Interac e-Transfer. Access was issued before funds were verified (trust path). '
        + 'Verify the deposit and reconcile in the admin console, or suspend the order.\n\n'
        + `Reference: ${c.reference}\nPlan: ${c.plan}\nExpected amount: $${c.amount} CAD\n`
        + `Customer email: ${masked}\nCode email queued: ${c.emailQueued ? 'yes' : 'NO - resend needed'}\n`,
    });
    return true;
  } catch {
    console.error('[TRUST_ADMIN_ALERT_FAILED]');
    return false;
  }
}

/**
 * Owner suspension: blocks further confirmation and expires the order's unused codes. The payment status is not changed.
 * Suspended orders can be unsuspended by clearing trust_suspended_at (a manual database action, no route yet).
 */
export async function suspendTrustPayment(env: TrustEnv, reference: string, reason: string, fetcher: typeof fetch = fetch, now: Date = new Date()): Promise<{ codesExpired: number }> {
  if (!PAYMENT_REFERENCE.test(reference)) throw new Error('invalid reference');
  const ref = enc(reference);
  const stamp = now.toISOString();
  await rest(env, `payments?reference_number=eq.${ref}`, { method: 'PATCH', body: { trust_suspended_at: stamp, trust_suspended_reason: reason.slice(0, 200) }, prefer: 'return=minimal' }, fetcher);
  const expired = await rest<Array<{ id: string }>>(env, `access_codes?reference_number=eq.${ref}&used_at=is.null&expires_at=gt.${enc(stamp)}`,
    { method: 'PATCH', body: { expires_at: stamp }, prefer: 'return=representation' }, fetcher);
  await appendAudit(env as AdminStoreEnv, { action: 'trust-suspend', target: safeSegment(reference), admin: 'owner', reason, details: { codesExpired: expired.length } }, fetcher).catch(() => undefined);
  return { codesExpired: expired.length };
}
