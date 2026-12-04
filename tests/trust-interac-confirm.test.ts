// Tests for the flagged trust-based Interac confirmation (functions/api/_trust-interac.ts). Fake fetch only; no network.
import { describe, expect, it } from "vitest";
import { confirmTrustPayment, suspendTrustPayment, trustOrderCode, type TrustEnv } from "../functions/api/_trust-interac";

const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const SECRET = "session-secret-for-tests";
const REF = "PS-AB12C";

type Call = { method: string; url: string; body: string };

function world(opts: {
  payment?: Record<string, unknown> | null;
  openOther?: boolean;
  claimEmpty?: boolean;
  failCodeInsert?: boolean;
  failOutbox?: boolean;
} = {}) {
  const calls: Call[] = [];
  const payment = opts.payment === undefined
    ? { id: "p1", reference_number: REF, plan: "Basic", amount: 19.99, status: "pending", notes: "email:parent@example.test;uid:u1;trust-interac:v1", firebase_uid: "u1", customer_confirmed_at: null, trust_suspended_at: null }
    : opts.payment;
  const fetcher = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = (init.method || "GET").toUpperCase();
    const body = init.body ? String(init.body) : "";
    calls.push({ method, url, body });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
    if (url.includes("customer_confirmed_at=not.is.null")) return json(opts.openOther ? [{ reference_number: "PS-ZZ999" }] : []);
    if (url.includes("/rest/v1/payments?select=") && method === "GET") return json(payment ? [payment] : []);
    if (url.includes("/rest/v1/payments?reference_number=eq.") && method === "PATCH") {
      return json(opts.claimEmpty ? [] : [{ reference_number: REF }]);
    }
    if (url.includes("/rest/v1/access_codes") && method === "POST") {
      if (opts.failCodeInsert) return json({ message: "down" }, 503);
      return new Response(null, { status: 201 });
    }
    if (url.includes("/rest/v1/transactional_email_outbox")) {
      if (opts.failOutbox) return json({ message: "down" }, 503);
      return new Response(null, { status: 201 });
    }
    if (url.includes("/rest/v1/access_codes") && method === "PATCH") return json([{ id: "c1" }]);
    if (url.includes("/rest/v1/payments") && method === "PATCH") return new Response(null, { status: 204 });
    // audit storage and anything else is unavailable in tests
    throw new Error(`unexpected ${method} ${url}`);
  }) as typeof fetch;
  return { calls, fetcher };
}

const env = (over: Partial<TrustEnv> = {}): TrustEnv => ({
  TRUST_INTERAC_ENABLED: "true",
  SESSION_SECRET: SECRET,
  STAGING_SUPABASE_URL: "https://db.example.test",
  STAGING_SUPABASE_SERVICE_ROLE_KEY: "service",
  TRANSACTIONAL_EMAIL_ENABLED: "true",
  TRANSACTIONAL_EMAIL_PAYLOAD_KEY: KEY,
  GMAIL_SENDER_ADDRESS: "sender@example.test",
  ...over,
});

const input = { uid: "u1", email: "parent@example.test", reference: REF };

