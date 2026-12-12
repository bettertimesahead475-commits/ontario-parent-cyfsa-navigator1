// Migration E: supabase/migrations_pending_approval/paid_sessions_early_renewal_keeps_credits.sql, its rollback and
// read-only preflight, on a disposable PostgreSQL. Runs only where CREDIT_PG_URL is set. Creates its own throwaway
// database (dropped afterwards) with the captured payment schema, a minimal free_usage fixture, the paid
// reservation functions and A/B, then P (20261110004740) and D. No other database is touched; synthetic accounts only.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleAdminRequest } from "../../functions/api/admin/[[path]]";

const url = process.env.CREDIT_PG_URL;
const isLocal = url && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
const here = path.dirname(fileURLToPath(import.meta.url));
const sql = (p: string) => readFileSync(path.resolve(here, "../../supabase", p), "utf8");
const P = sql("migrations/20261110004740_preserve_monthly_renewal.sql");
const D = sql("migrations_pending_approval/access_codes_one_redemption_per_reference.sql");
const CREDITS = sql("migrations_pending_approval/paid_credit_reservation_functions.sql");
const JOBS = sql("migrations/20261104230000_durable_analyzer_queue.sql");
const A = sql("migrations_pending_approval/free_scan_reservation_functions.sql");
const B = sql("migrations_pending_approval/reconcile_skip_live_analyzer_jobs.sql");
const UP = sql("migrations_pending_approval/paid_sessions_early_renewal_keeps_credits.sql");
const DOWN = sql("migrations_pending_approval/paid_sessions_early_renewal_keeps_credits.rollback.sql");
const PREFLIGHT = sql("migrations_pending_approval/paid_sessions_early_renewal_keeps_credits.preflight.sql");
const SCHEMA = readFileSync(path.resolve(here, "fixtures/live-nxfh-payment-schema.sql"), "utf8") + `
create schema auth;
create function auth.uid() returns uuid language sql stable
  as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create table public.free_usage (uid text primary key, email text, analyses_used integer not null default 0,
  first_analysis_at timestamptz, last_analysis_at timestamptz);
alter table public.free_usage enable row level security;
grant select, insert, update on public.free_usage to service_role;`;
const DAY = 86400000;
const PACK: Record<string, number> = { Basic: 3, AnalyzerBasic: 3, Premium: 5, AnalyzerPremium: 5, Pro: 5 };
const hash = (code: string) => createHash("sha256").update(code.trim().toUpperCase()).digest("hex");
type Rpc = { status: string; code?: string; session_id?: string; expires_at?: string; granted_credits?: number };

