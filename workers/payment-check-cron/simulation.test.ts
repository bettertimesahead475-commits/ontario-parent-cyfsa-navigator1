// Simulated end-to-end runs of runPaymentCheck() against an in-memory fake of Google OAuth, Gmail, the Gmail send
// endpoint and Supabase PostgREST. No network and no credentials. Covers duplicate protection and failure recovery.
import { beforeEach, describe, expect, it } from "vitest";
import { runPaymentCheck, type Env } from "./index";

type Msg = { id: string; body: string };

interface World {
  messages: Msg[];
  labels: { id: string; name: string }[];
  labelled: Set<string>;
  processed: Map<string, Record<string, unknown>>;
  payments: { reference_number: string; amount: number; plan: string; notes: string; submitted_at: string; status: string }[];
  staleAlerts: Set<string>;
  sentMail: { to: string; raw: string }[];
  // Failure switches
  failTokenRead: boolean;
  failGmailList: boolean;
  failSendStatus: number | null; // e.g. 500 to simulate an alert that cannot be sent
  failProcessedRead: boolean;
  failProcessedWrite: boolean;
}

let w: World;
const env: Env = {
  GMAIL_OAUTH_CLIENT_ID: "client",
  GMAIL_OAUTH_CLIENT_SECRET: "secret",
  GMAIL_REFRESH_TOKEN: "modify-token",
  GMAIL_OAUTH_REFRESH_TOKEN: "send-token",
  GMAIL_SENDER_ADDRESS: "sender@example.test",
  SUPABASE_URL: "https://db.example.test",
  SUPABASE_SERVICE_ROLE_KEY: "service",
  ADMIN_ALERT_EMAIL: "admin@example.test",
};

const b64url = (t: string) => Buffer.from(t, "utf8").toString("base64url");
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function fakeFetch(): typeof fetch {
  return (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = (init.method || "GET").toUpperCase();
    const body = init.body ? String(init.body) : "";
    if (url.hostname === "oauth2.googleapis.com") {
      if (body.includes("refresh_token=modify-token") && w.failTokenRead) return json({ error: "invalid_grant" }, 400);
      return json({ access_token: body.includes("send-token") ? "send-at" : "read-at" });
    }
    if (url.hostname === "gmail.googleapis.com") {
      const path = url.pathname;
      if (path.endsWith("/messages/send") && method === "POST") {
        if (w.failSendStatus) return json({}, w.failSendStatus);
        const raw = JSON.parse(body).raw as string;
        w.sentMail.push({ to: "admin@example.test", raw: Buffer.from(raw, "base64url").toString("utf8") });
        return json({ id: `sent-${w.sentMail.length}` });
      }
      if (path.endsWith("/messages") && method === "GET") {
        if (w.failGmailList) return json({}, 429);
        return json({ messages: w.messages.map((m) => ({ id: m.id })) });
      }
      if (path.endsWith("/labels") && method === "GET") return json({ labels: w.labels });
      if (path.endsWith("/labels") && method === "POST") {
        const label = { id: "label-new", name: JSON.parse(body).name };
        w.labels.push(label);
        return json({ id: label.id });
      }
      const get = path.match(/\/messages\/([^/]+)$/);
      if (get && method === "GET") {
        const m = w.messages.find((x) => x.id === get[1]);
        return m ? json({ payload: { mimeType: "text/plain", body: { data: b64url(m.body) } } }) : json({}, 404);
      }
      const modify = path.match(/\/messages\/([^/]+)\/modify$/);
      if (modify && method === "POST") {
        w.labelled.add(modify[1]);
        return json({});
      }
    }
    if (url.hostname === "db.example.test") {
      const table = url.pathname.replace("/rest/v1/", "");
      if (table === "gmail_processed_messages" && method === "GET") {
        if (w.failProcessedRead) return json({ message: "db down" }, 503);
        const id = url.searchParams.get("message_id")?.replace("eq.", "");
        return json(id && w.processed.has(id) ? [{ message_id: id }] : []);
      }
      if (table === "gmail_processed_messages" && method === "POST") {
        if (w.failProcessedWrite) return json({ message: "down" }, 503);
        const row = JSON.parse(body);
        w.processed.set(row.message_id, row);
        return new Response(null, { status: 201 });
      }
      if (table === "payments") return json(w.payments.filter((p) => p.status === "pending"));
      if (table === "stale_payment_alerts" && method === "GET") {
        const ref = url.searchParams.get("reference_number")?.replace("eq.", "") || "";
        return json(w.staleAlerts.has(ref) ? [{ reference_number: ref }] : []);
      }
      if (table === "stale_payment_alerts" && method === "POST") {
        w.staleAlerts.add(JSON.parse(body).reference_number);
        return new Response(null, { status: 201 });
      }
    }
    throw new Error(`unexpected request ${method} ${url}`);
  }) as typeof fetch;
}

// Decodes the RFC 2822 message built by functions/api/_mailer.ts (RFC 2047 subject, base64 body).
function decodeMail(raw: string): { subject: string; body: string } {
  const [head, ...rest] = raw.split("\r\n\r\n");
  const encoded = /^Subject: =\?UTF-8\?B\?(.+)\?=$/m.exec(head)?.[1] ?? "";
  const subject = Buffer.from(encoded, "base64").toString("utf8");
  const body = Buffer.from(rest.join("").replace(/\r\n/g, ""), "base64").toString("utf8");
  return { subject, body };
}

