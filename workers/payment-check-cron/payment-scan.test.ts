// Regression tests for the ported payment scan. They pin the same detection and alerting behaviour as
// api/services/gmailAgent.test.ts, using fakes instead of googleapis, Supabase and SMTP.
import { describe, expect, it, vi } from "vitest";
import { decodeBody, scanForPayments, STALE_PENDING_HOURS } from "./payment-scan";
import { decodeBase64UrlToUtf8 } from "./gmail";
import type { GmailMessage, GmailPart, PaymentDbPort, ScanPorts, StalePaymentRow } from "./types";

function b64url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

function message(id: string, body: string): GmailMessage {
  return { payload: { mimeType: "text/plain", body: { data: b64url(body) } } };
}

function makePorts(opts: {
  messages?: { id: string }[];
  byId?: Record<string, GmailMessage | Error>;
  labels?: { id?: string; name?: string }[];
  processed?: string[];
  stale?: StalePaymentRow[];
  staleAlerted?: string[];
  alertResult?: boolean | ((subject: string) => boolean);
  listError?: Error;
} = {}) {
  const processedRows: Record<string, unknown>[] = [];
  const staleInserts: string[] = [];
  const addLabel = vi.fn(async () => undefined);
  const createLabel = vi.fn(async () => "label-new");
  const alertCalls: { subject: string; text: string }[] = [];

  const gmail = {
    listMessages: vi.fn(async () => {
      if (opts.listError) throw opts.listError;
      return opts.messages ?? [];
    }),
    getMessage: vi.fn(async (id: string) => {
      const v = opts.byId?.[id];
      if (v instanceof Error) throw v;
      return v as GmailMessage;
    }),
    listLabels: vi.fn(async () => opts.labels ?? [{ id: "label-1", name: "CYFSA-Navigator-Processed" }]),
    createLabel,
    addLabel,
  };

  const db: PaymentDbPort = {
    isMessageProcessed: async (id) => (opts.processed ?? []).includes(id),
    insertProcessedMessage: async (row) => {
      processedRows.push(row);
    },
    listStalePendingPayments: async () => opts.stale ?? [],
    isStaleAlertRecorded: async (ref) => (opts.staleAlerted ?? []).includes(ref),
    insertStaleAlert: async (ref) => {
      staleInserts.push(ref);
    },
  };

  const alerts = {
    send: vi.fn(async (subject: string, text: string) => {
      alertCalls.push({ subject, text });
      const r = opts.alertResult ?? true;
      return typeof r === "function" ? r(subject) : r;
    }),
  };

  const ports: ScanPorts = { gmail, db, alerts, adminAlertFallbackEmail: "chris@cyfsanavigator.com" };
  return { ports, processedRows, staleInserts, addLabel, createLabel, alertCalls };
}

const run = (ports: ScanPorts) => scanForPayments(ports, decodeBase64UrlToUtf8);

