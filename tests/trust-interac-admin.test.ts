// Tests for the trust-path revenue summary, the admin console API, and the per-confirmation admin alert.
// Fake fetch only; no network, no credentials.
import { describe, expect, it, vi } from "vitest";
import { summarizeTrustPayments } from "../functions/api/_trust-revenue";
import { handleTrustAdmin } from "../functions/api/admin/trust-interac";
import { alertAdminOfConfirmation, confirmTrustPayment } from "../functions/api/_trust-interac";

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });

describe("revenue summary keeps verified money, pending money and access apart", () => {
  it("counts approved as revenue, confirmed-pending as pending (not revenue), and codes as access", () => {
    const s = summarizeTrustPayments(
      [
        { reference_number: "PS-AAAA1", plan: "Basic", amount: 19.99, status: "approved" },
        { reference_number: "PS-BBBB2", plan: "Pro", amount: 49.99, status: "pending", customer_confirmed_at: "2026-12-04T10:00:00Z" },
        { reference_number: "PS-CCCC3", plan: "Basic", amount: 19.99, status: "pending" },
        { reference_number: "PS-DDDD4", plan: "Basic", amount: 19.99, status: "pending", customer_confirmed_at: "2026-12-04T10:00:00Z", trust_suspended_at: "2026-12-04T11:00:00Z" },
        { reference_number: "PS-EEEE5", plan: "Basic", amount: 19.99, status: "approved" },
      ],
      [{ reference_number: "PS-AAAA1", used_at: "2026-12-04T10:05:00Z" }, { reference_number: "PS-BBBB2", used_at: null }],
      new Set(["PS-EEEE5"]),
    );
    expect(s.verifiedRevenueCad).toBe(19.99);
    expect(s.verifiedOrderCount).toBe(1);
    expect(s.refundedOrderCount).toBe(1);
    expect(s.refundedCad).toBe(19.99);
    expect(s.pendingVerificationCad).toBe(49.99);
    expect(s.pendingVerificationOrderCount).toBe(1);
    expect(s.unconfirmedPendingOrderCount).toBe(1);
    expect(s.suspendedOrderCount).toBe(1);
    expect(s.accessCodesIssued).toBe(2);
    expect(s.accessCodesRedeemed).toBe(1);
  });

  it("a confirmed-but-unverified order is never counted as revenue", () => {
    const s = summarizeTrustPayments([{ reference_number: "PS-ZZZZ9", plan: "Pro", amount: 49.99, status: "pending", customer_confirmed_at: "2026-12-04T10:00:00Z" }], [], new Set());
    expect(s.verifiedRevenueCad).toBe(0);
    expect(s.pendingVerificationCad).toBe(49.99);
  });
});

