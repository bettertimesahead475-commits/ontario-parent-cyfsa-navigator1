// Ports used by the payment scan. The scan logic depends only on these interfaces, so it can be
// unit-tested with fakes and the Cloudflare adapters (gmail.ts, supabase.ts, mail.ts) stay thin.

export interface GmailMessageRef {
  id: string;
}

export interface GmailMessage {
  payload?: GmailPart;
}

export interface GmailPart {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailPart[];
}

export interface GmailPort {
  listMessages(query: string, maxResults: number): Promise<GmailMessageRef[]>;
  getMessage(id: string): Promise<GmailMessage>;
  listLabels(): Promise<{ id?: string; name?: string }[]>;
  createLabel(name: string): Promise<string>;
  addLabel(messageId: string, labelId: string): Promise<void>;
}

export interface StalePaymentRow {
  reference_number: string | null;
  amount: number | string;
  plan: string;
  notes: string | null;
  submitted_at: string;
}

export interface PaymentDbPort {
  // Mirrors the Supabase JS semantics the original code relied on: a failed read is treated as "not found",
  // and a failed insert does not throw.
  isMessageProcessed(messageId: string): Promise<boolean>;
  insertProcessedMessage(row: Record<string, unknown>): Promise<void>;
  listStalePendingPayments(cutoffIso: string): Promise<StalePaymentRow[]>;
  isStaleAlertRecorded(referenceNumber: string): Promise<boolean>;
  insertStaleAlert(referenceNumber: string): Promise<void>;
}

export interface AlertPort {
  // Resolves false (never throws) when the alert could not be sent.
  send(subject: string, text: string): Promise<boolean>;
}

export interface ScanResult {
  scanned: number;
  alreadyProcessed: number;
  matchedPendingApproval: { referenceNumber: string; amount: number; messageId: string }[];
  noMatch: { messageId: string; reason: string }[];
  errors: { messageId: string; error: string }[];
  stalePending: { referenceNumber: string; pendingSinceHours: number }[];
}

export interface ScanPorts {
  gmail: GmailPort;
  db: PaymentDbPort;
  alerts: AlertPort;
  adminAlertFallbackEmail: string;
}
