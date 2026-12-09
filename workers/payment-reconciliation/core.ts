// Payment reconciliation core: the Cloudflare-Worker port of api/services/gmailAgent.ts scanForPayments().
//
// Behaviour is preserved from the scanner it replaces:
//   * It only DETECTS and ALERTS. It never approves a payment, never writes to `payments`,
//     never grants access and never changes a credit balance. Approval stays the owner's
//     admin-secret-gated step (POST /api/admin/approve-payment).
//   * Matching uses the same reference pattern, amount pattern, sender query and
//     stale-pending threshold (parity is enforced by a test against gmailAgent.ts).
//
// Duplicate-protection design (the change from the scanner):
//   Each message is CLAIMED with a lease before any alert is sent. Only the holder of a
//   live lease may alert or finish the message. The order is:
//     claim -> fetch -> alert -> finish (record processed) -> best-effort Gmail label
//   * A failed alert releases the claim, so the next run retries it. A payment alert is
//     therefore never silently consumed.
//   * A crash after the alert but before finish leaves the lease to expire; the next run
//     re-alerts. That is a duplicate alert, never a lost one, and it cannot create a credit,
//     because this code path writes no payment or credit state.
//   * Two concurrent runs cannot both hold a live claim on one message, so they cannot both
//     alert for it at the same time.

export const SENDER_QUERY = 'from:(interac.ca OR payments.interac.ca) newer_than:7d';
/** Only mail not yet labelled processed, so completed messages cost no subrequests on Workers Free. */
export const UNPROCESSED_QUERY = SENDER_QUERY + ' -label:"CYFSA-Navigator-Processed"';
// 5 characters: legacy references. 8 characters: references issued by request-access.ts since the reference widened.
export const REFERENCE_PATTERN = /\bPS-[A-Z0-9]{5,8}\b/;
export const AMOUNT_PATTERN = /\$\s?([0-9]+(?:\.[0-9]{2})?)/;
export const PROCESSED_LABEL_NAME = 'CYFSA-Navigator-Processed';
export const STALE_PENDING_HOURS = 48;
// Workers Free allows 50 external subrequests per invocation. A new message costs up to about 6 (claim, body, alert, finish, label).
// Five messages plus at most three stale alerts keeps a run inside the budget.
export const MAX_MESSAGES_PER_RUN = 5;
export const MAX_STALE_ALERTS_PER_RUN = 3;
/** A claim whose holder has stopped (crash, timeout) becomes claimable again after this long. */
export const CLAIM_LEASE_MS = 10 * 60 * 1000;

export interface ScanResult {
  scanned: number;
  alreadyProcessed: number;
  matchedPendingApproval: { referenceNumber: string; amount: number; messageId: string }[];
  noMatch: { messageId: string; reason: string }[];
  errors: { messageId: string; error: string }[];
  stalePending: { referenceNumber: string; pendingSinceHours: number }[];
  labelErrors: { messageId: string; error: string }[];
}

export interface GmailPort {
  /** Message ids matching the sender query, newest first. */
  listMessageIds(query: string, max: number): Promise<string[]>;
  /** Decoded text/plain and text/html body of one message. */
  getBodyText(messageId: string): Promise<string>;
  /** Applies the processed label. Best effort; a failure never re-alerts. */
  applyProcessedLabel(messageId: string): Promise<void>;
}

export interface PendingPayment {
  reference_number: string;
  amount: number;
  plan: string;
  notes: string | null;
  submitted_at: string;
}

export interface ReconciliationDb {
  /** Acquires a lease on a message, or takes over an expired one. False if done or held by a live lease. */
  claimMessage(messageId: string, token: string, nowIso: string, leaseUntilIso: string): Promise<boolean>;
  /** Records the message as processed, only if this token still holds the claim. */
  finishMessage(
    messageId: string,
    token: string,
    row: { matched_reference: string | null; outcome: string; alerted_at: string | null }
  ): Promise<boolean>;
  /** Drops this token's claim so the message is retried on the next run. */
  releaseMessage(messageId: string, token: string): Promise<void>;
  /** Pending payments submitted before cutoffIso. Read-only. */
  listStalePendingPayments(cutoffIso: string, limit: number): Promise<PendingPayment[]>;
  /** Acquires a lease on a stale-payment alert, or takes over an expired one. False if already sent or held. */
  claimStaleAlert(referenceNumber: string, token: string, nowIso: string, leaseUntilIso: string): Promise<boolean>;
  finishStaleAlert(referenceNumber: string, token: string, nowIso: string): Promise<boolean>;
  releaseStaleAlert(referenceNumber: string, token: string): Promise<void>;
}

