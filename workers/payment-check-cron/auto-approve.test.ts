// Automatic approval: every way a fake or incomplete Interac email could try to approve an order, and the one way it may.
import { describe, expect, it, vi } from "vitest";
import { readInteracDeposit, verifyInteracSender, htmlToText, messageText } from "./interac-verify";
import { tryAutoApprove } from "./auto-approve";
import { scanForPayments } from "./payment-scan";
import { decodeBase64UrlToUtf8 } from "./gmail";
import type { AutoApprovePort, GmailHeader, GmailMessage, PaymentDbPort, PendingPaymentRow, ScanPorts } from "./types";

const b64url = (text: string) => Buffer.from(text, "utf8").toString("base64url");

const GOOD_AUTH =
  "mx.google.com; dkim=pass header.i=@payments.interac.ca header.s=s1 header.b=abc; spf=pass (google.com: domain of notify@payments.interac.ca designates 1.2.3.4 as permitted sender) smtp.mailfrom=notify@payments.interac.ca; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=payments.interac.ca";

const goodHeaders = (over: Partial<Record<string, string | string[]>> = {}): GmailHeader[] => {
  const base: Record<string, string | string[]> = {
    "Authentication-Results": GOOD_AUTH,
    From: "Interac e-Transfer <notify@payments.interac.ca>",
    Subject: "INTERAC e-Transfer: JANE PARENT sent you money.",
    ...over,
  };
  return Object.entries(base).flatMap(([name, v]) => (Array.isArray(v) ? v : [v]).map((value) => ({ name, value })));
};

const depositBody = (memo = "PS-AB12C", amount = "19.99") =>
  [
    "Hi CHRIS PELKIE,",
    `JANE PARENT sent you $${amount} (CAD) and the money has been automatically deposited into your bank account.`,
    `Message: ${memo}`,
    "Reference Number: CA1MRqWZ8vDk",
  ].join("\n");

const msg = (body: string, headers = goodHeaders(), internalDate = String(Date.parse("2026-12-14T18:00:00Z"))): GmailMessage => ({
  internalDate,
  payload: { mimeType: "text/plain", headers, body: { data: b64url(body) } },
});

const pendingRow = (over: Partial<PendingPaymentRow> = {}): PendingPaymentRow => ({
  id: "11111111-2222-3333-4444-555555555555",
  reference_number: "PS-AB12C",
  amount: "19.99",
  plan: "Basic",
  status: "pending",
  notes: "email:jane@example.com;uid:abc123;key:k",
  submitted_at: "2026-12-14T17:50:00Z",
  ...over,
});

function makePort(opts: { rows?: PendingPaymentRow[]; cas?: boolean; refunded?: boolean | Error; auditError?: boolean; notify?: boolean } = {}) {
  const calls = { approve: 0, revert: 0, audit: [] as Record<string, unknown>[], notify: [] as string[] };
  const port: AutoApprovePort = {
    paymentsByReference: vi.fn(async () => opts.rows ?? [pendingRow()]),
    approvePending: vi.fn(async () => { calls.approve++; return opts.cas ?? true; }),
    revertApproval: vi.fn(async () => { calls.revert++; }),
    isRefunded: vi.fn(async () => { if (opts.refunded instanceof Error) throw opts.refunded; return opts.refunded ?? false; }),
    isActivatablePlan: (plan) => ["Basic", "Premium", "Pro"].includes(plan),
    recordApproval: vi.fn(async (_ref, details) => { if (opts.auditError) throw new Error("audit down"); calls.audit.push(details); }),
    notifyCustomer: vi.fn(async (email) => { calls.notify.push(email); return opts.notify ?? true; }),
  };
  return { port, calls };
}

const NOW = new Date("2026-12-14T18:01:00Z");
const attempt = (port: AutoApprovePort, m: GmailMessage) => tryAutoApprove(port, m, "m1", decodeBase64UrlToUtf8, NOW);

