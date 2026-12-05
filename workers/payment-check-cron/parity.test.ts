// Parity run: each case from api/services/gmailAgent.test.ts, with the same message bodies, rows and
// expectations, run against the Cloudflare port through fake ports. Googleapis, Supabase and SMTP are replaced
// by the port's interfaces; the assertions are the originals' (mapped to the port's result shape).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { scanForPayments, STALE_PENDING_HOURS } from "./payment-scan";
import { decodeBase64UrlToUtf8 } from "./gmail";
import type { GmailMessage, PaymentDbPort, ScanPorts, StalePaymentRow } from "./types";

const b64 = (t: string) => Buffer.from(t, "utf8").toString("base64url");
const gmailMessage = (id: string, body: string): GmailMessage => ({ payload: { body: { data: b64(body) }, mimeType: "text/plain" } });

type Row = Record<string, any>;
interface Harness {
  messages: { id: string }[];
  bodies: Record<string, GmailMessage | Error>;
  processed: Set<string>;
  stale: StalePaymentRow[];
  staleAlerted: Set<string>;
  inserted: Row[];
  staleInserted: string[];
  mails: { subject: string; text: string }[];
  smtpConfigured: boolean;
  mailFails: boolean;
  addLabel: (m: string, l: string) => Promise<void>;
  approvePayment: ReturnType<typeof vi.fn>;
  activateTrustBasedPayment: ReturnType<typeof vi.fn>;
}

let h: Harness;
beforeEach(() => {
  h = {
    messages: [], bodies: {}, processed: new Set(), stale: [], staleAlerted: new Set(), inserted: [],
    staleInserted: [], mails: [], smtpConfigured: true, mailFails: false,
    addLabel: vi.fn(async (_m: string, _l: string) => undefined),
    approvePayment: vi.fn(), activateTrustBasedPayment: vi.fn(),
  };
});

function ports(): ScanPorts {
  const gmail = {
    listMessages: async () => h.messages,
    getMessage: async (id: string) => {
      const v = h.bodies[id];
      if (v instanceof Error) throw v;
      return v;
    },
    listLabels: async () => [{ id: "label-1", name: "CYFSA-Navigator-Processed" }],
    createLabel: async () => "label-new",
    addLabel: (m: string, l: string) => h.addLabel(m, l),
  };
  const db: PaymentDbPort = {
    isMessageProcessed: async (id) => h.processed.has(id),
    insertProcessedMessage: async (row) => { h.inserted.push(row); },
    listStalePendingPayments: async () => h.stale,
    isStaleAlertRecorded: async (r) => h.staleAlerted.has(r),
    insertStaleAlert: async (r) => { h.staleInserted.push(r); },
  };
  const alerts = {
    send: async (subject: string, text: string) => {
      if (!h.smtpConfigured) return false;
      h.mails.push({ subject, text });
      if (h.mailFails) throw new Error("smtp unavailable"); // port's AlertPort contract: resolves false instead
      return true;
    },
  };
  return { gmail, db, alerts, adminAlertFallbackEmail: "chris@cyfsanavigator.com" };
}
// Same behaviour as the original sendAdminAlert: a failed send is false, never a throw.
const scan = () => {
  const p = ports();
  const base = p.alerts.send;
  p.alerts.send = async (s, t) => { try { return await base(s, t); } catch { return false; } };
  return scanForPayments(p, decodeBase64UrlToUtf8);
};

