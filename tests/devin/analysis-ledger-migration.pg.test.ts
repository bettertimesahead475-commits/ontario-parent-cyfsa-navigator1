// create_navigator_analysis_ledger.sql with its read-only preflight and rollback, on a disposable PostgreSQL. Runs only
// where CREDIT_PG_URL is set; creates and drops its own database. analyzer_jobs mirrors the live nxfhvebzzobegubefcda
// shape (columns and constraints captured read-only 2026-11-29; live is PostgreSQL 17).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const url = process.env.CREDIT_PG_URL;
const here = path.dirname(fileURLToPath(import.meta.url));
const sql = (p: string) => readFileSync(path.resolve(here, "../../supabase/migrations_pending_approval", p), "utf8");
const APPLY = sql("create_navigator_analysis_ledger.sql");
const ROLLBACK = sql("rollback_navigator_analysis_ledger.sql");
const PREFLIGHT = sql("create_navigator_analysis_ledger.preflight.sql");
const SCHEMA = `
create schema supabase_migrations;
create table supabase_migrations.schema_migrations (version text primary key, name text);
insert into supabase_migrations.schema_migrations values ('20261127163309', 'reconcile_skip_live_analyzer_jobs_pr164');
create table public.analyzer_jobs (
  job_id text primary key check (job_id ~ '^[A-Za-z0-9_-]{8,128}$'), owner_uid text not null,
  mode text not null check (mode = any (array['fast','full'])),
  status text not null default 'queued' check (status = any (array['queued','running','completed','failed'])),
  input_key text not null, session_id uuid, reservation_id text, owner_bypass boolean not null default false,
  worker_token uuid, lease_expires_at timestamptz, attempt_count integer not null default 0 check (attempt_count >= 0),
  progress integer not null default 0 check (progress >= 0 and progress <= 100), stage text, error_code text,
  error_message text, retryable boolean, created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(), completed_at timestamptz);
alter table public.analyzer_jobs enable row level security;`;
type Row = { check_name: string; ok: boolean; blocking: boolean };

describe.skipIf(!url)("analysis ledger migration: preflight, apply, behaviour and rollback", () => {
  const dbName = `mig_ledger_${process.pid}_${Date.now()}`;
  let admin: pg.Client; let db: pg.Client;
  const preflightFailures = async () => ((await db.query(PREFLIGHT)).rows as Row[]).filter((r) => r.blocking && !r.ok).map((r) => r.check_name);
  const job = async (status: string, token: string | null, leaseSeconds: number) => {
    const id = `job_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    await db.query("insert into public.analyzer_jobs (job_id, owner_uid, mode, status, input_key, worker_token, lease_expires_at) values ($1, 'synthetic-owner', 'full', $2, 'inputs/x.json', $3, now() + make_interval(secs => $4))", [id, status, token, leaseSeconds]);
    return id;
  };
  const write = async (id: string, expected: number, token: string | null, state: object) =>
    (await db.query("select public.analyzer_job_ledger_write($1, $2, $3, $4::jsonb) as r", [id, expected, token, JSON.stringify(state)])).rows[0].r as string;
  const read = async (id: string) => (await db.query("select public.analyzer_job_ledger_read($1) as r", [id])).rows[0].r;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: url }); await admin.connect();
    await admin.query(`create database ${dbName}`);
    for (const role of ["anon", "authenticated", "service_role"]) {
      await admin.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = '${role}') then create role ${role} nologin; end if; end $$;`);
    }
    const u = new URL(url!); u.pathname = `/${dbName}`;
    db = new pg.Client({ connectionString: u.toString() }); await db.connect();
    await db.query(SCHEMA);
  });
  afterAll(async () => {
    await db?.end();
    await admin?.query(`drop database if exists ${dbName} with (force)`);
    await admin?.end();
  });

  it("preflight is ok on the live shape and the migration applies", async () => {
    expect(await preflightFailures()).toEqual([]);
    await db.query(APPLY);
    expect(await preflightFailures()).toEqual(["ledger_table_absent", "ledger_functions_absent"]);
  });

  it("only the live lease holder writes, compare-and-swap on version", async () => {
    const token = randomUUID();
    const id = await job("running", token, 240);
    expect(await write(id, 0, randomUUID(), { deliveries: 1 })).toBe("not_owner");
    expect(await write(id, 0, null, { deliveries: 1 })).toBe("not_owner");
    expect(await write(id, 0, token, { deliveries: 1, version: 99, jobId: "x" })).toBe("written");
    expect(await write(id, 0, token, { deliveries: 2 })).toBe("conflict");
    expect(await write(id, 1, token, { deliveries: 2 })).toBe("written");
    expect(await read(id)).toEqual({ deliveries: 2, version: 2, jobId: id });
    const expired = await job("running", token, -1);
    expect(await write(expired, 0, token, {})).toBe("not_owner");
    const failed = await job("failed", token, 240);
    expect(await write(failed, 0, token, {})).toBe("not_owner");
  });

  it("is reachable only by service_role, and ledger rows go with their job", async () => {
    const priv = (await db.query(`select has_function_privilege('anon', 'public.analyzer_job_ledger_write(text,integer,uuid,jsonb)', 'execute') as a,
      has_function_privilege('authenticated', 'public.analyzer_job_ledger_read(text)', 'execute') as b,
      has_table_privilege('anon', 'public.analyzer_job_ledger', 'select') as c,
      has_table_privilege('service_role', 'public.analyzer_job_ledger', 'update') as d`)).rows[0];
    expect(priv).toEqual({ a: false, b: false, c: false, d: true });
    const token = randomUUID();
    const id = await job("running", token, 240);
    await write(id, 0, token, { deliveries: 1 });
    await db.query("delete from public.analyzer_jobs where job_id = $1", [id]);
    expect((await db.query("select count(*)::int as n from public.analyzer_job_ledger where job_id = $1", [id])).rows[0].n).toBe(0);
  });

  it("rollback removes every ledger object, leaves analyzer_jobs intact, and the migration re-applies", async () => {
    const before = (await db.query("select count(*)::int as n from public.analyzer_jobs")).rows[0].n;
    await db.query(ROLLBACK);
    expect(await preflightFailures()).toEqual([]);
    expect((await db.query("select count(*)::int as n from public.analyzer_jobs")).rows[0].n).toBe(before);
    await db.query(ROLLBACK);
    await db.query(APPLY);
    expect(await preflightFailures()).toEqual(["ledger_table_absent", "ledger_functions_absent"]);
  });
});