describe("payment scan - matching and alerts", () => {
  it("alerts for a match, records it, and labels the message without granting access", async () => {
    const t = makePorts({
      messages: [{ id: "m1" }],
      byId: { m1: message("m1", "You received $25.00 from a parent. Reference PS-AB12C") },
    });
    const result = await run(t.ports);
    expect(result.scanned).toBe(1);
    expect(result.matchedPendingApproval).toEqual([{ referenceNumber: "PS-AB12C", amount: 25, messageId: "m1" }]);
    expect(t.alertCalls).toHaveLength(1);
    expect(t.alertCalls[0].subject).toContain("Payment match found - confirm to approve - PS-AB12C");
    expect(t.alertCalls[0].text).toContain("NO access was granted");
    expect(t.processedRows).toEqual([
      expect.objectContaining({ message_id: "m1", matched_reference: "PS-AB12C", outcome: "matched_pending_manual_approval" }),
    ]);
    expect(t.addLabel).toHaveBeenCalledWith("m1", "label-1");
  });

  it("alerts when no reference number is present", async () => {
    const t = makePorts({ messages: [{ id: "m2" }], byId: { m2: message("m2", "Deposit of $10 with no memo") } });
    const result = await run(t.ports);
    expect(result.noMatch).toEqual([{ messageId: "m2", reason: "No PS-XXXXX reference number found in message body." }]);
    expect(t.alertCalls[0].subject).toBe("[CYFSA Navigator] Unmatched payment email - no reference number");
    expect(t.processedRows[0]).toMatchObject({ message_id: "m2", outcome: "no_reference_found" });
    expect(t.addLabel).not.toHaveBeenCalled();
  });

  it("alerts when a reference is present but no amount can be parsed", async () => {
    const t = makePorts({ messages: [{ id: "m3" }], byId: { m3: message("m3", "Reference PS-ZZ999 only") } });
    const result = await run(t.ports);
    expect(result.noMatch[0].reason).toBe("Reference PS-ZZ999 found but no dollar amount could be parsed.");
    expect(t.processedRows[0]).toMatchObject({ outcome: "no_amount_found", matched_reference: "PS-ZZ999" });
  });

  it("skips messages already processed without fetching them", async () => {
    const t = makePorts({ messages: [{ id: "m4" }], processed: ["m4"] });
    const result = await run(t.ports);
    expect(result.alreadyProcessed).toBe(1);
    expect(t.ports.gmail.getMessage).not.toHaveBeenCalled();
    expect(t.alertCalls).toHaveLength(0);
  });

  it("leaves a match unprocessed when its alert cannot be sent, so the next run retries it", async () => {
    const t = makePorts({
      messages: [{ id: "m5" }],
      byId: { m5: message("m5", "$50.00 PS-QW345") },
      alertResult: false,
    });
    const result = await run(t.ports);
    expect(result.errors).toEqual([{ messageId: "m5", error: "alert not sent for PS-QW345; will retry" }]);
    expect(t.processedRows).toHaveLength(0);
    expect(t.addLabel).not.toHaveBeenCalled();
  });

  it("records a per-message error, alerts, and marks the message processed so it is not retried forever", async () => {
    const t = makePorts({
      messages: [{ id: "m6" }],
      byId: { m6: new Error("Gmail API get failed (HTTP 500).") },
    });
    const result = await run(t.ports);
    expect(result.errors).toEqual([{ messageId: "m6", error: "Gmail API get failed (HTTP 500)." }]);
    expect(t.alertCalls[0].subject).toBe("[CYFSA Navigator] Payment email processing error");
    expect(t.processedRows[0]).toMatchObject({ message_id: "m6", outcome: "error: Gmail API get failed (HTTP 500)." });
  });

  it("creates the processed label only when there are messages, and only if it is missing", async () => {
    const empty = makePorts({ messages: [] });
    await run(empty.ports);
    expect(empty.ports.gmail.listLabels).not.toHaveBeenCalled();

    const missing = makePorts({ messages: [{ id: "m7" }], byId: { m7: message("m7", "$5 PS-AAAAA") }, labels: [] });
    await run(missing.ports);
    expect(missing.createLabel).toHaveBeenCalledWith("CYFSA-Navigator-Processed");
    expect(missing.addLabel).toHaveBeenCalledWith("m7", "label-new");
  });

  it("propagates a failed message list so the scheduled run reports the failure", async () => {
    const t = makePorts({ listError: new Error("Gmail API messages failed (HTTP 401).") });
    await expect(run(t.ports)).rejects.toThrow("HTTP 401");
  });
});

describe("payment scan - stale pending payments", () => {
  const stale: StalePaymentRow = {
    reference_number: "PS-STALE",
    amount: 30,
    plan: "Basic",
    notes: "email:parent@example.com",
    submitted_at: new Date(Date.now() - (STALE_PENDING_HOURS + 5) * 60 * 60 * 1000).toISOString(),
  };

  it("alerts once for a stale pending payment and records the alert", async () => {
    const t = makePorts({ stale: [stale] });
    const result = await run(t.ports);
    expect(result.stalePending).toEqual([{ referenceNumber: "PS-STALE", pendingSinceHours: 53 }]);
    expect(t.alertCalls[0].text).toContain("Parent email: parent@example.com");
    expect(t.staleInserts).toEqual(["PS-STALE"]);
  });

  it("does not re-alert a payment that already has a recorded stale alert", async () => {
    const t = makePorts({ stale: [stale], staleAlerted: ["PS-STALE"] });
    const result = await run(t.ports);
    expect(result.stalePending).toEqual([]);
    expect(t.alertCalls).toHaveLength(0);
  });

  it("does not record a stale alert when the alert failed to send", async () => {
    const t = makePorts({ stale: [stale], alertResult: false });
    await run(t.ports);
    expect(t.staleInserts).toEqual([]);
  });
});

describe("payment scan - body decoding", () => {
  it("concatenates text/plain and text/html parts, recursing through nested parts", () => {
    const payload: GmailPart = {
      mimeType: "multipart/alternative",
      parts: [
        { mimeType: "text/plain", body: { data: b64url("plain PS-ABCDE") } },
        { mimeType: "multipart/mixed", parts: [{ mimeType: "text/html", body: { data: b64url("<b>$7.50</b>") } }] },
        { mimeType: "application/pdf", body: { data: b64url("ignored") } },
      ],
    };
    expect(decodeBody(payload, decodeBase64UrlToUtf8)).toBe("plain PS-ABCDE\n<b>$7.50</b>\n");
  });

  it("decodes base64url with UTF-8 text and no padding", () => {
    const text = "Montréal — $12.00 PS-ÉÉÉÉÉ?";
    expect(decodeBase64UrlToUtf8(b64url(text))).toBe(text);
  });
});