export interface AlertPort {
  /** True only when the alert was accepted for delivery. */
  send(subject: string, text: string): Promise<boolean>;
}

export interface ReconcileDeps {
  gmail: GmailPort;
  db: ReconciliationDb;
  alert: AlertPort;
  now: () => Date;
  newToken: () => string;
}

export function gmailMessageLink(messageId: string): string {
  return `https://mail.google.com/mail/u/0/#inbox/${messageId}`;
}

function emptyResult(): ScanResult {
  return { scanned: 0, alreadyProcessed: 0, matchedPendingApproval: [], noMatch: [], errors: [], stalePending: [], labelErrors: [] };
}

/** Alert port wrapper: a thrown error counts as "not sent", never as a crash of the run. */
async function safeAlert(alert: AlertPort, subject: string, text: string): Promise<boolean> {
  try {
    return await alert.send(subject, text);
  } catch {
    return false;
  }
}

export async function reconcilePayments(deps: ReconcileDeps): Promise<ScanResult> {
  const { gmail, db, alert, now, newToken } = deps;
  const result = emptyResult();

  // Stale-pending alerts run first: a single query that the message loop must not starve.
  const cutoffIso = new Date(now().getTime() - STALE_PENDING_HOURS * 60 * 60 * 1000).toISOString();
  const stale = await db.listStalePendingPayments(cutoffIso, MAX_STALE_ALERTS_PER_RUN);
  for (const payment of stale) {
    const referenceNumber = payment.reference_number;
    if (!referenceNumber) continue;
    const token = newToken();
    const claimedAt = now();
    const acquired = await db.claimStaleAlert(
      referenceNumber,
      token,
      claimedAt.toISOString(),
      new Date(claimedAt.getTime() + CLAIM_LEASE_MS).toISOString()
    );
    if (!acquired) continue;

    const pendingSinceHours = Math.round((now().getTime() - new Date(payment.submitted_at).getTime()) / (60 * 60 * 1000));
    const email = /^email:([^;]+)/.exec(payment.notes || '')?.[1]?.trim() || '';
    const sent = await safeAlert(
      alert,
      `[CYFSA Navigator] Payment stuck pending ${pendingSinceHours}h with no matching e-transfer email - ${referenceNumber}`,
      `A payment request has been pending for ${pendingSinceHours} hours (threshold: ${STALE_PENDING_HOURS}h) with no matching Interac e-transfer notification email found in the inbox at all.\n\n` +
        `Reference number: ${referenceNumber}\n` +
        `Plan: ${payment.plan}\n` +
        `Expected amount: $${payment.amount}\n` +
        `Parent email: ${email || '(not recorded)'}\n` +
        `Requested at: ${payment.submitted_at}\n\n` +
        `This usually means the parent's e-transfer notification was never sent, was missed by the scan, or the parent hasn't actually sent the money yet. Check the inbox manually and/or reach out to the parent.`
    );
    if (sent) {
      await db.finishStaleAlert(referenceNumber, token, now().toISOString());
    } else {
      await db.releaseStaleAlert(referenceNumber, token);
    }
    result.stalePending.push({ referenceNumber, pendingSinceHours });
  }

  const ids = await gmail.listMessageIds(UNPROCESSED_QUERY, MAX_MESSAGES_PER_RUN);
  result.scanned = ids.length;

  for (const messageId of ids) {
    const token = newToken();
    const claimedAt = now();
    const acquired = await db.claimMessage(
      messageId,
      token,
      claimedAt.toISOString(),
      new Date(claimedAt.getTime() + CLAIM_LEASE_MS).toISOString()
    );
    if (!acquired) {
      result.alreadyProcessed++;
      continue;
    }

    let partialReference: string | null = null;
    let partialAmount: string | null = null;
    try {
      const bodyText = await gmail.getBodyText(messageId);
      const refMatch = bodyText.match(REFERENCE_PATTERN);
      const amountMatch = bodyText.match(AMOUNT_PATTERN);
      partialReference = refMatch?.[0] ?? null;
      partialAmount = amountMatch?.[0] ?? null;

      // Same as the scanner: these outcomes are recorded as processed whether or not the
      // alert was delivered, so an unmatched email is not re-alerted on every run.
      if (!refMatch) {
        const reason = 'No PS-XXXXX reference number found in message body.';
        result.noMatch.push({ messageId, reason });
        const sent = await safeAlert(
          alert,
          '[CYFSA Navigator] Unmatched payment email - no reference number',
          `An Interac notification email couldn't be matched to a payment request.\n\nReason: ${reason}\nGmail message: ${gmailMessageLink(messageId)}\nMatched fragments: none\n\nA parent may have sent real money with nothing to link it to their account - check the inbox manually.`
        );
        await db.finishMessage(messageId, token, {
          matched_reference: null,
          outcome: 'no_reference_found',
          alerted_at: sent ? now().toISOString() : null,
        });
        // Label terminal mail so it leaves the query and cannot crowd out later messages.
        try {
          await gmail.applyProcessedLabel(messageId);
        } catch (labelErr: any) {
          result.labelErrors.push({ messageId, error: labelErr?.message || String(labelErr) });
        }
        continue;
      }
      if (!amountMatch) {
        const reason = `Reference ${refMatch[0]} found but no dollar amount could be parsed.`;
        result.noMatch.push({ messageId, reason });
        const sent = await safeAlert(
          alert,
          `[CYFSA Navigator] Unmatched payment email - no amount - ${refMatch[0]}`,
          `An Interac notification email couldn't be matched to a payment request.\n\nReason: ${reason}\nGmail message: ${gmailMessageLink(messageId)}\nMatched fragments: reference ${refMatch[0]}, no amount\n\nA parent may have sent real money with nothing to link it to their account - check the inbox manually.`
        );
        await db.finishMessage(messageId, token, {
          matched_reference: refMatch[0],
          outcome: 'no_amount_found',
          alerted_at: sent ? now().toISOString() : null,
        });
        // Label terminal mail so it leaves the query and cannot crowd out later messages.
        try {
          await gmail.applyProcessedLabel(messageId);
        } catch (labelErr: any) {
          result.labelErrors.push({ messageId, error: labelErr?.message || String(labelErr) });
        }
        continue;
      }

      const referenceNumber = refMatch[0];
      const amount = Number.parseFloat(amountMatch[1]);
      result.matchedPendingApproval.push({ referenceNumber, amount, messageId });

      // No automatic activation: the alert is the only outcome of a match.
      const sent = await safeAlert(
        alert,
        `[CYFSA Navigator] Payment match found - confirm to approve - ${referenceNumber}`,
        `A possible e-transfer match was found. NO access was granted. Verify the deposit in your bank account before approving.\n\n` +
          `Reference number: ${referenceNumber}\n` +
          `Amount detected: $${amount}\n` +
          `Gmail message: ${gmailMessageLink(messageId)}\n\n` +
          `Approve as a signed-in administrator in the CYFSA admin console, or send:\n` +
          `POST /api/admin/payments/approve\n` +
          `  signed in as an administrator; no shared secret is sent\n` +
          `  body: {"referenceNumber":"${referenceNumber}","amountReceived":${amount}}`
      );
      if (!sent) {
        // The alert is the only record of this match. Release the claim so the next run retries it.
        result.errors.push({ messageId, error: `alert not sent for ${referenceNumber}; will retry` });
        await db.releaseMessage(messageId, token);
        continue;
      }

      const finished = await db.finishMessage(messageId, token, {
        matched_reference: referenceNumber,
        outcome: 'matched_pending_manual_approval',
        alerted_at: now().toISOString(),
      });
      if (!finished) {
        // The lease expired and another run took over. That run will alert again: a duplicate, not a loss.
        result.errors.push({ messageId, error: `claim lost before finish for ${referenceNumber}` });
        continue;
      }

      try {
        await gmail.applyProcessedLabel(messageId);
      } catch (labelErr: any) {
        result.labelErrors.push({ messageId, error: labelErr?.message || String(labelErr) });
      }
    } catch (e: any) {
      const errorMessage = e?.message || String(e);
      result.errors.push({ messageId, error: errorMessage });
      const sent = await safeAlert(
        alert,
        `[CYFSA Navigator] Payment email processing error${partialReference ? ` - ${partialReference}` : ''}`,
        `An Interac notification email failed to process.\n\nReason: ${errorMessage}\nGmail message: ${gmailMessageLink(messageId)}\nMatched fragments: reference ${partialReference || 'none'}, amount ${partialAmount || 'none'}\n\nCheck the inbox and the payments table manually - a parent's real money may be involved.`
      );
      // Record the failure so a permanently failing message does not re-alert on every run.
      // If this write itself fails, the lease expires and the message is retried.
      try {
        await db.finishMessage(messageId, token, {
          matched_reference: partialReference,
          outcome: `error: ${errorMessage}`,
          alerted_at: sent ? now().toISOString() : null,
        });
        // Label terminal mail so it leaves the query and cannot crowd out later messages.
        try {
          await gmail.applyProcessedLabel(messageId);
        } catch (labelErr: any) {
          result.labelErrors.push({ messageId, error: labelErr?.message || String(labelErr) });
        }
      } catch {
        // best effort; the lease expiry covers it
      }
    }
  }

  return result;
}