describe("parity: unmatched message alerting", () => {
  it("alerts and records alerted_at when no reference number is found", async () => {
    h.messages = [{ id: "msg-1" }];
    h.bodies["msg-1"] = gmailMessage("msg-1", "Thanks for your Interac e-transfer of $19.00.");
    const result = await scan();
    expect(result.noMatch).toHaveLength(1);
    expect(h.mails).toHaveLength(1);
    expect(h.mails[0].subject).toContain("no reference number");
    expect(h.mails[0].text).toContain("mail.google.com/mail/u/0/#inbox/msg-1");
    expect(h.inserted[0].outcome).toBe("no_reference_found");
    expect(h.inserted[0].alerted_at).not.toBeNull();
  });

  it("alerts when a reference is found but no dollar amount can be parsed", async () => {
    h.messages = [{ id: "msg-2" }];
    h.bodies["msg-2"] = gmailMessage("msg-2", "Re: PS-ABCDE, your transfer has been deposited.");
    const result = await scan();
    expect(result.noMatch[0].reason).toContain("PS-ABCDE");
    expect(h.mails[0].subject).toContain("PS-ABCDE");
    expect(h.mails[0].text).toContain("reference PS-ABCDE, no amount");
    expect(h.inserted[0].matched_reference).toBe("PS-ABCDE");
    expect(h.inserted[0].alerted_at).not.toBeNull();
  });

  it("never calls approvePayment on a match - only alerts for manual confirmation", async () => {
    h.messages = [{ id: "msg-6" }];
    h.bodies["msg-6"] = gmailMessage("msg-6", "Re: PS-GOOD1, transfer of $19.00 deposited.");
    const result = await scan();
    expect(h.approvePayment).not.toHaveBeenCalled();
    expect(result.matchedPendingApproval).toEqual([{ referenceNumber: "PS-GOOD1", amount: 19, messageId: "msg-6" }]);
    expect(h.mails).toHaveLength(1);
    expect(h.mails[0].subject).toContain("PS-GOOD1");
    expect(h.mails[0].subject).toContain("confirm to approve");
    expect(h.mails[0].text).toContain("POST /api/admin/approve-payment");
    expect(h.mails[0].text).toContain("PS-GOOD1");
    expect(h.inserted[0].outcome).toBe("matched_pending_manual_approval");
    expect(h.inserted[0].alerted_at).not.toBeNull();
  });

  it("never activates access (no code issued) on an email match", async () => {
    h.messages = [{ id: "msg-spoof" }];
    h.bodies["msg-spoof"] = gmailMessage("msg-spoof", "Interac: PS-SPOOF, $149.00 has been deposited.");
    const result = await scan();
    expect(h.activateTrustBasedPayment).not.toHaveBeenCalled();
    expect(h.approvePayment).not.toHaveBeenCalled();
    expect(result.matchedPendingApproval).toHaveLength(1);
    expect(h.inserted[0].outcome).toBe("matched_pending_manual_approval");
    expect(h.mails[0].text).toContain("NO access was granted");
  });

  it("leaves a matched message unprocessed when the owner alert fails, so it is retried", async () => {
    h.messages = [{ id: "msg-retry" }];
    h.bodies["msg-retry"] = gmailMessage("msg-retry", "Interac: PS-RETRY, $149.00 has been deposited.");
    h.mailFails = true;
    const result = await scan();
    expect(h.inserted).toHaveLength(0);
    expect(h.addLabel).not.toHaveBeenCalled();
    expect(result.errors[0].error).toContain("will retry");
    expect(h.activateTrustBasedPayment).not.toHaveBeenCalled();
  });

  it("still records and reports a genuine processing error without approving anything", async () => {
    h.messages = [{ id: "msg-3" }];
    h.bodies["msg-3"] = new Error("Gmail API rate limit exceeded");
    const result = await scan();
    expect(result.errors).toHaveLength(1);
    expect(result.matchedPendingApproval).toHaveLength(0);
    expect(h.approvePayment).not.toHaveBeenCalled();
    expect(h.mails[0].text).toContain("Gmail API rate limit exceeded");
    expect(h.inserted[0].outcome).toContain("Gmail API rate limit exceeded");
  });

  it("does not alert or reprocess a message already recorded", async () => {
    h.messages = [{ id: "msg-4" }];
    h.processed.add("msg-4");
    const result = await scan();
    expect(result.alreadyProcessed).toBe(1);
    expect(h.mails).toHaveLength(0);
  });

  it("does not send an alert (but still reports noMatch) when SMTP isn't configured", async () => {
    h.smtpConfigured = false;
    h.messages = [{ id: "msg-5" }];
    h.bodies["msg-5"] = gmailMessage("msg-5", "no useful content here");
    const result = await scan();
    expect(result.noMatch).toHaveLength(1);
    expect(h.mails).toHaveLength(0);
    expect(h.inserted[0].alerted_at).toBeNull();
  });
});

describe("parity: stale pending payments", () => {
  const stale = (ref: string): StalePaymentRow => ({
    reference_number: ref, amount: 19, plan: "Pro", notes: "email:parent@example.com",
    submitted_at: new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString(),
  });

  it("alerts on a payment pending longer than the threshold with no matching email", async () => {
    h.stale = [stale("PS-STALE")];
    const result = await scan();
    expect(result.stalePending).toHaveLength(1);
    expect(result.stalePending[0].referenceNumber).toBe("PS-STALE");
    expect(h.mails).toHaveLength(1);
    expect(h.mails[0].subject).toContain("PS-STALE");
    expect(h.mails[0].text).toContain("parent@example.com");
    expect(h.staleInserted).toEqual(["PS-STALE"]);
  });

  it("does not re-alert a stale payment that was already alerted", async () => {
    h.stale = [stale("PS-ALREADY")];
    h.staleAlerted.add("PS-ALREADY");
    const result = await scan();
    expect(result.stalePending).toHaveLength(0);
    expect(h.mails).toHaveLength(0);
  });

  it("recognizes forwarded Interac notifications without auto-approving", async () => {
    const forwarded = [
      "From: notify@payments.interac.ca",
      "To: chris@cyfsanavigator.com",
      "Subject: INTERAC e-Transfer: Autodeposit complete",
      "",
      "An INTERAC e-Transfer for $49.99 (CAD) sent to chris@cyfsanavigator.com has been deposited into your account.",
      "Message / Memo: PS-FWD49",
      "Reference Number: CA12345678",
    ].join("\n");
    h.messages = [{ id: "msg-forwarded-1" }];
    h.bodies["msg-forwarded-1"] = gmailMessage("msg-forwarded-1", forwarded);
    const result = await scan();
    expect(result.matchedPendingApproval).toEqual([{ referenceNumber: "PS-FWD49", amount: 49.99, messageId: "msg-forwarded-1" }]);
    expect(h.approvePayment).not.toHaveBeenCalled();
    expect(h.mails).toHaveLength(1);
    expect(h.mails[0].subject).toContain("PS-FWD49");
    expect(h.mails[0].text).toContain("POST /api/admin/approve-payment");
    expect(h.inserted[0].outcome).toBe("matched_pending_manual_approval");
    expect(h.inserted[0].matched_reference).toBe("PS-FWD49");
  });

  it("threshold constant matches the original (48 h)", () => {
    expect(STALE_PENDING_HOURS).toBe(48);
  });
});
