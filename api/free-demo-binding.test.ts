// The free demonstration document is chosen only by a run that passes every check (CAPTCHA, spend caps).
import { describe, expect, it } from "vitest";
import { canonicalDocumentId, freeDemoKey, reserveFreeTrial, type FreeTrialEnv } from "../functions/api/_free-trial";
import type { CreditRpc } from "../functions/api/_paid-credit-reservation";

const OFF = {
  FREE_TRIAL_IP_DAILY_LIMIT: "off", FREE_TRIAL_IP_MONTHLY_LIMIT: "off", FREE_QUICK_PLATFORM_DAILY_LIMIT: "off",
  FREE_FORENSIC_PLATFORM_DAILY_LIMIT: "off", FREE_OCR_PLATFORM_DAILY_LIMIT: "off", PAID_PLATFORM_DAILY_LIMIT: "off", FREE_TRIAL_PAUSE_AT_PAID_DAILY: "off",
};
const env = (extra: Record<string, string> = {}): FreeTrialEnv =>
  ({ STAGING_SUPABASE_URL: "https://synthetic.supabase.test", STAGING_SUPABASE_SERVICE_ROLE_KEY: "sb_secret_synthetic", ...OFF, ...extra }) as FreeTrialEnv;
const fetcher = (async () => Response.json([])) as unknown as typeof fetch;

function ledger() {
  const books = new Map<string, Map<string, { status: "reserved" | "consumed"; id: string }>>();
  const book = (key: string) => { if (!books.has(key)) books.set(key, new Map()); return books.get(key)!; };
  const rpc = (async (name: string, a: Record<string, any>) => {
    const b = book(a.p_uid);
    const entry = b.get(a.p_request);
    if (name === "free_reserve_scan") {
      if (entry) return { status: entry.status === "consumed" ? "consumed" : "joined", reservation_id: null };
      if (b.size >= a.p_limit) return { status: "limit", reservation_id: null };
      const id = `free_res_${a.p_uid}_${crypto.randomUUID().replace(/-/g, "")}`;
      b.set(a.p_request, { status: "reserved", id });
      return { status: "reserved", reservation_id: id, used: b.size };
    }
    if (name === "free_finalize_scan") { if (!entry) return { status: "missing" }; entry.status = "consumed"; return { status: "consumed" }; }
    if (entry?.status === "reserved" && entry.id === a.p_reservation_id) { b.delete(a.p_request); return { status: "released" }; }
    return { status: "noop" };
  }) as unknown as CreditRpc;
  return { rpc, book };
}

describe("free demonstration document binding", () => {
  let seq = 0;
  const run = async (rpc: CreditRpc, doc: string, e: FreeTrialEnv = env()) => reserveFreeTrial({
    kind: "forensic", uid: "uid-demo", email: "demo@example.test", emailVerified: true, ip: null, captchaToken: null,
    requestId: `req_demo_${++seq}_padding`, documentId: await canonicalDocumentId(doc), rpc, env: e, fetcher,
  });

  it("a run refused by the CAPTCHA does not choose the demonstration document", async () => {
    const l = ledger();
    expect((await run(l.rpc, "A first synthetic document.", env({ TURNSTILE_SECRET_KEY: "synthetic-turnstile-secret" }))).status).toBe("captcha_failed");
    expect([...l.book(await freeDemoKey("demo@example.test")).values()]).toEqual([]);
    expect((await run(l.rpc, "A second synthetic document.")).status).toBe("reserved");
    expect([...l.book(await freeDemoKey("demo@example.test")).keys()]).toEqual([`doc_${await canonicalDocumentId("A second synthetic document.")}`]);
  });

  it("a run that only joins another request's temporary reservation is not treated as bound", async () => {
    const l = ledger();
    let calls = 0;
    const racing = (async (name: string, a: Record<string, any>) => {
      if (name === "free_reserve_scan" && String(a.p_uid).startsWith("fdd:") && ++calls === 2) return { status: "joined", reservation_id: null };
      return (l.rpc as any)(name, a);
    }) as unknown as CreditRpc;
    expect((await run(racing, "A first synthetic document.")).status).toBe("unavailable");
  });

  it("once a run passes, another document is refused", async () => {
    const l = ledger();
    expect((await run(l.rpc, "A first synthetic document.")).status).toBe("reserved");
    const other = await reserveFreeTrial({
      kind: "quick", uid: "uid-demo", email: "demo@example.test", emailVerified: true, ip: null, captchaToken: null,
      requestId: "req_demo_other_padding", documentId: await canonicalDocumentId("A different synthetic document."), rpc: l.rpc, env: env(), fetcher,
    });
    expect(other.status).toBe("other_document");
  });
});