describe("trust-based Interac confirmation (flagged)", () => {
  it("is not found and makes no requests while the flag is off (default)", async () => {
    const w = world();
    const r = await confirmTrustPayment(env({ TRUST_INTERAC_ENABLED: undefined }), input, w.fetcher);
    expect(r.status).toBe(404);
    expect(w.calls).toHaveLength(0);
  });

  it("issues one code, queues one email, and leaves the payment pending", async () => {
    const w = world();
    const r = await confirmTrustPayment(env(), input, w.fetcher);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ success: true, status: "pending_verification", emailQueued: true });
    const claim = w.calls.find((c) => c.method === "PATCH" && c.url.includes("/rest/v1/payments?reference_number="));
    expect(JSON.parse(claim!.body)).toHaveProperty("customer_confirmed_at");
    // Payment status is never written by this path (no verified revenue here).
    for (const c of w.calls.filter((x) => x.method === "PATCH" && x.url.includes("/payments"))) expect(c.body).not.toContain('"status"');
    expect(w.calls.filter((c) => c.url.includes("/rest/v1/access_codes") && c.method === "POST")).toHaveLength(1);
    expect(w.calls.filter((c) => c.url.includes("transactional_email_outbox"))).toHaveLength(1);
  });

  it("never returns the code and stores only a sealed payload in the outbox", async () => {
    const w = world();
    const r = await confirmTrustPayment(env(), input, w.fetcher);
    const code = await trustOrderCode(REF, SECRET);
    expect(JSON.stringify(r.body)).not.toContain(code);
    const outbox = w.calls.find((c) => c.url.includes("transactional_email_outbox"))!;
    expect(outbox.body).not.toContain(code);
    expect(JSON.parse(outbox.body).secret_payload).toMatch(/^[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/);
  });

  it("a repeat confirmation sends nothing new (idempotent)", async () => {
    const w = world({ payment: { id: "p1", reference_number: REF, plan: "Basic", amount: 19.99, status: "pending", notes: "email:parent@example.test;uid:u1;trust-interac:v1", firebase_uid: "u1", customer_confirmed_at: "2026-12-04T10:00:00Z", trust_suspended_at: null } });
    const r = await confirmTrustPayment(env(), input, w.fetcher);
    expect(r.body).toMatchObject({ alreadyConfirmed: true, emailQueued: false });
    expect(w.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("a lost race (claim matched no row) sends nothing", async () => {
    const w = world({ claimEmpty: true });
    const r = await confirmTrustPayment(env(), input, w.fetcher);
    expect(r.code).toBe("ALREADY_CONFIRMED");
    expect(w.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("does not reveal another account's order (same answer as an unknown reference)", async () => {
    const w = world();
    const r = await confirmTrustPayment(env(), { ...input, uid: "someone-else" }, w.fetcher);
    expect(r.status).toBe(404);
    expect(r.code).toBe("ORDER_NOT_FOUND");
    expect(w.calls.some((c) => c.method !== "GET")).toBe(false);
  });

  it("refuses a closed order (approved, rejected) and a suspended one", async () => {
    const approved = await confirmTrustPayment(env(), input, world({ payment: { id: "p1", reference_number: REF, plan: "Basic", amount: 19.99, status: "approved", notes: "email:parent@example.test;uid:u1", firebase_uid: "u1", customer_confirmed_at: null, trust_suspended_at: null } }).fetcher);
    expect(approved.status).toBe(409);
    const suspended = await confirmTrustPayment(env(), input, world({ payment: { id: "p1", reference_number: REF, plan: "Basic", amount: 19.99, status: "pending", notes: "email:parent@example.test;uid:u1", firebase_uid: "u1", customer_confirmed_at: null, trust_suspended_at: "2026-12-04T10:00:00Z" } }).fetcher);
    expect(suspended.status).toBe(403);
  });

  it("allows only one open unverified confirmation per account", async () => {
    const w = world({ openOther: true });
    const r = await confirmTrustPayment(env(), input, w.fetcher);
    expect(r.status).toBe(429);
    expect(r.code).toBe("CONFIRMATION_PENDING");
    expect(w.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("rejects a malformed reference before any request", async () => {
    const w = world();
    const r = await confirmTrustPayment(env(), { ...input, reference: "DROP TABLE" }, w.fetcher);
    expect(r.status).toBe(400);
    expect(w.calls).toHaveLength(0);
  });

  it("if the code cannot be stored, the claim is undone so a retry can issue it, and nothing is sent", async () => {
    const w = world({ failCodeInsert: true });
    const r = await confirmTrustPayment(env(), input, w.fetcher);
    expect(r.status).toBe(503);
    const undo = w.calls.find((c) => c.method === "PATCH" && c.body.includes('"customer_confirmed_at":null'));
    expect(undo).toBeTruthy();
    expect(w.calls.some((c) => c.url.includes("transactional_email_outbox"))).toBe(false);
  });

  it("if the email cannot be queued, the code is stored and the response says so (no silent loss)", async () => {
    const w = world({ failOutbox: true });
    const r = await confirmTrustPayment(env(), input, w.fetcher);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ emailQueued: false });
    expect(String(r.body.message)).toContain("contact support");
  });
});

describe("owner suspension", () => {
  it("blocks further confirmation, expires unused codes, and leaves the payment status alone", async () => {
    const w = world();
    const out = await suspendTrustPayment(env(), REF, "chargeback risk", w.fetcher);
    expect(out.codesExpired).toBeDefined();
    const paymentPatch = w.calls.find((c) => c.method === "PATCH" && c.url.includes("/payments?reference_number="));
    expect(paymentPatch!.body).toContain("trust_suspended_at");
    expect(paymentPatch!.body).not.toContain('"status"');
    expect(w.calls.some((c) => c.method === "PATCH" && c.url.includes("/access_codes"))).toBe(true);
  });
});
