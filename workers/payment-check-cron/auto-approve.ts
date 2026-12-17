// Automatic approval of one Interac notification. It only moves a verified order from 'pending' to 'approved', exactly as
// the owner's admin approval does; the customer then activates the order from their own signed-in account ("Activate now"
// under Your orders, /api/claim-purchase), which ties access to the Google account that placed the order. No access code
// is created or emailed here, so nothing in an email can be used by anyone else.
import { messageText, readInteracDeposit, verifyInteracSender } from "./interac-verify";
import type { AutoApprovePort, GmailMessage, PendingPaymentRow } from "./types";

// Overpayment up to this much is approved (rounding, a dollar extra). More than that waits for the owner, who may refund it.
export const OVERPAYMENT_TOLERANCE = 1.0;
// The order is created before the transfer can name its reference; this allows for clock differences.
const CLOCK_SKEW_MS = 5 * 60 * 1000;

export type AutoApproveOutcome =
  | { approved: true; reference: string; amount: number; plan: string; email: string; customerNotified: boolean }
  | { approved: false; reason: string; reference?: string; amount?: number };

function amountOf(value: unknown): number {
  const n = typeof value === "number" ? value : Number.parseFloat(String(value ?? ""));
  return Number.isFinite(n) ? n : 0;
}

export function notesEmail(notes: unknown): string | null {
  return /^email:([^;]+)/.exec(typeof notes === "string" ? notes : "")?.[1]?.trim().toLowerCase() || null;
}

export async function tryAutoApprove(
  port: AutoApprovePort,
  message: GmailMessage,
  messageId: string,
  decodeBase64Url: (data: string) => string,
  now: Date,
): Promise<AutoApproveOutcome> {
  const sender = verifyInteracSender(message.payload?.headers);
  if (sender.ok === false) return { approved: false, reason: sender.reason };

  const deposit = readInteracDeposit(messageText(message.payload, decodeBase64Url));
  if (deposit.ok === false) return { approved: false, reason: deposit.reason, reference: deposit.reference };
  const { reference, amount } = deposit;
  const fail = (reason: string): AutoApproveOutcome => ({ approved: false, reason, reference, amount });

  const rows = await port.paymentsByReference(reference);
  if (rows.length === 0) return fail("no order has this reference");
  if (rows.length > 1) return fail("this reference belongs to more than one order");
  const row: PendingPaymentRow = rows[0];
  if (row.status !== "pending") return fail(`the order is already ${row.status ?? "closed"}`);
  if (!port.isActivatablePlan(row.plan)) return fail(`package ${row.plan} cannot be activated automatically`);
  const email = notesEmail(row.notes);
  if (!email) return fail("the order has no customer email");

  const expected = amountOf(row.amount);
  if (!(expected > 0)) return fail("the order has no valid price");
  if (amount + 0.001 < expected) return fail(`$${amount.toFixed(2)} received is less than the $${expected.toFixed(2)} due`);
  if (amount > expected + OVERPAYMENT_TOLERANCE + 0.001) return fail(`$${amount.toFixed(2)} received is more than the $${expected.toFixed(2)} due`);

  const receivedAt = Number(message.internalDate);
  const orderedAt = row.submitted_at ? Date.parse(row.submitted_at) : Number.NaN;
  if (!Number.isFinite(receivedAt) || !Number.isFinite(orderedAt)) return fail("the email or order time could not be read");
  if (receivedAt + CLOCK_SKEW_MS < orderedAt) return fail("the transfer arrived before the order was placed");

  let refunded: boolean;
  try {
    refunded = await port.isRefunded(reference);
  } catch {
    return fail("the refund history could not be read");
  }
  if (refunded) return fail("this order was refunded");

  const approvedAt = now.toISOString();
  if (!(await port.approvePending(row, approvedAt))) return fail("the order was processed by someone else at the same moment");

  try {
    await port.recordApproval(reference, {
      plan: row.plan, amountExpected: expected, amountReceived: amount, source: "interac-autodeposit-email", gmailMessageId: messageId,
    });
  } catch {
    // No audit record, no automatic approval: put the order back for the owner.
    await port.revertApproval(row).catch(() => console.error("[payment-check] approval rollback failed", reference));
    return fail("the audit record could not be written, so the approval was undone");
  }

  const customerNotified = await port.notifyCustomer(email, { reference, plan: row.plan, amount, approvedAt });
  return { approved: true, reference, amount, plan: row.plan, email, customerNotified };
}
