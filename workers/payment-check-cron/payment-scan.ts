// Port of api/services/gmailAgent.ts scanForPayments(). Detection and alerting logic is kept as in the
// original: a match only ever produces an admin alert. Access is never granted by this worker.

import type { AlertPort, GmailMessage, GmailPart, PaymentDbPort, ScanPorts, ScanResult } from "./types";

export const SENDER_QUERY = "from:(interac.ca OR payments.interac.ca) newer_than:7d";
export const REFERENCE_PATTERN = /\bPS-[A-Z0-9]{5}\b/;
export const AMOUNT_PATTERN = /\$\s?([0-9]+(?:\.[0-9]{2})?)/;
export const PROCESSED_LABEL_NAME = "CYFSA-Navigator-Processed";
export const STALE_PENDING_HOURS = 48;

export function gmailMessageLink(messageId: string): string {
  return `https://mail.google.com/mail/u/0/#inbox/${messageId}`;
}

export function decodeBody(payload: GmailPart | undefined, decodeBase64Url: (data: string) => string): string {
  let text = "";
  const walk = (part: GmailPart | undefined) => {
    if (!part) return;
    if (part.body?.data && (part.mimeType === "text/plain" || part.mimeType === "text/html")) {
      text += decodeBase64Url(part.body.data) + "\n";
    }
    if (part.parts) part.parts.forEach(walk);
  };
  walk(payload);
  return text;
}

async function checkStalePendingPayments(
  db: PaymentDbPort,
  alerts: AlertPort,
  now: number = Date.now(),
): Promise<ScanResult["stalePending"]> {
  const alerted: ScanResult["stalePending"] = [];
  const cutoff = new Date(now - STALE_PENDING_HOURS * 60 * 60 * 1000).toISOString();

  let stalePayments: Awaited<ReturnType<PaymentDbPort["listStalePendingPayments"]>> = [];
  try {
    stalePayments = await db.listStalePendingPayments(cutoff);
  } catch (err) {
    console.error("[payment-check] failed to query stale pending payments", err);
    return alerted;
  }

  for (const payment of stalePayments) {
    const referenceNumber = payment.reference_number;
    if (!referenceNumber) continue;

    // Fail closed: if the duplicate check cannot be read, do not alert this run.
    let recorded: boolean;
    try {
      recorded = await db.isStaleAlertRecorded(referenceNumber);
    } catch {
      continue;
    }
    if (recorded) continue;

    const pendingSinceHours = Math.round((Date.now() - new Date(payment.submitted_at).getTime()) / (60 * 60 * 1000));
    const email = (payment.notes || "").replace(/^email:/, "").trim();

    const sent = await alerts.send(
      `[CYFSA Navigator] Payment stuck pending ${pendingSinceHours}h with no matching e-transfer email - ${referenceNumber}`,
      `A payment request has been pending for ${pendingSinceHours} hours (threshold: ${STALE_PENDING_HOURS}h) with no matching Interac e-transfer notification email found in the inbox at all.\n\n` +
        `Reference number: ${referenceNumber}\n` +
        `Plan: ${payment.plan}\n` +
        `Expected amount: $${payment.amount}\n` +
        `Parent email: ${email || "(not recorded)"}\n` +
        `Requested at: ${payment.submitted_at}\n\n` +
        `This usually means the parent's e-transfer notification was never sent, was missed by the scan, or the parent hasn't actually sent the money yet. Check the inbox manually and/or reach out to the parent.`,
    );

    if (sent) {
      await db.insertStaleAlert(referenceNumber);
    }
    alerted.push({ referenceNumber, pendingSinceHours });
  }

  return alerted;
}