describe.skipIf(!isLocal)("Migration E: an early one-off re-purchase keeps unused analyses", () => {
  const dbName = `mig_e_${process.pid}_${Date.now()}`;
  let admin: pg.Client; let db: pg.Client; let dbUrl: string;
  const clients: pg.Client[] = [];
  const connect = async () => { const c = new pg.Client({ connectionString: dbUrl, statement_timeout: 5000 }); await c.connect(); clients.push(c); return c; };
  let n = 0;
  const ref = () => `PS-E${String(++n).padStart(7, "0")}`;
  const issue = async (reference: string | null, email: string, tier = "Premium") => {
    const code = `MIGE-${String(++n).padStart(4, "0")}-${randomUUID().slice(0, 4).toUpperCase()}`;
    await db.query("insert into public.access_codes (tier, code_hash, email, reference_number, expires_at, amount) values ($1,$2,$3,$4,now() + interval '14 days',49.99)",
      [tier, hash(code), email, reference]);
    return code;
  };
  const redeem = async (c: pg.Client, uid: string, code: string, email: string): Promise<Rpc> =>
    (await c.query("select public.redeem_access_code_atomic($1,$2,$3) as r", [uid, code, email])).rows[0].r;
  // What /api/analyze does for a one-off pack: reserve against the tier default (LIMITS), then finalize.
  const analyse = async (session: string, tier: string) => {
    const req = `req-${randomUUID()}`;
    const r = (await db.query("select public.paid_reserve_credit($1,$2,'total',$3,now(),'15 minutes','60 seconds') as r", [session, req, PACK[tier]])).rows[0].r;
    if (r.status === "reserved") await db.query("select public.paid_finalize_credit($1,$2,now())", [session, req]);
    return r.status as string;
  };
  const analyseUntilLimit = async (session: string, tier: string) => {
    let ok = 0;
    while ((await analyse(session, tier)) === "reserved") if (++ok > 50) throw new Error("no limit");
    return ok;
  };
  const one = async (q: string, p: unknown[] = []) => (await db.query(q, p)).rows[0];
  const count = async (q: string, p: unknown[] = []) => Number((await one(q, p)).n);
  const fp = async (name: string) => (await one("select md5(prosrc) as m from pg_proc where proname = $1", [name]))?.m as string | undefined;
  const preflight = async () => {
    const res = (await db.query(PREFLIGHT)) as unknown as pg.QueryResult[];
    return res.find((r) => r.command === "SELECT")!.rows as Array<{ check_name: string; detail: string; ok: boolean; blocking: boolean }>;
  };
  let dFingerprint: string; let reserveFingerprint: string;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: url }); await admin.connect();
    await admin.query(`create database ${dbName}`);
    const u = new URL(url!); u.pathname = `/${dbName}`; dbUrl = u.toString();
    db = new pg.Client({ connectionString: dbUrl }); await db.connect();
    await db.query(SCHEMA);
    await db.query(JOBS); await db.query(CREDITS); await db.query(A);
    await db.query("create index concurrently analyzer_jobs_live_reservation_idx on public.analyzer_jobs (reservation_id) where status in ('queued', 'running')");
    await db.query(B); await db.query(P); await db.query(D);
    dFingerprint = (await fp("redeem_access_code_atomic"))!;
    reserveFingerprint = (await fp("paid_reserve_credit"))!;
  });
  afterAll(async () => {
    await Promise.all(clients.map((c) => c.end().catch(() => undefined)));
    await db?.end();
    await admin.query(`drop database if exists ${dbName} with (force)`);
    await admin.end();
  });

  it("baseline (P + D, before E): an early Premium re-purchase mints a second session and strands the first one's unused analyses", async () => {
    const email = "base@example.test";
    const first = await redeem(db, "uid-base", await issue(ref(), email), email);
    expect(await analyse(first.session_id!, "Premium")).toBe("reserved");
    expect(await analyse(first.session_id!, "Premium")).toBe("reserved");
    const second = await redeem(db, "uid-base", await issue(ref(), email), email);
    expect(second.status).toBe("activated");
    expect(second.session_id).not.toBe(first.session_id);
    expect(await count("select count(*) as n from public.navigator_paid_sessions where firebase_uid = 'uid-base'")).toBe(2);
  });

  it("preflight is read-only and its blocking checks pass on P + D + paid credit functions", async () => {
    expect(PREFLIGHT).toMatch(/begin transaction read only;/);
    expect(PREFLIGHT).toMatch(/\brollback;\s*$/);
    const rows = await preflight();
    expect(rows.filter((r) => r.blocking).every((r) => r.ok)).toBe(true);
    expect(rows.find((r) => r.check_name.startsWith("live redeem_access_code_atomic"))!.detail).toBe(dFingerprint);
    expect(rows.find((r) => r.check_name.startsWith("paid_reserve_credit equals"))!.detail).toBe(reserveFingerprint);
    expect(rows.find((r) => r.check_name.startsWith("accounts with two active sessions"))!.detail).toBe("1");
  });

  it("E refuses to apply without D, and changes nothing", async () => {
    await db.query("alter index public.access_codes_one_redemption_per_reference rename to e_test_hidden");
    await expect(db.query(UP)).rejects.toThrow(/Migration D .* must be applied first/);
    await db.query("rollback").catch(() => undefined);
    await db.query("alter index public.e_test_hidden rename to access_codes_one_redemption_per_reference");
    expect(await fp("redeem_access_code_atomic")).toBe(dFingerprint);
    expect(await count("select count(*) as n from information_schema.columns where table_name = 'navigator_paid_sessions' and column_name = 'granted_credits'")).toBe(0);
  });

  it("applies cleanly: existing sessions are untouched, the original reserve body is kept, only service_role can call", async () => {
    const before = (await db.query("select id, tier, expires_at, revoked_at from public.navigator_paid_sessions order by id")).rows;
    const usage = (await db.query("select * from public.free_usage order by uid")).rows;
    await db.query(UP);
    expect((await db.query("select id, tier, expires_at, revoked_at from public.navigator_paid_sessions order by id")).rows).toEqual(before);
    expect((await db.query("select * from public.free_usage order by uid")).rows).toEqual(usage);
    expect(await count("select count(*) as n from public.navigator_paid_sessions where granted_credits is not null")).toBe(0);
    expect(await fp("paid_reserve_credit_tier_default")).toBe(reserveFingerprint);
    for (const fn of ["redeem_access_code_atomic(text,text,text)", "paid_reserve_credit(text,text,text,integer,timestamptz,interval,interval)"]) {
      for (const role of ["anon", "authenticated"]) {
        expect((await one(`select has_function_privilege('${role}', 'public.${fn}', 'execute') as ok`)).ok).toBe(false);
      }
      expect((await one(`select has_function_privilege('service_role', 'public.${fn}', 'execute') as ok`)).ok).toBe(true);
    }
    await expect(db.query("update public.navigator_paid_sessions set granted_credits = 0")).rejects.toThrow(/granted_credits_positive/);
    await db.query(UP); // re-runnable
    expect(await fp("paid_reserve_credit_tier_default")).toBe(reserveFingerprint);
  });

  it("Premium: 2 of 5 used, a new verified payment extends the same session by 30 days and adds 5 (8 left, not 5)", async () => {
    const email = "prem@example.test";
    const first = await redeem(db, "uid-prem", await issue(ref(), email), email);
    expect(await analyse(first.session_id!, "Premium")).toBe("reserved");
    expect(await analyse(first.session_id!, "Premium")).toBe("reserved");
    const again = await redeem(db, "uid-prem", await issue(ref(), email), email);
    expect(again).toMatchObject({ status: "activated", session_id: first.session_id, granted_credits: 10 });
    expect(Date.parse(again.expires_at!) - Date.parse(first.expires_at!)).toBe(30 * DAY);
    expect(await analyseUntilLimit(first.session_id!, "Premium")).toBe(8);
    expect(await count("select count(*) as n from public.navigator_paid_sessions where firebase_uid = 'uid-prem'")).toBe(1);
  });

  it("Basic: a pack used up, then re-purchased, gives exactly 3 more; quick and forensic share one counter", async () => {
    const email = "basic@example.test";
    const first = await redeem(db, "uid-basic", await issue(ref(), email, "Basic"), email);
    expect(await analyseUntilLimit(first.session_id!, "Basic")).toBe(3);
    const again = await redeem(db, "uid-basic", await issue(ref(), email, "Basic"), email);
    expect(again).toMatchObject({ status: "activated", session_id: first.session_id, granted_credits: 6 });
    expect(await analyseUntilLimit(first.session_id!, "Basic")).toBe(3);
  });

  it("two new payments redeemed concurrently stack exactly once each (15 analyses, +60 days, one session)", async () => {
    const email = "conc@example.test";
    const first = await redeem(db, "uid-conc", await issue(ref(), email), email);
    const [c1, c2] = [await issue(ref(), email), await issue(ref(), email)];
    const holder = await connect(); const other = await connect();
    await holder.query("begin");
    const r1 = await redeem(holder, "uid-conc", c1, email);
    const pending = redeem(other, "uid-conc", c2, email);
    await new Promise((r) => setTimeout(r, 300));
    const waiting = await count("select count(*) as n from pg_locks where not granted");
    await holder.query("commit");
    const r2 = await pending;
    expect(waiting).toBeGreaterThan(0);
    expect([r1.session_id, r2.session_id]).toEqual([first.session_id, first.session_id]);
    const s = await one("select granted_credits, expires_at from public.navigator_paid_sessions where id = $1", [first.session_id]);
    expect(s.granted_credits).toBe(15);
    expect(new Date(s.expires_at).getTime() - Date.parse(first.expires_at!)).toBe(60 * DAY);
  });

  it("D still holds: a second code of the same payment adds nothing; a repeated code adds nothing", async () => {
    const email = "dup@example.test";
    const reference = ref();
    const first = await redeem(db, "uid-dup", await issue(reference, email), email);
    const code = await issue(ref(), email);
    expect((await redeem(db, "uid-dup", code, email)).granted_credits).toBe(10);
    expect(await redeem(db, "uid-dup", code, email)).toMatchObject({ status: "reused", session_id: first.session_id });
    expect(await redeem(db, "uid-dup", await issue(reference, email), email)).toMatchObject({ status: "reused", session_id: first.session_id });
    expect((await one("select granted_credits from public.navigator_paid_sessions where id = $1", [first.session_id])).granted_credits).toBe(10);
  });

  it("an expired or revoked pack, or a different tier, gets a new session with the tier default (no top-up)", async () => {
    const email = "edge@example.test";
    const old = await redeem(db, "uid-edge", await issue(ref(), email), email);
    await db.query("update public.navigator_paid_sessions set expires_at = now() - interval '1 second' where id = $1", [old.session_id]);
    const fresh = await redeem(db, "uid-edge", await issue(ref(), email), email);
    expect(fresh.session_id).not.toBe(old.session_id);
    await db.query("update public.navigator_paid_sessions set revoked_at = now() where id = $1", [fresh.session_id]);
    const third = await redeem(db, "uid-edge", await issue(ref(), email), email);
    expect(third.session_id).not.toBe(fresh.session_id);
    const basic = await redeem(db, "uid-edge", await issue(ref(), email, "Basic"), email);
    expect(basic.session_id).not.toBe(third.session_id);
    expect(await count("select count(*) as n from public.navigator_paid_sessions where firebase_uid = 'uid-edge' and granted_credits is not null")).toBe(0);
    expect(await analyseUntilLimit(third.session_id!, "Premium")).toBe(5);
  });

  it("monthly renewals are unchanged: same session, +30 days, no granted_credits", async () => {
    const email = "pro@example.test";
    const first = await redeem(db, "uid-pro", await issue(ref(), email, "Pro"), email);
    const renewal = await redeem(db, "uid-pro", await issue(ref(), email, "Pro"), email);
    expect(renewal).toMatchObject({ status: "activated", session_id: first.session_id });
    expect(renewal.granted_credits).toBeUndefined();
    expect(Date.parse(renewal.expires_at!) - Date.parse(first.expires_at!)).toBe(30 * DAY);
    expect((await one("select granted_credits from public.navigator_paid_sessions where id = $1", [first.session_id])).granted_credits).toBeNull();
  });

  it("the reserve wrapper never lowers an allowance and leaves non-total scopes alone", async () => {
    await db.query("begin");
    try {
      const email = "wrap@example.test";
      const s = await redeem(db, "uid-wrap", await issue(ref(), email), email);
      await db.query("update public.navigator_paid_sessions set granted_credits = 2 where id = $1", [s.session_id]);
      expect(await analyseUntilLimit(s.session_id!, "Premium")).toBe(5);
      await db.query("update public.navigator_paid_sessions set granted_credits = 50 where id = $1", [s.session_id]);
      const period = (await one("select public.paid_reserve_credit($1,'p-1','period:2026-11-01',1,now(),'15 minutes','60 seconds') as r", [s.session_id])).r;
      const period2 = (await one("select public.paid_reserve_credit($1,'p-2','period:2026-11-01',1,now(),'15 minutes','60 seconds') as r", [s.session_id])).r;
      expect([period.status, period2.status]).toEqual(["reserved", "limit"]);
    } finally {
      await db.query("rollback");
    }
  });

  it("rollback counts suspended top-ups and waits for an in-flight top-up before checking", async () => {
    const email = "rb@example.test";
    const first = await redeem(db, "uid-rb-susp", await issue(ref(), email), email);
    await redeem(db, "uid-rb-susp", await issue(ref(), email), email);
    await db.query("update public.navigator_paid_sessions set revoked_at = now() where id = $1", [first.session_id]);
    const refused = (c: pg.Client) => c.query(DOWN).then(() => -1, async (e: Error) => {
      await c.query("rollback").catch(() => undefined);
      return Number(/rollback: (\d+) unexpired session/.exec(e.message)?.[1] ?? -2);
    });
    const unexpired = () => count("select count(*) as n from public.navigator_paid_sessions where granted_credits is not null and expires_at > now()");
    const before = await unexpired();
    expect(before).toBeGreaterThan(await count("select count(*) as n from public.navigator_paid_sessions where granted_credits is not null and revoked_at is null and expires_at > now()"));
    expect(await refused(db)).toBe(before);

    const second = await redeem(db, "uid-rb-race", await issue(ref(), email), email);
    const holder = await connect(); const roller = await connect();
    await holder.query("begin");
    expect((await redeem(holder, "uid-rb-race", await issue(ref(), email), email)).session_id).toBe(second.session_id);
    const pending = refused(roller);
    await new Promise((r) => setTimeout(r, 300));
    const waiting = await count("select count(*) as n from pg_locks where not granted");
    await holder.query("commit");
    expect(waiting).toBeGreaterThan(0);
    expect(await pending).toBe(before + 1);
    expect(await count("select count(*) as n from information_schema.columns where table_name = 'navigator_paid_sessions' and column_name = 'granted_credits'")).toBe(1);
  });

  it("rollback refuses while a customer holds added analyses; with the owner's override it restores D and the original reserve exactly", async () => {
    await expect(db.query(DOWN)).rejects.toThrow(/unexpired session\(s\) \(active or suspended\) hold credits from an early re-purchase/);
    await db.query("rollback").catch(() => undefined);
    expect(await fp("paid_reserve_credit_tier_default")).toBe(reserveFingerprint);
    expect(await count("select count(*) as n from public.navigator_paid_sessions where granted_credits is not null")).toBeGreaterThan(0);
    await db.query("set navigator.allow_credit_reduction = 'on'");
    await db.query(DOWN);
    await db.query("reset navigator.allow_credit_reduction");
    expect(await fp("redeem_access_code_atomic")).toBe(dFingerprint);
    expect(await fp("paid_reserve_credit")).toBe(reserveFingerprint);
    expect(await fp("paid_reserve_credit_tier_default")).toBeUndefined();
    expect(await count("select count(*) as n from information_schema.columns where table_name = 'navigator_paid_sessions' and column_name = 'granted_credits'")).toBe(0);
    expect((await one("select has_function_privilege('service_role', 'public.paid_reserve_credit(text,text,text,integer,timestamptz,interval,interval)', 'execute') as ok")).ok).toBe(true);
    await db.query(UP);
    expect(await fp("paid_reserve_credit_tier_default")).toBe(reserveFingerprint);
  });
  it("rollback waits for a redemption that holds a session row lock instead of deadlocking with it", async () => {
    const email = "rbdl@example.test";
    const s = await redeem(db, "uid-rb-dl", await issue(ref(), email), email);
    const holder = await connect(); const roller = await connect();
    await holder.query("begin");
    await holder.query("select id from public.navigator_paid_sessions where id = $1 for update", [s.session_id]);
    await roller.query("set navigator.allow_credit_reduction = 'on'");
    const pending = roller.query(DOWN);
    await new Promise((r) => setTimeout(r, 300));
    expect(await count("select count(*) as n from pg_locks where not granted")).toBeGreaterThan(0);
    await holder.query("update public.navigator_paid_sessions set expires_at = expires_at + interval '30 days' where id = $1", [s.session_id]);
    await holder.query("commit");
    await pending;
    expect(await count("select count(*) as n from information_schema.columns where table_name = 'navigator_paid_sessions' and column_name = 'granted_credits'")).toBe(0);
    expect(await fp("redeem_access_code_atomic")).toBe(dFingerprint);
    await db.query(UP);
  });
  // The admin refund (functions/api/admin/[[path]].ts) against this database through a minimal PostgREST
  // (select / eq / is.null / not.is.null / or=(a.eq.x,...) / limit, PATCH returning rows); payments and storage in memory.
  // holdSessionPatches = n: the first n session PATCHes wait until all n have been sent, so n refunds race on one row.
  const adminHarness = (payments: Record<string, { plan: string; email: string; uid: string }>, holdSessionPatches = 0, restoreClient = db) => {
    const storage = new Map<string, string>();
    let held: Array<() => void> = [];
    const where = (u: URL) => {
      const w: string[] = []; const params: unknown[] = [];
      const cond = (col: string, expr: string) => {
        if (!/^[a-z_]+$/.test(col)) throw new Error(`bad column ${col}`);
        if (expr === "is.null") return `${col} is null`;
        if (expr === "not.is.null") return `${col} is not null`;
        if (expr.startsWith("like.")) {
          params.push(expr.slice(5).replaceAll("*", "%")); return `${col} like $${params.length}`;
        }
        if (!expr.startsWith("eq.")) throw new Error(`bad filter ${expr}`);
        params.push(expr.slice(3)); return `${col} = $${params.length}`;
      };
      for (const [k, v] of u.searchParams) {
        if (["select", "order", "limit", "offset"].includes(k)) continue;
        if (k === "or") w.push("(" + v.slice(1, -1).split(",").map((part) => { const [c, ...r] = part.split("."); return cond(c, r.join(".")); }).join(" or ") + ")");
        else w.push(cond(k, v));
      }
      return { sql: w.length ? ` where ${w.join(" and ")}` : "", params, limit: u.searchParams.get("limit") };
    };
    const fetcher = async (input: string | URL | Request, init: RequestInit = {}) => {
      const u = new URL(String(input)); const method = (init.method ?? "GET").toUpperCase();
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      if (u.pathname.startsWith("/storage/v1/object/list/")) {
        const prefix = `${body.prefix}/`;
        return Response.json([...storage.keys()].filter((k) => k.startsWith(prefix)).map((k) => ({ name: k.slice(prefix.length) })).slice(Number(body.offset || 0), Number(body.offset || 0) + Number(body.limit || 100)));
      }
      if (u.pathname.startsWith("/storage/v1/object/")) {
        const key = decodeURIComponent(u.pathname.split("/analysis_jobs/")[1]);
        if (storage.has(key)) return Response.json({ statusCode: "409" }, { status: 400 });
        storage.set(key, String(init.body)); return Response.json({ Key: key });
      }
      const table = u.pathname.replace("/rest/v1/", "");
      if (table === "rpc/paid_refund_one_off_pack" && method === "POST") {
        return Response.json((await db.query("select public.paid_refund_one_off_pack(p_session => $1, p_refund_key => $2, p_days => $3) as r", [body.p_session, body.p_refund_key, body.p_days])).rows[0].r);
      }
      if (table === "rpc/paid_restore_credits" && method === "POST") {
        return Response.json((await restoreClient.query("select public.paid_restore_credits(p_session => $1, p_scope => $2, p_credits => $3, p_expected_used => $4) as r", [body.p_session, body.p_scope, body.p_credits, body.p_expected_used])).rows[0].r);
      }
      // Like PostgREST before Migration H: its function paid_record_refund does not exist.
      if (table === "rpc/paid_record_refund") return Response.json({ code: "PGRST202" }, { status: 404 });
      if (table === "payments") {
        const r = u.searchParams.get("reference_number")?.slice(3) ?? ""; const p = payments[r];
        return Response.json(p ? [{ id: randomUUID(), reference_number: r, plan: p.plan, amount: 49.99, status: "approved", notes: `email:${p.email};uid:${p.uid}` }] : []);
      }
      if (table !== "access_codes" && table !== "navigator_paid_sessions" && table !== "free_usage") return new Response("unexpected", { status: 500 });
      const w = where(u);
      // row_to_json: timestamps come back as PostgREST sends them (ISO 8601, microseconds), so eq filters on them round-trip.
      if (method === "GET") return Response.json((await db.query(`select row_to_json(t) as r from (select * from public.${table}${w.sql}${w.limit ? ` limit ${Number(w.limit)}` : ""}) t`, w.params)).rows.map((x) => x.r));
      if (method === "PATCH") {
        if (table === "navigator_paid_sessions" && holdSessionPatches > 0) {
          holdSessionPatches--;
          await new Promise<void>((release) => { held.push(release); if (holdSessionPatches === 0) { held.forEach((h) => h()); held = []; } });
        }
        const sets = Object.keys(body).map((k, i) => `${k} = $${w.params.length + i + 1}`);
        return Response.json((await db.query(`with t as (update public.${table} set ${sets.join(", ")}${w.sql} returning *) select row_to_json(t) as r from t`, [...w.params, ...Object.values(body)])).rows.map((x) => x.r));
      }
      return new Response("unexpected", { status: 500 });
    };
    const env = { FIREBASE_PROJECT_ID: "p", STAGING_SUPABASE_URL: "https://db.test", STAGING_SUPABASE_SERVICE_ROLE_KEY: "k" };
    const request = async (route: string, body: Record<string, unknown>) => handleAdminRequest(new Request(`https://cyfsanavigator.com/api/admin/${route}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      env as never, { requireAdmin: (async () => ({ admin: { uid: "admin-uid", email: "ops@example.test" } })) as never, fetcher: fetcher as never });
    return Object.assign(async (referenceNumber: string) => (await request("payments/refund", { referenceNumber, reason: "Customer request" })).json() as Promise<Record<string, unknown>>, {
      storage,
      restore: (sessionId: string, credits: number, expectedUsed: number) => request("credits/restore", { sessionId, credits, expectedUsed, reason: "Restore an analysis" }),
    });
  };
  const refundPack = async (c: pg.Client, session: string, key: string) =>
    (await c.query("select public.paid_refund_one_off_pack($1, $2, 30) as r", [session, key])).rows[0].r as Record<string, unknown>;
  const reserveOnly = async (session: string) =>
    (await db.query("select public.paid_reserve_credit($1,$2,'total',5,now(),'15 minutes','60 seconds') as r", [session, `req-${randomUUID()}`])).rows[0].r.status as string;

  it("admin refund of the top-up takes back its 5 analyses and 30 days: 2 of 5 used + top-up = 8 left, refunded = 3 left", async () => {
    const email = "refund@example.test"; const uid = "uid-refund"; const topRef = ref();
    const refund = adminHarness({ [topRef]: { plan: "Premium", email, uid } });

    const first = await redeem(db, uid, await issue(ref(), email), email);
    expect(await analyse(first.session_id!, "Premium")).toBe("reserved");
    expect(await analyse(first.session_id!, "Premium")).toBe("reserved");
    const top = await redeem(db, uid, await issue(topRef, email), email);
    expect(top).toMatchObject({ session_id: first.session_id, granted_credits: 10 });

    expect(await refund(topRef)).toMatchObject({ success: true, sessionsShortened: 1, sessionsRevoked: 0 });
    const s = await one("select expires_at, granted_credits, revoked_at from public.navigator_paid_sessions where id = $1", [first.session_id]);
    expect(s).toMatchObject({ granted_credits: null, revoked_at: null });
    expect(new Date(s.expires_at).toISOString()).toBe(new Date(first.expires_at!).toISOString());
    expect(await analyseUntilLimit(first.session_id!, "Premium")).toBe(3);
  });

  it("two top-ups refunded at the same moment both take back their analyses and days (15 -> 5, -60 days)", async () => {
    const email = "race@example.test"; const uid = "uid-race"; const topA = ref(); const topB = ref();
    const refund = adminHarness({ [topA]: { plan: "Premium", email, uid }, [topB]: { plan: "Premium", email, uid } }, 2);
    const first = await redeem(db, uid, await issue(ref(), email), email);
    await redeem(db, uid, await issue(topA, email), email);
    const both = await redeem(db, uid, await issue(topB, email), email);
    expect(both).toMatchObject({ session_id: first.session_id, granted_credits: 15 });

    // Both refunds read the same row before either writes; the one whose write misses re-reads and applies its own.
    const results = await Promise.all([refund(topA), refund(topB)]);
    for (const r of results) expect(r).toMatchObject({ success: true, sessionsShortened: 1, shorteningsForReview: 0 });
    const s = await one("select expires_at, granted_credits from public.navigator_paid_sessions where id = $1", [first.session_id]);
    expect(s.granted_credits).toBeNull();
    expect(new Date(s.expires_at).toISOString()).toBe(new Date(Date.parse(String(both.expires_at)) - 60 * DAY).toISOString());
    expect(await analyseUntilLimit(first.session_id!, "Premium")).toBe(5);
  });

  it("analyses already used: 7 of 10 used, top-up refunded -> tier default, 0 left, 2 reported as used from the refunded pack", async () => {
    const email = "used@example.test"; const uid = "uid-used"; const topRef = ref();
    const refund = adminHarness({ [topRef]: { plan: "Premium", email, uid } });
    const first = await redeem(db, uid, await issue(ref(), email), email);
    await redeem(db, uid, await issue(topRef, email), email);
    for (let i = 0; i < 7; i++) expect(await analyse(first.session_id!, "Premium")).toBe("reserved");
    expect(await refund(topRef)).toMatchObject({ success: true, sessionsShortened: 1, shorteningsForReview: 0, packAnalysesAlreadyUsed: 2 });
    expect((await one("select granted_credits from public.navigator_paid_sessions where id = $1", [first.session_id])).granted_credits).toBeNull();
    expect(await analyseUntilLimit(first.session_id!, "Premium")).toBe(0);
    // Used analyses are history, not rewritten: the counter still says 7.
    expect(await count("select analyses_used as n from public.free_usage where uid = $1", [`paid_session_${first.session_id}_total`])).toBe(7);
  });

  it("analyses reserved but not finished count as used, and the record says so; finishing one later never goes past the new limit", async () => {
    const email = "reserved@example.test"; const uid = "uid-reserved"; const topRef = ref();
    const first = await redeem(db, uid, await issue(ref(), email), email);
    const top = await redeem(db, uid, await issue(topRef, email), email);
    for (let i = 0; i < 4; i++) expect(await analyse(first.session_id!, "Premium")).toBe("reserved");
    expect(await reserveOnly(first.session_id!)).toBe("reserved");
    expect(await reserveOnly(first.session_id!)).toBe("reserved");
    const r = await refundPack(db, first.session_id!, `${topRef}:k`);
    expect(r).toMatchObject({ status: "applied", granted_before: 10, granted_after: 5, used: 6, reserved: 2, used_beyond_remaining: 1 });
    expect(await reserveOnly(first.session_id!)).toBe("limit");
    expect(new Date((await one("select expires_at from public.navigator_paid_sessions where id = $1", [first.session_id])).expires_at).toISOString())
      .toBe(new Date(Date.parse(String(top.expires_at)) - 30 * DAY).toISOString());
  });

  it("retries are one deduction: the same refund key twice, and an admin refund resumed after its completion record was lost", async () => {
    const email = "retry@example.test"; const uid = "uid-retry"; const topA = ref(); const topB = ref();
    const refund = adminHarness({ [topA]: { plan: "Premium", email, uid } });
    const first = await redeem(db, uid, await issue(ref(), email), email);
    await redeem(db, uid, await issue(topA, email), email);
    await redeem(db, uid, await issue(topB, email), email);
    expect(await refund(topA)).toMatchObject({ success: true, sessionsShortened: 1 });
    const after = await one("select granted_credits, expires_at from public.navigator_paid_sessions where id = $1", [first.session_id]);
    expect(after.granted_credits).toBe(10);
    for (const key of [...refund.storage.keys()]) if (key.startsWith("admin-audit/")) refund.storage.delete(key);
    expect(await refund(topA)).toMatchObject({ success: true, sessionsShortened: 1, shorteningsForReview: 0 });
    const again = await one("select granted_credits, expires_at from public.navigator_paid_sessions where id = $1", [first.session_id]);
    expect(again).toEqual(after);
    expect(await refundPack(db, first.session_id!, "direct-key")).toMatchObject({ status: "applied", granted_after: 5 });
    expect(await refundPack(db, first.session_id!, "direct-key")).toMatchObject({ status: "already_applied", granted_after: 5 });
    expect((await one("select granted_credits from public.navigator_paid_sessions where id = $1", [first.session_id])).granted_credits).toBeNull();
  });

  it("other entitlements are untouched: never below the tier default, another session of the same customer unchanged, monthly refused", async () => {
    const email = "other@example.test"; const uid = "uid-other";
    const premium = await redeem(db, uid, await issue(ref(), email), email);
    const basic = await redeem(db, uid, await issue(ref(), email, "Basic"), email);
    await redeem(db, uid, await issue(ref(), email, "Basic"), email);
    const before = await one("select granted_credits, expires_at from public.navigator_paid_sessions where id = $1", [basic.session_id]);
    const base = await one("select granted_credits, expires_at from public.navigator_paid_sessions where id = $1", [premium.session_id]);
    expect(await refundPack(db, premium.session_id!, "no-top-up")).toMatchObject({ status: "no_top_up", granted: 5 });
    expect(await one("select granted_credits, expires_at from public.navigator_paid_sessions where id = $1", [premium.session_id])).toEqual(base);
    expect(await one("select granted_credits, expires_at from public.navigator_paid_sessions where id = $1", [basic.session_id])).toEqual(before);
    const monthly = await redeem(db, "uid-monthly", await issue(ref(), "m@example.test", "Pro"), "m@example.test");
    expect(await refundPack(db, monthly.session_id!, "monthly")).toMatchObject({ status: "not_one_off" });
    expect(await count("select count(*) as n from public.navigator_paid_session_refunds where refund_key in ('no-top-up','monthly')")).toBe(0);
  });

  it("concurrency on separate connections: two refunds give 15 -> 5; a reservation waits for the refund and sees the new limit", async () => {
    const email = "concrefund@example.test"; const uid = "uid-concrefund";
    const first = await redeem(db, uid, await issue(ref(), email), email);
    await redeem(db, uid, await issue(ref(), email), email);
    expect(await redeem(db, uid, await issue(ref(), email), email)).toMatchObject({ session_id: first.session_id, granted_credits: 15 });
    const [a, b] = [await connect(), await connect()];
    const rs = await Promise.all([refundPack(a, first.session_id!, "conc-a"), refundPack(b, first.session_id!, "conc-b")]);
    expect(rs.map((r) => r.status)).toEqual(["applied", "applied"]);
    expect((await one("select granted_credits from public.navigator_paid_sessions where id = $1", [first.session_id])).granted_credits).toBeNull();

    const second = await redeem(db, "uid-concrefund2", await issue(ref(), "cr2@example.test"), "cr2@example.test");
    await redeem(db, "uid-concrefund2", await issue(ref(), "cr2@example.test"), "cr2@example.test");
    for (let i = 0; i < 5; i++) expect(await analyse(second.session_id!, "Premium")).toBe("reserved");
    await a.query("begin");
    await refundPack(a, second.session_id!, "conc-hold");
    const pending = b.query("select public.paid_reserve_credit($1,'req-wait','total',5,now(),'15 minutes','60 seconds') as r", [second.session_id]);
    await new Promise((r) => setTimeout(r, 300));
    expect(await count("select count(*) as n from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()")).toBeGreaterThan(0);
    await a.query("commit");
    expect((await pending).rows[0].r.status).toBe("limit");
  });

  it("both packs of a two-pack session refunded at the same moment: both applied, -60 days, access ends", async () => {
    const email = "both@example.test"; const uid = "uid-bothpacks";
    const first = await redeem(db, uid, await issue(ref(), email), email);
    const top = await redeem(db, uid, await issue(ref(), email), email);
    expect(top.granted_credits).toBe(10);
    const [a, b] = [await connect(), await connect()];
    const rs = await Promise.all([refundPack(a, first.session_id!, "both-orig"), refundPack(b, first.session_id!, "both-top")]);
    expect(rs.map((r) => r.status)).toEqual(["applied", "applied"]);
    expect(rs.map((r) => r.granted_after).sort()).toEqual([0, 5]);
    const s = await one("select granted_credits, expires_at, expires_at <= now() as ended from public.navigator_paid_sessions where id = $1", [first.session_id]);
    expect(s.granted_credits).toBeNull();
    expect(new Date(s.expires_at).toISOString()).toBe(new Date(Date.parse(String(top.expires_at)) - 60 * DAY).toISOString());
    expect(s.ended).toBe(true);
  });

  it("analyses used beyond the remaining allowance are reported once per refund, at most one pack", async () => {
    const email = "overage@example.test"; const uid = "uid-overage";
    const first = await redeem(db, uid, await issue(ref(), email), email);
    await redeem(db, uid, await issue(ref(), email), email);
    await redeem(db, uid, await issue(ref(), email), email);
    for (let i = 0; i < 12; i++) expect(await analyse(first.session_id!, "Premium")).toBe("reserved");
    expect(await refundPack(db, first.session_id!, "over-1")).toMatchObject({ status: "applied", granted_after: 10, used_beyond_remaining: 2 });
    expect(await refundPack(db, first.session_id!, "over-2")).toMatchObject({ status: "applied", granted_after: 5, used_beyond_remaining: 5 });
    expect(await refundPack(db, first.session_id!, "over-2")).toMatchObject({ status: "already_applied", used_beyond_remaining: 5 });
    expect(await refundPack(db, first.session_id!, "over-3")).toMatchObject({ status: "applied", granted_after: 0, used_beyond_remaining: 5 });
  });

  it("a refunded pack replaced and the replacement refunded: earlier overage is not reported again; new usage is", async () => {
    const email = "replace@example.test"; const uid = "uid-replace";
    const first = await redeem(db, uid, await issue(ref(), email), email);
    await redeem(db, uid, await issue(ref(), email), email);
    for (let i = 0; i < 7; i++) expect(await analyse(first.session_id!, "Premium")).toBe("reserved");
    expect(await refundPack(db, first.session_id!, "rep-1")).toMatchObject({ status: "applied", granted_after: 5, used_beyond_remaining: 2 });
    await redeem(db, uid, await issue(ref(), email), email);
    expect(await refundPack(db, first.session_id!, "rep-2")).toMatchObject({ status: "applied", granted_after: 5, used_beyond_remaining: 0 });
    expect(await refundPack(db, first.session_id!, "rep-2")).toMatchObject({ status: "already_applied", used_beyond_remaining: 0 });
    await redeem(db, uid, await issue(ref(), email), email);
    for (let i = 0; i < 3; i++) expect(await analyse(first.session_id!, "Premium")).toBe("reserved");
    expect(await refundPack(db, first.session_id!, "rep-3")).toMatchObject({ status: "applied", granted_after: 5, used_beyond_remaining: 3 });
    expect(await refundPack(db, first.session_id!, "rep-4")).toMatchObject({ status: "applied", granted_after: 0, used_beyond_remaining: 5 });
  });

  it("handler: both packs refunded one after the other, 7 used: overage 2 then 5, access ends", async () => {
    const email = "seq@example.test"; const uid = "uid-seqpacks"; const origRef = ref(); const topRef = ref();
    const refund = adminHarness({ [origRef]: { plan: "Premium", email, uid }, [topRef]: { plan: "Premium", email, uid } });
    const first = await redeem(db, uid, await issue(origRef, email), email);
    await redeem(db, uid, await issue(topRef, email), email);
    for (let i = 0; i < 7; i++) expect(await analyse(first.session_id!, "Premium")).toBe("reserved");
    expect(await refund(topRef)).toMatchObject({ success: true, sessionsShortened: 1, shorteningsForReview: 0, packAnalysesAlreadyUsed: 2 });
    expect(await refund(origRef)).toMatchObject({ success: true, sessionsShortened: 1, shorteningsForReview: 0, packAnalysesAlreadyUsed: 5 });
    expect((await one("select expires_at <= now() as ended from public.navigator_paid_sessions where id = $1", [first.session_id])).ended).toBe(true);
  });

  const reserve = async (c: pg.Client, session: string, request: string) =>
    (await c.query("select public.paid_reserve_credit($1,$2,'total',5,now(),'15 minutes','60 seconds') as r", [session, request])).rows[0].r;
  const release = async (c: pg.Client, session: string, request: string, id: string) =>
    (await c.query("select public.paid_release_credit($1,$2,$3,now()) as r", [session, request, id])).rows[0].r.status;
  const used = (session: string) => one("select analyses_used from public.free_usage where uid = $1", [`paid_session_${session}_total`]);
  const pid = async (c: pg.Client) => (await c.query("select pg_backend_pid() as pid")).rows[0].pid;
  const blockedBy = async (waiter: number, blocker: number) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await one("select $2 = any(pg_blocking_pids($1)) as waiting", [waiter, blocker])).waiting) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`backend ${waiter} did not block behind ${blocker}`);
  };

  it("serializes the final paid slot, returns a reservation once, and cannot return a committed unit", async () => {
    const email = "credit-race@example.test";
    const { session_id: session } = await redeem(db, "uid-credit-race", await issue(ref(), email), email);
    for (let i = 0; i < 4; i++) expect(await analyse(session!, "Premium")).toBe("reserved");
    const [a, b] = await Promise.all([connect(), connect()]);
    const [aPid, bPid] = await Promise.all([pid(a), pid(b)]);
    await Promise.all([a.query("set role service_role"), b.query("set role service_role")]);
    await a.query("begin");
    const held = await reserve(a, session!, "final-slot");
    expect(held).toMatchObject({ status: "reserved", counter_used: 5 });
    const waiting = reserve(b, session!, "contender");
    try { await blockedBy(bPid, aPid); } finally { await a.query("commit"); }
    expect((await waiting).status).toBe("limit");
    expect(await used(session!)).toEqual({ analyses_used: 5 });

    await a.query("begin");
    expect(await release(a, session!, "final-slot", held.reservation_id)).toBe("released");
    const duplicate = release(b, session!, "final-slot", held.reservation_id);
    try { await blockedBy(bPid, aPid); } finally { await a.query("commit"); }
    expect(await duplicate).toBe("noop");
    expect(await used(session!)).toEqual({ analyses_used: 4 });
    const committed = await reserve(b, session!, "contender");
    expect(committed).toMatchObject({ status: "reserved", counter_used: 5 });
    const finalize = (c: pg.Client) => c.query("select public.paid_finalize_credit($1,'contender',now()) as r", [session]);
    await a.query("begin");
    expect((await finalize(a)).rows[0].r.status).toBe("consumed");
    const afterCommit = release(b, session!, "contender", committed.reservation_id);
    try { await blockedBy(bPid, aPid); } finally { await a.query("commit"); }
    expect(await afterCommit).toBe("noop");
    expect(await used(session!)).toEqual({ analyses_used: 5 });
  });

  it("keeps B's reservation protection for live analyzer jobs after E", async () => {
    const email = "aged-credit@example.test";
    const { session_id: session } = await redeem(db, "uid-aged-credit", await issue(ref(), email), email);
    const c = await connect();
    await c.query("set role service_role");
    const held = await reserve(c, session!, "aged-request");
    expect(held.status).toBe("reserved");
    await c.query("update public.free_usage set last_analysis_at = now() - interval '20 minutes' where uid = $1", [held.reservation_id]);
    await c.query("insert into public.analyzer_jobs (job_id, owner_uid, mode, status, input_key, session_id, reservation_id) values ('e-aged-job','uid-aged-credit','full','running','synthetic',$1,$2)", [session, held.reservation_id]);
    expect(await reserve(c, session!, "next-request")).toMatchObject({ status: "reserved", counter_used: 2 });
    await c.query("update public.analyzer_jobs set status = 'failed' where job_id = 'e-aged-job'");
    expect(await reserve(c, session!, "after-failure")).toMatchObject({ status: "reserved", counter_used: 2 });
    expect(await one("select email from public.free_usage where uid = $1", [held.reservation_id])).toEqual({ email: "reservation:released" });
  });

  it("blocks a real admin restore behind an in-flight reservation and leaves the finalized analysis charged", async () => {
    const email = "restore-race@example.test";
    const { session_id: session } = await redeem(db, "uid-restore-race", await issue(ref(), email), email);
    const [reserving, restoring] = await Promise.all([connect(), connect()]);
    const [reservingPid, restoringPid] = await Promise.all([pid(reserving), pid(restoring)]);
    await Promise.all([reserving.query("set role service_role"), restoring.query("set role service_role")]);
    const admin = adminHarness({}, 0, restoring);
    await reserving.query("begin");
    expect(await reserve(reserving, session!, "restore-race")).toMatchObject({ status: "reserved", counter_used: 1 });
    const pending = admin.restore(session!, 1, 0);
    try { await blockedBy(restoringPid, reservingPid); } finally { await reserving.query("commit"); }
    const response = await pending;
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "RESERVATION_PENDING" });
    expect((await reserving.query("select public.paid_finalize_credit($1,'restore-race',now()) as r", [session])).rows[0].r.status).toBe("consumed");
    expect(await used(session!)).toEqual({ analyses_used: 1 });
    const restored = await admin.restore(session!, 25, 1);
    expect(await restored.json()).toMatchObject({ success: true, creditsRestored: 1, creditsRemaining: 5 });
    expect(await used(session!)).toEqual({ analyses_used: 0 });
  });

  it("rolls back a killed reservation and an interrupted refund without orphan markers or receipts", async () => {
    const email = "interrupt-e@example.test";
    const { session_id: session } = await redeem(db, "uid-interrupt-e", await issue(ref(), email), email);
    await redeem(db, "uid-interrupt-e", await issue(ref(), email), email);
    const before = await one("select granted_credits, expires_at from public.navigator_paid_sessions where id = $1", [session]);
    const a = await connect();
    const backend = await pid(a);
    const disconnected = new Promise<void>((resolve) => { a.on("error", () => resolve()); });
    await a.query("begin");
    const held = await reserve(a, session!, "uncommitted");
    expect(held.status).toBe("reserved");
    expect((await one("select pg_terminate_backend($1, 5000) as killed", [backend])).killed).toBe(true);
    await disconnected;
    expect(await used(session!)).toBeUndefined();
    expect(await one("select uid from public.free_usage where uid = $1", [held.reservation_id])).toBeUndefined();
    const retried = await reserve(db, session!, "uncommitted");
    expect(retried).toMatchObject({ status: "reserved", counter_used: 1 });
    expect(await release(db, session!, "uncommitted", retried.reservation_id)).toBe("released");
    expect(await used(session!)).toEqual({ analyses_used: 0 });

    const b = await connect();
    await b.query("set role service_role; begin");
    expect(await refundPack(b, session!, "interrupt-refund")).toMatchObject({ status: "applied" });
    await b.query("rollback");
    expect(await one("select granted_credits, expires_at from public.navigator_paid_sessions where id = $1", [session])).toEqual(before);
    expect(await one("select 1 from public.navigator_paid_session_refunds where refund_key = 'interrupt-refund'")).toBeUndefined();
    expect(await refundPack(b, session!, "interrupt-refund")).toMatchObject({ status: "applied", granted_after: 5 });
  });

  it("enforces real role permissions, refund-key uniqueness, FK integrity, and the definer search path", async () => {
    for (const role of ["anon", "authenticated"]) {
      const c = await connect();
      await c.query(`set role ${role}`);
      for (const statement of [
        "select * from public.navigator_paid_session_refunds",
        "select * from public.free_usage",
        "select public.paid_refund_one_off_pack(null, 'permission-check', 30)",
        "select public.redeem_access_code_atomic('uid', 'fake-code', 'someone@example.test')",
        "select public.paid_reserve_credit('session','request','total',5,now(),'15 minutes','60 seconds')",
        "select public.paid_release_credit('session','request','marker',now())",
        "select public.paid_finalize_credit('session','request',now())",
        "select public.paid_restore_credits(null, 'total', 1, 1)",
      ]) await expect(c.query(statement)).rejects.toMatchObject({ code: "42501" });
      await c.query("set navigator.e_pack_refund = 'on'");
      await expect(c.query("update public.navigator_paid_sessions set expires_at = now()")).rejects.toMatchObject({ code: "42501" });
    }
    expect(await one("select relrowsecurity from pg_class where oid = 'public.navigator_paid_session_refunds'::regclass"))
      .toEqual({ relrowsecurity: true });
    expect(await one("select prosecdef, proconfig from pg_proc where oid = 'public.redeem_access_code_atomic(text,text,text)'::regprocedure"))
      .toEqual({ prosecdef: true, proconfig: ["search_path=public, pg_temp"] });
    const service = await connect();
    await service.query("set role service_role");
    await expect(service.query("update public.navigator_paid_session_refunds set granted_after = 0")).rejects.toMatchObject({ code: "42501" });
    await expect(service.query("insert into public.navigator_paid_session_refunds select * from public.navigator_paid_session_refunds where refund_key = 'interrupt-refund'"))
      .rejects.toMatchObject({ code: "23505" });
    await expect(service.query("insert into public.navigator_paid_session_refunds values ('unknown-session', gen_random_uuid(), now(), 10, 5, 0, 0)"))
      .rejects.toMatchObject({ code: "23503" });
  });

  it("requires the refund RPC to reduce a stacked grant or expiry and confines its bypass to the function", async () => {
    const email = "guard-e@example.test";
    const uid = "uid-guard-e";
    const { session_id } = await redeem(db, uid, await issue(ref(), email), email);
    for (let i = 0; i < 2; i++) await redeem(db, uid, await issue(ref(), email), email);
    const c = await connect();
    await c.query("set role service_role");
    const reduce = (change: string) => c.query(`update public.navigator_paid_sessions set ${change} where id = $1`, [session_id]);
    for (const change of ["expires_at = expires_at - interval '1 day'", "granted_credits = granted_credits - 5", "granted_credits = null"]) {
      await expect(reduce(change)).rejects.toMatchObject({ code: "23514" });
    }
    expect((await one("select granted_credits from public.navigator_paid_sessions where id = $1", [session_id])).granted_credits).toBe(15);
    await c.query("begin");
    try {
      expect(await refundPack(c, session_id!, "guard-e-refund")).toMatchObject({ status: "applied", granted_after: 10 });
      await expect(reduce("granted_credits = null")).rejects.toMatchObject({ code: "23514" });
    } finally {
      await c.query("rollback");
    }
    expect(await refundPack(c, session_id!, "guard-e-refund")).toMatchObject({ status: "applied", granted_after: 10 });
  });

  it("refuses rollback with receipts even with the override; E forward repair preserves post-migration accounting", async () => {
    await db.query(`begin;
      alter table public.navigator_paid_sessions disable trigger guard_stacked_paid_session_reduction;
      update public.navigator_paid_sessions set expires_at = now() - interval '1 day' where granted_credits is not null;
      alter table public.navigator_paid_sessions enable trigger guard_stacked_paid_session_reduction;
      commit;`);
    const receipts = (await db.query("select * from public.navigator_paid_session_refunds order by refund_key")).rows;
    const codes = (await db.query("select * from public.access_codes order by id")).rows;
    const usage = (await db.query("select * from public.free_usage order by uid")).rows;
    const sessions = (await db.query("select * from public.navigator_paid_sessions order by id")).rows;
    expect(receipts.length).toBeGreaterThan(0);
    for (const override of ["on", "off"]) {
      await db.query(`set navigator.allow_credit_reduction = '${override}'`);
      await expect(db.query(DOWN)).rejects.toThrow(/refund receipt/);
      await db.query("rollback");
    }
    await db.query("reset navigator.allow_credit_reduction");
    await db.query("drop function public.paid_restore_credits(uuid,text,integer,integer)");
    await db.query(UP);
    expect(await fp("paid_restore_credits")).toBeDefined();
    expect(await count("select count(*) as n from pg_trigger where tgname = 'guard_stacked_paid_session_reduction'")).toBe(1);
    expect((await db.query("select * from public.navigator_paid_session_refunds order by refund_key")).rows).toEqual(receipts);
    expect((await db.query("select * from public.navigator_paid_sessions order by id")).rows).toEqual(sessions);
    expect((await db.query("select * from public.access_codes order by id")).rows).toEqual(codes);
    expect((await db.query("select * from public.free_usage order by uid")).rows).toEqual(usage);
    expect(await refundPack(db, receipts[0].session_id, receipts[0].refund_key)).toMatchObject({ status: "already_applied" });
  });
});