const interac = (id: string, ref: string, amount: string): Msg => ({
  id,
  body: `Interac e-Transfer of ${amount} CAD deposited. Message: ${ref}`,
});

beforeEach(() => {
  w = {
    messages: [], labels: [{ id: "label-1", name: "CYFSA-Navigator-Processed" }], labelled: new Set(), processed: new Map(),
    payments: [], staleAlerts: new Set(), sentMail: [],
    failTokenRead: false, failGmailList: false, failSendStatus: null, failProcessedRead: false, failProcessedWrite: false,
  };
});

describe("simulated payment-check runs", () => {
  it("alerts once for a genuine e-transfer, labels it, and does nothing on the next run (duplicate protection)", async () => {
    w.messages = [interac("m1", "PS-AB12C", "$25.00")];
    const first = await runPaymentCheck(env, fakeFetch());
    expect(first.matchedPendingApproval).toEqual([{ referenceNumber: "PS-AB12C", amount: 25, messageId: "m1" }]);
    expect(w.sentMail).toHaveLength(1);
    expect(decodeMail(w.sentMail[0].raw).subject).toBe("[CYFSA Navigator] Payment match found - confirm to approve - PS-AB12C");
    expect(w.labelled.has("m1")).toBe(true);

    const second = await runPaymentCheck(env, fakeFetch());
    expect(second.alreadyProcessed).toBe(1);
    expect(second.matchedPendingApproval).toHaveLength(0);
    expect(w.sentMail).toHaveLength(1);
  });

  it("never grants access: the only side effects are a mail, a processed row and a label", async () => {
    w.messages = [interac("m2", "PS-ZZ999", "$149.00")];
    await runPaymentCheck(env, fakeFetch());
    expect([...w.processed.values()][0]).toMatchObject({ outcome: "matched_pending_manual_approval" });
    expect(decodeMail(w.sentMail[0].raw).body).toContain("NO access was granted");
  });

  it("when the alert cannot be sent, the message stays unprocessed and the next run retries it exactly once", async () => {
    w.messages = [interac("m3", "PS-RT777", "$10.00")];
    w.failSendStatus = 500;
    const failed = await runPaymentCheck(env, fakeFetch());
    expect(failed.errors[0].error).toContain("will retry");
    expect(w.processed.size).toBe(0);
    expect(w.labelled.size).toBe(0);

    w.failSendStatus = null;
    const retried = await runPaymentCheck(env, fakeFetch());
    expect(retried.matchedPendingApproval).toHaveLength(1);
    expect(w.sentMail).toHaveLength(1);
    expect(w.processed.size).toBe(1);
  });

  it("a Gmail token refresh failure aborts the run before any alert or write", async () => {
    w.messages = [interac("m4", "PS-TK111", "$10.00")];
    w.failTokenRead = true;
    await expect(runPaymentCheck(env, fakeFetch())).rejects.toThrow("HTTP 400");
    expect(w.sentMail).toHaveLength(0);
    expect(w.processed.size).toBe(0);
  });

  it("a failed Gmail list (rate limit) propagates so the run is reported as failed", async () => {
    w.failGmailList = true;
    await expect(runPaymentCheck(env, fakeFetch())).rejects.toThrow("HTTP 429");
    expect(w.sentMail).toHaveLength(0);
  });

  it("an unreadable duplicate check fails closed: no alert is sent for that message", async () => {
    w.messages = [interac("m5", "PS-DB0ND", "$10.00")];
    w.failProcessedRead = true;
    const result = await runPaymentCheck(env, fakeFetch());
    expect(result.errors[0].error).toContain("duplicate check unavailable; not alerting");
    expect(w.sentMail).toHaveLength(0);
    expect(w.processed.size).toBe(0);
  });

  it("an unreadable stale-alert check fails closed: no stale alert is sent", async () => {
    w.payments = [{ reference_number: "PS-OLD01", amount: 19, plan: "Pro", notes: "email:p@example.test", submitted_at: new Date(Date.now() - 72 * 3600e3).toISOString(), status: "pending" }];
    w.messages = [];
    const original = fakeFetch();
    const failing = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("stale_payment_alerts")) return json({ message: "down" }, 503);
      return original(input, init);
    }) as typeof fetch;
    const result = await runPaymentCheck(env, failing);
    expect(result.stalePending).toHaveLength(0);
    expect(w.sentMail).toHaveLength(0);
  });

  it("a stale pending payment is alerted once and deduplicated on the next run", async () => {
    w.payments = [{ reference_number: "PS-OLD02", amount: 19, plan: "Pro", notes: "email:p@example.test", submitted_at: new Date(Date.now() - 72 * 3600e3).toISOString(), status: "pending" }];
    await runPaymentCheck(env, fakeFetch());
    await runPaymentCheck(env, fakeFetch());
    expect(w.sentMail).toHaveLength(1);
    expect(decodeMail(w.sentMail[0].raw).subject).toContain("PS-OLD02");
    expect(w.staleAlerts.has("PS-OLD02")).toBe(true);
  });

  it("a failed processed-row write after a sent alert is the known residual risk: the next run re-alerts (documented in the PR)", async () => {
    w.messages = [interac("m6", "PS-WR888", "$10.00")];
    w.failProcessedWrite = true;
    await runPaymentCheck(env, fakeFetch());
    expect(w.sentMail).toHaveLength(1);
    w.failProcessedWrite = false;
    await runPaymentCheck(env, fakeFetch());
    expect(w.sentMail).toHaveLength(2);
  });
});