/** One scan run: scans recent Interac emails, detects matches, and alerts for manual approval. */
export async function scanForPayments(ports: ScanPorts, decodeBase64Url: (data: string) => string): Promise<ScanResult> {
  const { gmail, db, alerts } = ports;
  const result: ScanResult = { scanned: 0, alreadyProcessed: 0, matchedPendingApproval: [], noMatch: [], errors: [], stalePending: [] };

  const messages = await gmail.listMessages(SENDER_QUERY, 50);
  result.scanned = messages.length;

  let labelId: string | null = null;
  if (messages.length > 0) {
    labelId = await getOrCreateProcessedLabel(gmail);
  }

  for (const msgRef of messages) {
    const messageId = msgRef.id;
    let partialReference: string | null = null;
    let partialAmount: string | null = null;
    // Fail closed: an unreadable duplicate check means this run neither alerts nor records anything for the message.
    let processed: boolean;
    try {
      processed = await db.isMessageProcessed(messageId);
    } catch (e) {
      result.errors.push({ messageId, error: `duplicate check unavailable; not alerting: ${(e as { message?: string } | null)?.message || String(e)}` });
      continue;
    }
    try {
      if (processed) {
        result.alreadyProcessed++;
        continue;
      }

      const full: GmailMessage = await gmail.getMessage(messageId);
      const bodyText = decodeBody(full.payload, decodeBase64Url);

      const refMatch = bodyText.match(REFERENCE_PATTERN);
      const amountMatch = bodyText.match(AMOUNT_PATTERN);
      partialReference = refMatch?.[0] || null;
      partialAmount = amountMatch?.[0] || null;

      if (!refMatch) {
        const reason = "No PS-XXXXX reference number found in message body.";
        result.noMatch.push({ messageId, reason });
        const alertSent = await alerts.send(
          `[CYFSA Navigator] Unmatched payment email - no reference number`,
          `An Interac notification email couldn't be matched to a payment request.\n\nReason: ${reason}\nGmail message: ${gmailMessageLink(messageId)}\nMatched fragments: none\n\nA parent may have sent real money with nothing to link it to their account - check the inbox manually.`,
        );
        await db.insertProcessedMessage({
          message_id: messageId,
          outcome: "no_reference_found",
          alerted_at: alertSent ? new Date().toISOString() : null,
        });
        continue;
      }
      if (!amountMatch) {
        const reason = `Reference ${refMatch[0]} found but no dollar amount could be parsed.`;
        result.noMatch.push({ messageId, reason });
        const alertSent = await alerts.send(
          `[CYFSA Navigator] Unmatched payment email - no amount - ${refMatch[0]}`,
          `An Interac notification email couldn't be matched to a payment request.\n\nReason: ${reason}\nGmail message: ${gmailMessageLink(messageId)}\nMatched fragments: reference ${refMatch[0]}, no amount\n\nA parent may have sent real money with nothing to link it to their account - check the inbox manually.`,
        );
        await db.insertProcessedMessage({
          message_id: messageId,
          matched_reference: refMatch[0],
          outcome: "no_amount_found",
          alerted_at: alertSent ? new Date().toISOString() : null,
        });
        continue;
      }

      const referenceNumber = refMatch[0];
      const amount = Number.parseFloat(amountMatch[1]);

      // Detection only. Access is granted solely by the owner's admin-secret-gated approve-payment route.
      result.matchedPendingApproval.push({ referenceNumber, amount, messageId });

      const alertSent = await alerts.send(
        `[CYFSA Navigator] Payment match found - confirm to approve - ${referenceNumber}`,
        `A possible e-transfer match was found. NO access was granted. Verify the deposit in your bank account before approving.\n\n` +
          `Reference number: ${referenceNumber}\n` +
          `Amount detected: $${amount}\n` +
          `Gmail message: ${gmailMessageLink(messageId)}\n\n` +
          `Approve with:\n` +
          `POST /api/admin/approve-payment\n` +
          `  header: x-admin-secret: <ADMIN_SECRET>\n` +
          `  body: {"referenceNumber":"${referenceNumber}","amountReceived":${amount}}`,
      );

      // An unsent alert leaves the message unprocessed, so the next run retries it.
      if (!alertSent) {
        result.errors.push({ messageId, error: `alert not sent for ${referenceNumber}; will retry` });
        continue;
      }

      await db.insertProcessedMessage({
        message_id: messageId,
        matched_reference: referenceNumber,
        outcome: "matched_pending_manual_approval",
        alerted_at: new Date().toISOString(),
      });

      await gmail.addLabel(messageId, labelId as string);
    } catch (e: unknown) {
      const errorMessage = (e as { message?: string } | null)?.message || String(e);
      result.errors.push({ messageId, error: errorMessage });
      const alertSent = await alerts.send(
        `[CYFSA Navigator] Payment email processing error${partialReference ? ` - ${partialReference}` : ""}`,
        `An Interac notification email failed to process.\n\nReason: ${errorMessage}\nGmail message: ${gmailMessageLink(messageId)}\nMatched fragments: reference ${partialReference || "none"}, amount ${partialAmount || "none"}\n\nCheck the inbox and the payments table manually - a parent's real money may be involved.`,
      );
      // Mark processed so a permanently failing message is not retried and re-logged on every run.
      try {
        await db.insertProcessedMessage({
          message_id: messageId,
          matched_reference: partialReference,
          outcome: `error: ${errorMessage}`,
          alerted_at: alertSent ? new Date().toISOString() : null,
        });
      } catch {
        // best-effort: if this insert fails the next run sees the message again
      }
    }
  }

  result.stalePending = await checkStalePendingPayments(db, alerts);

  return result;
}

async function getOrCreateProcessedLabel(gmail: ScanPorts["gmail"]): Promise<string> {
  const labels = await gmail.listLabels();
  const existing = labels.find((l) => l.name === PROCESSED_LABEL_NAME);
  if (existing?.id) return existing.id;
  return gmail.createLabel(PROCESSED_LABEL_NAME);
}
