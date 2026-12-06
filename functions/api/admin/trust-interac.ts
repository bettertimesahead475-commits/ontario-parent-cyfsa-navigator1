/**
 * Administrator console API for the trust-based Interac path (see functions/api/_trust-interac.ts).
 * GET  /api/admin/trust-interac                    -> summary (verified vs pending kept apart) and open confirmations
 * POST /api/admin/trust-interac  { action, referenceNumber, reason? }
 *      action: "suspend" (blocks confirmation, expires unused codes) | "unsuspend" (reconciliation; re-enables confirmation)
 * Reads work whether or not the flag is on. Every action needs a verified administrator.
 */
import { requireAdmin, adminError, ADMIN_HEADERS } from '../_admin-auth';
import { rest, AdminStoreError, appendAudit, safeSegment, type AdminStoreEnv } from '../_admin-store';
import { PAYMENT_REFERENCE, refundedReferences } from '../_customer-payments';
import { summarizeTrustPayments, type RevenuePayment, type RevenueCode } from '../_trust-revenue';
import { suspendTrustPayment, type TrustEnv } from '../_trust-interac';
import { verifyFirebaseRequest } from '../_auth-check';

type Env = TrustEnv & AdminStoreEnv & { FIREBASE_PROJECT_ID?: string; ADMIN_EMAILS?: string; ADMIN_UIDS?: string };
type Verify = Parameters<typeof requireAdmin>[2];

export async function handleTrustAdmin(request: Request, env: Env, verify: Verify = verifyFirebaseRequest, fetcher: typeof fetch = fetch): Promise<Response> {
  const auth = await requireAdmin(request, env, verify);
  if ('response' in auth) return auth.response;
  try {
    if (request.method === 'GET') {
      const payments = await rest<RevenuePayment[]>(env,
        'payments?select=reference_number,plan,amount,status,customer_confirmed_at,trust_suspended_at&or=(status.eq.approved,status.eq.pending)&limit=5000', {}, fetcher);
      const codes = await rest<RevenueCode[]>(env, 'access_codes?select=reference_number,used_at&limit=5000', {}, fetcher);
      const refunded = await refundedReferences(env, fetcher);
      const open = payments
        .filter((p) => p.status === 'pending' && p.customer_confirmed_at && !p.trust_suspended_at)
        .map((p) => ({ referenceNumber: p.reference_number, plan: p.plan, amountCad: Number(p.amount), confirmedAt: p.customer_confirmed_at }));
      return Response.json({ summary: summarizeTrustPayments(payments, codes, refunded), openConfirmations: open }, { headers: ADMIN_HEADERS });
    }
    if (request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { action?: unknown; referenceNumber?: unknown; reason?: unknown };
      const reference = typeof body.referenceNumber === 'string' ? body.referenceNumber.trim().toUpperCase() : '';
      if (!PAYMENT_REFERENCE.test(reference)) return adminError('INVALID_REFERENCE', 400, 'A payment reference (PS-…) is required.');
      if (body.action === 'suspend') {
        const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'owner suspension';
        const result = await suspendTrustPayment(env, reference, reason, fetcher);
        return Response.json({ success: true, action: 'suspend', referenceNumber: reference, ...result }, { headers: ADMIN_HEADERS });
      }
      if (body.action === 'unsuspend') {
        await rest(env, `payments?reference_number=eq.${encodeURIComponent(reference)}&status=eq.pending`,
          { method: 'PATCH', body: { trust_suspended_at: null, trust_suspended_reason: null }, prefer: 'return=minimal' }, fetcher);
        await appendAudit(env, { action: 'trust-unsuspend', target: safeSegment(reference), admin: safeSegment(auth.admin.uid), reason: null, details: {} }, fetcher).catch(() => undefined);
        return Response.json({ success: true, action: 'unsuspend', referenceNumber: reference }, { headers: ADMIN_HEADERS });
      }
      return adminError('INVALID_ACTION', 400, 'Action must be "suspend" or "unsuspend".');
    }
    return adminError('METHOD_NOT_ALLOWED', 405, 'Method not allowed.');
  } catch (error) {
    const status = error instanceof AdminStoreError ? 503 : 500;
    return adminError('UNAVAILABLE', status, 'The administrator console is temporarily unavailable.');
  }
}

export const onRequest = ({ request, env }: { request: Request; env: Env }) => handleTrustAdmin(request, env);