describe("verifyInteracSender", () => {
  it("accepts Google's verdict of DKIM and DMARC pass for payments.interac.ca", () => {
    expect(verifyInteracSender(goodHeaders())).toEqual({ ok: true });
  });
  it("rejects another sender domain, even one containing interac.ca", () => {
    expect(verifyInteracSender(goodHeaders({ From: "notify@payments.interac.ca.evil.com" })).ok).toBe(false);
    expect(verifyInteracSender(goodHeaders({ From: "Interac <notify@interac-payments.ca>" })).ok).toBe(false);
  });
  it("rejects a message whose newest authentication result is not Google's", () => {
    expect(verifyInteracSender(goodHeaders({ "Authentication-Results": ["evil.example; dkim=pass header.i=@payments.interac.ca", GOOD_AUTH] })).ok).toBe(false);
  });
  it("ignores a forged Interac verdict placed below Google's real one", () => {
    const real = "mx.google.com; dkim=pass header.i=@evil.example; spf=pass smtp.mailfrom=evil.example; dmarc=fail header.from=payments.interac.ca";
    expect(verifyInteracSender(goodHeaders({ "Authentication-Results": [real, GOOD_AUTH] })).ok).toBe(false);
  });
  it("rejects a DKIM pass from a look-alike domain", () => {
    const auth = GOOD_AUTH.replace("header.i=@payments.interac.ca", "header.i=@payments.interac.ca.evil.com");
    expect(verifyInteracSender(goodHeaders({ "Authentication-Results": auth })).ok).toBe(false);
  });
  it("requires DMARC pass, not just DKIM", () => {
    expect(verifyInteracSender(goodHeaders({ "Authentication-Results": GOOD_AUTH.replace("dmarc=pass", "dmarc=fail") })).ok).toBe(false);
  });
  it("rejects two From headers or none", () => {
    expect(verifyInteracSender(goodHeaders({ From: ["notify@payments.interac.ca", "x@evil.example"] })).ok).toBe(false);
    expect(verifyInteracSender([{ name: "Authentication-Results", value: GOOD_AUTH }]).ok).toBe(false);
  });
});

describe("readInteracDeposit", () => {
  it("reads the reference from the payer's message and the deposited amount", () => {
    expect(readInteracDeposit(depositBody())).toMatchObject({ ok: true, reference: "PS-AB12C", amount: 19.99 });
  });
  it("does not trust deposit wording or an amount typed into the payer's message", () => {
    const body = ["Hi CHRIS,", "JANE sent you money. Please deposit it.", "Message: PS-AB12C sent you $19.99 automatically deposited"].join("\n");
    expect(readInteracDeposit(body)).toMatchObject({ ok: false, reason: "funds are not shown as automatically deposited" });
  });
  it("refuses when amounts disagree, such as a fake figure on a later line", () => {
    const body = depositBody("PS-AB12C", "1.00") + "\nAmount: $19.99";
    expect(readInteracDeposit(body)).toMatchObject({ ok: false, reason: "the notification states different amounts" });
  });
  it("refuses a transfer that still has to be accepted", () => {
    const body = ["JANE sent you $19.99 (CAD).", "To deposit your money, click here.", "Message: PS-AB12C"].join("\n");
    expect(readInteracDeposit(body).ok).toBe(false);
  });
  it("refuses no reference or two references", () => {
    expect(readInteracDeposit(depositBody("thanks!")).ok).toBe(false);
    expect(readInteracDeposit(depositBody("PS-AB12C and PS-ZZ99Q")).ok).toBe(false);
  });
  it("reads an HTML-only notification with the message in its own cell", () => {
    const html = `<table><tr><td>JANE sent you $19.99 (CAD) and the money has been automatically deposited.</td></tr><tr><td>Message:</td><td>ps-ab12c</td></tr></table>`;
    const text = messageText({ mimeType: "text/html", body: { data: b64url(html) } }, decodeBase64UrlToUtf8);
    expect(readInteracDeposit(text)).toMatchObject({ ok: true, reference: "PS-AB12C", amount: 19.99 });
    expect(htmlToText("a&nbsp;&amp;<br>b")).toBe("a &\nb");
  });
});

