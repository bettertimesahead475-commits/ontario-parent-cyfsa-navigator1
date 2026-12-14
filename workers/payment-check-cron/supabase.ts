// PostgREST client for the payments tables, using the service-role key as a Worker secret.
// Reads throw on failure (fail closed). Inserts do not throw, matching the Supabase JS calls in gmailAgent.ts.
import type { AutoApprovePort, PaymentDbPort, PendingPaymentRow, StalePaymentRow } from "./types";

export interface SupabaseCredentials {
  url: string;
  serviceRoleKey: string;
}

// Linear scan instead of /\/+$/, which backtracks super-linearly on long slash runs (SonarCloud S8786).
function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end--;
  return url.slice(0, end);
}

export function createSupabasePaymentDb(creds: SupabaseCredentials, fetchFn: typeof fetch = fetch): PaymentDbPort {
  const base = `${stripTrailingSlashes(creds.url)}/rest/v1`;
  const headers = {
    apikey: creds.serviceRoleKey,
    Authorization: `Bearer ${creds.serviceRoleKey}`,
  };

  const select = async <T>(table: string, query: string): Promise<T[]> => {
    const res = await fetchFn(`${base}/${table}?${query}`, { headers });
    if (!res.ok) {
      // Throw rather than return "not found": a failed duplicate check must not cause a second alert.
      throw new Error(`read ${table} failed (HTTP ${res.status})`);
    }
    return (await res.json()) as T[];
  };

  const insert = async (table: string, row: Record<string, unknown>): Promise<void> => {
    const res = await fetchFn(`${base}/${table}`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify(row),
    });
    if (!res.ok) console.error(`[payment-check] insert into ${table} failed (HTTP ${res.status})`);
  };

  return {
    async isMessageProcessed(messageId) {
      const rows = await select<{ message_id: string }>(
        "gmail_processed_messages",
        `select=message_id&message_id=eq.${encodeURIComponent(messageId)}&limit=1`,
      );
      return rows.length > 0;
    },
    insertProcessedMessage(row) {
      return insert("gmail_processed_messages", row);
    },
    async listStalePendingPayments(cutoffIso) {
      const rows = await select<StalePaymentRow>(
        "payments",
        `select=reference_number,amount,plan,notes,submitted_at&status=eq.pending&submitted_at=lt.${encodeURIComponent(cutoffIso)}`,
      );
      return rows;
    },
    async isStaleAlertRecorded(referenceNumber) {
      const rows = await select<{ reference_number: string }>(
        "stale_payment_alerts",
        `select=reference_number&reference_number=eq.${encodeURIComponent(referenceNumber)}&limit=1`,
      );
      return rows.length > 0;
    },
    insertStaleAlert(referenceNumber) {
      return insert("stale_payment_alerts", { reference_number: referenceNumber });
    },
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Filter that addresses exactly this payment row: its primary key when present, else its reference. */
function rowFilter(row: PendingPaymentRow): string {
  return row.id && UUID.test(row.id) ? `id=eq.${row.id}` : `reference_number=eq.${encodeURIComponent(String(row.reference_number))}`;
}

/** The payments-table half of automatic approval. Every call throws on an HTTP failure (fail closed). */
export function createSupabaseApprovalDb(
  creds: SupabaseCredentials,
  fetchFn: typeof fetch = fetch,
): Pick<AutoApprovePort, "paymentsByReference" | "approvePending" | "revertApproval"> {
  const base = `${stripTrailingSlashes(creds.url)}/rest/v1`;
  const headers = { apikey: creds.serviceRoleKey, Authorization: `Bearer ${creds.serviceRoleKey}` };
  const patch = async (filter: string, body: Record<string, unknown>): Promise<unknown[]> => {
    const res = await fetchFn(`${base}/payments?${filter}`, {
      method: "PATCH",
      headers: { ...headers, "Content-Type": "application/json", Prefer: "return=representation" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`update payments failed (HTTP ${res.status})`);
    return (await res.json()) as unknown[];
  };
  return {
    async paymentsByReference(reference) {
      const res = await fetchFn(
        `${base}/payments?select=id,reference_number,amount,plan,status,notes,submitted_at&reference_number=eq.${encodeURIComponent(reference)}&limit=2`,
        { headers },
      );
      if (!res.ok) throw new Error(`read payments failed (HTTP ${res.status})`);
      return (await res.json()) as PendingPaymentRow[];
    },
    async approvePending(row, approvedAtIso) {
      // Compare-and-set: only a row that is still pending moves, so two runs (or the owner) cannot both approve it.
      const moved = await patch(`${rowFilter(row)}&status=eq.pending`, { status: "approved", approved_at: approvedAtIso });
      return moved.length === 1;
    },
    async revertApproval(row) {
      await patch(`${rowFilter(row)}&status=eq.approved`, { status: "pending", approved_at: null });
    },
  };
}
