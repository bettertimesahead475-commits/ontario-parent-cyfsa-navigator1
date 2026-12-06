// Production adapters for the payment reconciliation Worker: Supabase over PostgREST and the Gmail REST API,
// both over fetch with the Worker's own secrets. No credential value is ever logged or returned.
import type { AlertPort, GmailPort, PendingPayment, ReconciliationDb } from './core';
import { PROCESSED_LABEL_NAME } from './core';

type Fetcher = typeof fetch;

export class AdapterError extends Error {
  constructor(readonly code: string, readonly retryable: boolean) {
    super(code);
  }
}

const enc = encodeURIComponent;

/** PostgREST client for one service-role connection. Errors carry the HTTP status only, never the body or key. */
export function postgrestClient(baseUrl: string, serviceKey: string, fetcher: Fetcher = fetch) {
  const root = `${baseUrl.replace(/\/+$/, '')}/rest/v1`;
  const headers = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' };
  async function call(method: string, path: string, body?: unknown, prefer?: string): Promise<any[]> {
    const response = await fetcher(`${root}/${path}`, {
      method,
      headers: prefer ? { ...headers, Prefer: prefer } : headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new AdapterError(`SUPABASE_${response.status}`, response.status >= 500 || response.status === 429);
    const text = await response.text();
    return text ? (JSON.parse(text) as any[]) : [];
  }
  return call;
}

/**
 * ReconciliationDb over PostgREST. Each claim is one conditional statement, so two runs cannot both win it:
 *  - insert ignoring conflicts (new message), or
 *  - update only where the existing claim is still 'claimed' and its lease has expired (takeover).
 * Done or sent rows match neither, so they are never claimed again.
 */
export function postgrestReconciliationDb(call: ReturnType<typeof postgrestClient>): ReconciliationDb {
  const MSG = 'gmail_processed_messages';
  const STALE = 'stale_payment_alerts';
  const ignoreDup = 'resolution=ignore-duplicates,return=representation';
  const rep = 'return=representation';
  return {
    async claimMessage(messageId, token, nowIso, leaseUntilIso) {
      const inserted = await call('POST', `${MSG}?on_conflict=message_id`, [
        { message_id: messageId, claim_state: 'claimed', claim_token: token, lease_until: leaseUntilIso },
      ], ignoreDup);
      if (inserted.length > 0) return true;
      const taken = await call(
        'PATCH',
        `${MSG}?message_id=eq.${enc(messageId)}&claim_state=eq.claimed&lease_until=lt.${enc(nowIso)}`,
        { claim_token: token, lease_until: leaseUntilIso },
        rep
      );
      return taken.length > 0;
    },
    async finishMessage(messageId, token, row) {
      const updated = await call(
        'PATCH',
        `${MSG}?message_id=eq.${enc(messageId)}&claim_token=eq.${enc(token)}&claim_state=eq.claimed`,
        { ...row, claim_state: 'done', claim_token: null, lease_until: null },
        rep
      );
      return updated.length > 0;
    },
    async releaseMessage(messageId, token) {
      await call('DELETE', `${MSG}?message_id=eq.${enc(messageId)}&claim_token=eq.${enc(token)}&claim_state=eq.claimed`, undefined, rep);
    },
    async listStalePendingPayments(cutoffIso) {
      // One extra request lists already-alerted references; they are dropped here so they cost nothing per run.
      const sent = await call('GET', `${STALE}?select=reference_number&claim_state=eq.sent`);
      const sentRefs = new Set((sent as { reference_number: string }[]).map((r) => r.reference_number));
      const rows = await call(
        'GET',
        `payments?select=reference_number,amount,plan,notes,submitted_at&status=eq.pending&submitted_at=lt.${enc(cutoffIso)}`
      );
      return (rows as PendingPayment[]).filter((r) => !sentRefs.has(r.reference_number));
    },
    async claimStaleAlert(referenceNumber, token, nowIso, leaseUntilIso) {
      const inserted = await call('POST', `${STALE}?on_conflict=reference_number`, [
        { reference_number: referenceNumber, claim_state: 'claimed', claim_token: token, lease_until: leaseUntilIso },
      ], ignoreDup);
      if (inserted.length > 0) return true;
      const taken = await call(
        'PATCH',
        `${STALE}?reference_number=eq.${enc(referenceNumber)}&claim_state=eq.claimed&lease_until=lt.${enc(nowIso)}`,
        { claim_token: token, lease_until: leaseUntilIso },
        rep
      );
      return taken.length > 0;
    },
    async finishStaleAlert(referenceNumber, token, nowIso) {
      const updated = await call(
        'PATCH',
        `${STALE}?reference_number=eq.${enc(referenceNumber)}&claim_token=eq.${enc(token)}&claim_state=eq.claimed`,
        { claim_state: 'sent', alerted_at: nowIso, claim_token: null, lease_until: null },
        rep
      );
      return updated.length > 0;
    },
    async releaseStaleAlert(referenceNumber, token) {
      await call('DELETE', `${STALE}?reference_number=eq.${enc(referenceNumber)}&claim_token=eq.${enc(token)}&claim_state=eq.claimed`, undefined, rep);
    },
  };
}

function decodeBase64Url(data: string): string {
  const base64 = data.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
}

/** Concatenated text/plain and text/html bodies, same rule as gmailAgent.ts decodeBody(). */
export function decodeMessageBody(payload: any): string {
  let text = '';
  const walk = (part: any) => {
    if (!part) return;
    if (part.body?.data && (part.mimeType === 'text/plain' || part.mimeType === 'text/html')) {
      text += decodeBase64Url(part.body.data) + '\n';
    }
    if (part.parts) part.parts.forEach(walk);
  };
  walk(payload);
  return text;
}

/** Gmail REST client. The refresh token must carry gmail.modify (read and label) and gmail.send (alerts). */
export function gmailRestPort(opts: { clientId: string; clientSecret: string; refreshToken: string }, fetcher: Fetcher = fetch): GmailPort {
  let accessToken: string | null = null;
  let labelId: string | null = null;

  async function token(): Promise<string> {
    if (accessToken) return accessToken;
    const response = await fetcher('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: opts.clientId,
        client_secret: opts.clientSecret,
        refresh_token: opts.refreshToken,
      }).toString(),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new AdapterError(`OAUTH_${response.status}`, response.status >= 500 || response.status === 429);
    const { access_token } = (await response.json()) as { access_token?: string };
    if (!access_token) throw new AdapterError('OAUTH_NO_TOKEN', false);
    accessToken = access_token;
    return access_token;
  }

  async function gmail(method: string, path: string, body?: unknown): Promise<any> {
    const response = await fetcher(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, {
      method,
      headers: { Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new AdapterError(`GMAIL_${response.status}`, response.status >= 500 || response.status === 429);
    return response.json();
  }

  return {
    async listMessageIds(query, max) {
      const data = await gmail('GET', `messages?q=${encodeURIComponent(query)}&maxResults=${max}`);
      return ((data.messages || []) as { id: string }[]).map((m) => m.id);
    },
    async getBodyText(messageId) {
      const data = await gmail('GET', `messages/${encodeURIComponent(messageId)}?format=full`);
      return decodeMessageBody(data.payload);
    },
    async applyProcessedLabel(messageId) {
      if (!labelId) {
        const list = await gmail('GET', 'labels');
        const existing = ((list.labels || []) as { id: string; name: string }[]).find((l) => l.name === PROCESSED_LABEL_NAME);
        if (existing) labelId = existing.id;
        else {
          const created = await gmail('POST', 'labels', {
            name: PROCESSED_LABEL_NAME,
            labelListVisibility: 'labelShow',
            messageListVisibility: 'show',
          });
          labelId = created.id as string;
        }
      }
      await gmail('POST', `messages/${encodeURIComponent(messageId)}/modify`, { addLabelIds: [labelId] });
    },
  };
}

/** Alert port over the existing Gmail sender (functions/api/_mailer.ts gmailMailer), using the reconciliation account. */
export function alertPortFromMailer(
  mailer: { send(message: { to: string; subject: string; text: string }): Promise<{ id: string }> },
  adminEmail: string
): AlertPort {
  return {
    async send(subject, text) {
      try {
        await mailer.send({ to: adminEmail, subject, text });
        return true;
      } catch {
        return false;
      }
    },
  };
}