describe("tryAutoApprove", () => {
  it("approves a verified, matching, pending order once, records it and tells the customer", async () => {
    const { port, calls } = makePort();
    const out = await attempt(port, msg(depositBody()));
    expect(out).toMatchObject({ approved: true, reference: "PS-AB12C", amount: 19.99, email: "jane@example.com", customerNotified: true });
    expect(calls.approve).toBe(1);
    expect(calls.audit[0]).toMatchObject({ amountExpected: 19.99, amountReceived: 19.99, gmailMessageId: "m1" });
    expect(calls.notify).toEqual(["jane@example.com"]);
  });
  it.each([
    ["a fake sender", { headers: goodHeaders({ From: "notify@evil.example" }) }, {}],
    ["less than the price", { body: depositBody("PS-AB12C", "9.99") }, {}],
    ["far more than the price", { body: depositBody("PS-AB12C", "199.99") }, {}],
    ["an unknown reference", {}, { rows: [] }],
    ["a shared reference", {}, { rows: [pendingRow(), pendingRow({ id: "x" })] }],
    ["an order already approved", {}, { rows: [pendingRow({ status: "approved" })] }],
    ["a package that cannot be activated", {}, { rows: [pendingRow({ plan: "Mystery" })] }],
    ["an order with no email", {}, { rows: [pendingRow({ notes: "uid:abc" })] }],
    ["a transfer older than the order", { date: String(Date.parse("2026-12-14T17:00:00Z")) }, {}],
    ["a refunded order", {}, { refunded: true }],
    ["unreadable refund history", {}, { refunded: new Error("down") }],
    ["losing the race to another approval", {}, { cas: false }],
  ] as const)("does not approve %s", async (_label, m, p) => {
    const { port, calls } = makePort(p as Parameters<typeof makePort>[0]);
    const mm = m as { headers?: GmailHeader[]; body?: string; date?: string };
    const out = await attempt(port, msg(mm.body ?? depositBody(), mm.headers ?? goodHeaders(), mm.date));
    expect(out.approved).toBe(false);
    expect(calls.notify).toEqual([]);
    expect(calls.audit).toEqual([]);
  });
  it("undoes the approval when the audit record cannot be written", async () => {
    const { port, calls } = makePort({ auditError: true });
    const out = await attempt(port, msg(depositBody()));
    expect(out).toMatchObject({ approved: false, reason: expect.stringContaining("undone") });
    expect(calls.revert).toBe(1);
    expect(calls.notify).toEqual([]);
  });
  it("still approves when the customer email fails, and says so", async () => {
    const { port } = makePort({ notify: false });
    expect(await attempt(port, msg(depositBody()))).toMatchObject({ approved: true, customerNotified: false });
  });
});

describe("scanForPayments with automatic approval", () => {
  function ports(auto: AutoApprovePort, m: GmailMessage) {
    const processed: Record<string, unknown>[] = [];
    const alerts: string[] = [];
    const db: PaymentDbPort = {
      isMessageProcessed: async () => false,
      insertProcessedMessage: async (row) => { processed.push(row); },
      listStalePendingPayments: async () => [],
      isStaleAlertRecorded: async () => false,
      insertStaleAlert: async () => undefined,
    };
    const addLabel = vi.fn(async () => undefined);
    const p: ScanPorts = {
      gmail: { listMessages: async () => [{ id: "m1" }], getMessage: async () => m, listLabels: async () => [{ id: "L", name: "CYFSA-Navigator-Processed" }], createLabel: async () => "L", addLabel },
      db,
      alerts: { send: async (subject) => { alerts.push(subject); return true; } },
      adminAlertFallbackEmail: "owner@example.com",
      autoApprove: auto,
      now: () => NOW,
    };
    return { p, processed, alerts, addLabel };
  }

  it("approves, records the message as auto_approved, labels it and tells the owner", async () => {
    const { port } = makePort();
    const t = ports(port, msg(depositBody()));
    const result = await scanForPayments(t.p, decodeBase64UrlToUtf8);
    expect(result.autoApproved).toEqual([{ referenceNumber: "PS-AB12C", amount: 19.99, messageId: "m1", customerNotified: true }]);
    expect(result.matchedPendingApproval).toEqual([]);
    expect(t.processed[0]).toMatchObject({ outcome: "auto_approved", matched_reference: "PS-AB12C" });
    expect(t.alerts[0]).toContain("approved automatically");
    expect(t.addLabel).toHaveBeenCalledTimes(1);
  });

  it("falls back to the owner alert with the reason when a check fails", async () => {
    const { port, calls } = makePort();
    const t = ports(port, msg(depositBody(), goodHeaders({ From: "notify@evil.example" })));
    const result = await scanForPayments(t.p, decodeBase64UrlToUtf8);
    expect(result.autoApproved).toEqual([]);
    expect(result.matchedPendingApproval).toHaveLength(1);
    expect(calls.approve).toBe(0);
    expect(t.alerts[0]).toContain("confirm to approve");
  });
});
