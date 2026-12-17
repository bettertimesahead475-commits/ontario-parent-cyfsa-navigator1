// Ports used by the payment scan. The scan logic depends only on these interfaces, so it can be
// unit-tested with fakes and the Cloudflare adapters (gmail.ts, supabase.ts, mail.ts) stay thin.

export interface GmailMessageRef {
  id: string;
}

export interface GmailMessage {
  // Milliseconds since the epoch, as a string: when Gmail received the message.
  internalDate?: string;
  payload?: GmailPart;
}

export interface GmailHeader {
  name?: string;
  value?: string;
}

export interface GmailPart {
  mimeType?: string;
  headers?: GmailHeader[];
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

export interface PendingPaymentRow {
  id?: string;
  reference_number: string | null;
  amount: number | string;
  plan: string;
  status: string | null;
  notes: string | null;
  submitted_at: string | null;
}

/**
 * Automatic approval of a verified Interac deposit. Present only when AUTO_APPROVE_ENABLED is "true"; without it the scan
 * keeps the alert-only behaviour.
 */
export interface AutoApprovePort {
  // Up to two rows with this reference; two means the reference is shared and nothing is approved.
  paymentsByReference(reference: string): Promise<PendingPaymentRow[]>;
  // Compare-and-set pending -> approved on exactly this row. Resolves true only if this call moved it.
  approvePending(row: PendingPaymentRow, approvedAtIso: string): Promise<boolean>;
  // Put a row this run approved back to pending (used when the audit record cannot be written).
  revertApproval(row: PendingPaymentRow): Promise<void>;
  // Throws when the refund history cannot be read completely (fail closed).
  isRefunded(reference: string): Promise<boolean>;
  // Packages that can be activated; anything else is left for the owner.
  isActivatablePlan(plan: string): boolean;
  // Append-only audit record of the approval. Throws when it cannot be written.
  recordApproval(reference: string, details: Record<string, unknown>): Promise<void>;
  // Payment-received and receipt emails to the customer. Resolves false (never throws) when not sent.
  notifyCustomer(email: string, data: { reference: string; plan: string; amount: number; approvedAt: string }): Promise<boolean>;
}

export interface ScanResult {
  scanned: number;
  alreadyProcessed: number;
  matchedPendingApproval: { referenceNumber: string; amount: number; messageId: string }[];
  autoApproved: { referenceNumber: string; amount: number; messageId: string; customerNotified: boolean }[];
  noMatch: { messageId: string; reason: string }[];
  errors: { messageId: string; error: string }[];
  stalePending: { referenceNumber: string; pendingSinceHours: number }[];
}

export interface ScanPorts {
  gmail: GmailPort;
  db: PaymentDbPort;
  alerts: AlertPort;
  adminAlertFallbackEmail: string;
  autoApprove?: AutoApprovePort;
  now?: () => Date;
}
