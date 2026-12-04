// PostgREST client for the payments tables, using the service-role key as a Worker secret.
// Reads throw on failure (fail closed). Inserts do not throw, matching the Supabase JS calls in gmailAgent.ts.
import type { PaymentDbPort, StalePaymentRow } from "./types";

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