describe("admin console API", () => {
  const env = { ADMIN_EMAILS: "admin@example.test", STAGING_SUPABASE_URL: "https://db.example.test", STAGING_SUPABASE_SERVICE_ROLE_KEY: "svc" };
  const adminVerify = async () => ({ status: "verified", uid: "admin-uid", email: "admin@example.test", emailVerified: true }) as never;
  const customerVerify = async () => ({ status: "verified", uid: "u1", email: "parent@example.test", emailVerified: true }) as never;

  it("refuses a non-administrator before touching any data", async () => {
    const fetcher = vi.fn();
    const r = await handleTrustAdmin(new Request("https://x.test/api/admin/trust-interac"), env, customerVerify, fetcher as unknown as typeof fetch);
    expect(r.status).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("returns the summary and open confirmations to an administrator", async () => {
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/storage/")) return json([]); // audit trail: no refunds recorded
      if (url.includes("/rest/v1/payments?")) return json([{ reference_number: "PS-BBBB2", plan: "Pro", amount: 49.99, status: "pending", customer_confirmed_at: "2026-12-04T10:00:00Z", trust_suspended_at: null }]);
      if (url.includes("/rest/v1/access_codes?")) return json([]);
      if (url.includes("/rest/v1/")) return json([]);
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;
    const r = await handleTrustAdmin(new Request("https://x.test/api/admin/trust-interac"), env, adminVerify, fetcher);
    expect(r.status).toBe(200);
    const body = await r.json() as { summary: { verifiedRevenueCad: number; pendingVerificationCad: number }; openConfirmations: Array<{ referenceNumber: string }> };
    expect(body.summary.verifiedRevenueCad).toBe(0);
    expect(body.summary.pendingVerificationCad).toBe(49.99);
    expect(body.openConfirmations[0].referenceNumber).toBe("PS-BBBB2");
  });

  it("suspends an order and rejects unknown actions and malformed references", async () => {
    const calls: string[] = [];
    const fetcher = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push(`${init.method || "GET"} ${String(input)}`);
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const ok = await handleTrustAdmin(new Request("https://x.test/api/admin/trust-interac", { method: "POST", body: JSON.stringify({ action: "suspend", referenceNumber: "PS-BBBB2", reason: "review" }) }), env, adminVerify, fetcher);
    expect(ok.status).toBe(200);
    expect(calls.some((c) => c.startsWith("PATCH") && c.includes("trust_suspended_at"))).toBe(false); // suspend patches payments by reference
    expect(calls.some((c) => c.includes("/rest/v1/payments?reference_number=eq.PS-BBBB2"))).toBe(true);
    const bad = await handleTrustAdmin(new Request("https://x.test/api/admin/trust-interac", { method: "POST", body: JSON.stringify({ action: "approve", referenceNumber: "PS-BBBB2" }) }), env, adminVerify, fetcher);
    expect(bad.status).toBe(400);
    const badRef = await handleTrustAdmin(new Request("https://x.test/api/admin/trust-interac", { method: "POST", body: JSON.stringify({ action: "suspend", referenceNumber: "x or 1=1" }) }), env, adminVerify, fetcher);
    expect(badRef.status).toBe(400);
  });
});

describe("per-confirmation admin alert", () => {
  it("sends nothing when no admin address is configured", async () => {
    const fetcher = vi.fn();
    const sent = await alertAdminOfConfirmation({ TRUST_INTERAC_ENABLED: "true" } as never, { reference: "PS-BBBB2", plan: "Pro", amount: 49.99, email: "parent@example.test", emailQueued: true }, fetcher as unknown as typeof fetch);
    expect(sent).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("masks the customer email and never includes a code", async () => {
    let body = "";
    const fetcher = (async (url: string, init: RequestInit = {}) => {
      if (String(url).includes("oauth2")) return json({ access_token: "at" });
      body = String(init.body);
      return json({ id: "m1" });
    }) as unknown as typeof fetch;
    const env = {
      ADMIN_ALERT_EMAIL: "admin@example.test", TRANSACTIONAL_EMAIL_ENABLED: "true", GMAIL_SENDER_ADDRESS: "sender@example.test",
      GMAIL_OAUTH_CLIENT_ID: "cid", GMAIL_OAUTH_CLIENT_SECRET: "sec", GMAIL_OAUTH_REFRESH_TOKEN: "rt",
    } as never;
    const sent = await alertAdminOfConfirmation(env, { reference: "PS-BBBB2", plan: "Pro", amount: 49.99, email: "parent@example.test", emailQueued: true }, fetcher);
    expect(sent).toBe(true);
    const raw = Buffer.from(JSON.parse(body).raw, "base64url").toString("utf8");
    const [head, ...rest] = raw.split("\r\n\r\n");
    const text = Buffer.from(rest.join("").replace(/\r\n/g, ""), "base64").toString("utf8");
    expect(head + text).not.toContain("parent@example.test");
    expect(text).toContain("p***@example.test");
  });

  it("the confirmation response reports whether the admin alert was sent (customer is never blocked by it)", async () => {
    const payment = { id: "p1", reference_number: "PS-BBBB2", plan: "Pro", amount: 49.99, status: "pending", notes: "email:parent@example.test;uid:u1", firebase_uid: "u1", customer_confirmed_at: null, trust_suspended_at: null };
    const fetcher = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      if (url.includes("customer_confirmed_at=not.is.null")) return json([]);
      if (url.includes("/rest/v1/payments?select=")) return json([payment]);
      if (url.includes("/rest/v1/payments?reference_number=") && init.method === "PATCH") return json([{ reference_number: "PS-BBBB2" }]);
      if (url.includes("/rest/v1/access_codes") || url.includes("transactional_email_outbox")) return new Response(null, { status: 201 });
      throw new Error(`unexpected ${init.method || "GET"} ${url}`);
    }) as unknown as typeof fetch;
    const r = await confirmTrustPayment({
      TRUST_INTERAC_ENABLED: "true", SESSION_SECRET: "s", STAGING_SUPABASE_URL: "https://db.example.test", STAGING_SUPABASE_SERVICE_ROLE_KEY: "svc",
    } as never, { uid: "u1", email: "parent@example.test", reference: "PS-BBBB2" }, fetcher);
    expect(r.status).toBe(200);
    expect(r.body).toHaveProperty("adminAlertSent", false);
  });
});
