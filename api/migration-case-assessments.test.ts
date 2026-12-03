/**
 * Offline migration test for supabase/migrations_pending_approval/create_navigator_case_assessments.sql
 * and its rollback, run against PGlite (in-process PostgreSQL, development dependency only).
 *
 * Stand-ins: public.accounts and public.navigator_matters are minimal tables with the columns the
 * migration references. Supabase-only behaviour (auth.uid(), the anon/authenticated grants) cannot run
 * in PGlite and is not exercised here.
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const UP = readFileSync(new URL("../supabase/migrations_pending_approval/create_navigator_case_assessments.sql", import.meta.url), "utf8");
const DOWN = readFileSync(new URL("../supabase/migrations_pending_approval/create_navigator_case_assessments.down.sql", import.meta.url), "utf8");

const STANDINS = `
create table public.accounts (
  id uuid primary key default gen_random_uuid(),
  firebase_uid text not null unique
);
create table public.navigator_matters (
  id uuid primary key default gen_random_uuid(),
  title text not null
);
`;

const FP = "a".repeat(64);
const FP2 = "b".repeat(64);

async function freshDb(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(STANDINS);
  await db.exec(UP);
  return db;
}

async function seed(db: PGlite) {
  const acc = await db.query<{ id: string }>(`insert into public.accounts (firebase_uid) values ('synthetic-owner') returning id`);
  const matter = await db.query<{ id: string }>(`insert into public.navigator_matters (title) values ('My case') returning id`);
  return { account: acc.rows[0].id, matter: matter.rows[0].id };
}

function assessmentSql(matter: string, account: string, o: { fp?: string; status?: string; report?: string | null } = {}) {
  return {
    text: `insert into public.navigator_case_assessments (matter_id, account_id, packet_fingerprint, status, source_count, report)
           values ($1, $2, $3, $4, $5, $6::jsonb) returning id`,
    values: [matter, account, o.fp ?? FP, o.status ?? "running", 2, o.report === undefined ? null : o.report],
  };
}

describe("create_navigator_case_assessments migration", () => {
  let db: PGlite;
  beforeEach(async () => { db = await freshDb(); });

  it("records at most one settlement exception per report, and only for a known reason", async () => {
    const { account, matter } = await seed(db);
    const a = await db.query<{ id: string }>(assessmentSql(matter, account, { status: "completed", report: "{}" }).text, assessmentSql(matter, account, { status: "completed", report: "{}" }).values);
    const exc = (reason: string) => db.query(
      `insert into public.navigator_settlement_exceptions (account_id, matter_id, assessment_id, reason) values ($1, $2, $3, $4)`,
      [account, matter, a.rows[0].id, reason]);
    await exc("reservation-released");
    await expect(exc("reservation-released")).rejects.toThrow();
    await expect(db.query(
      `insert into public.navigator_settlement_exceptions (account_id, matter_id, assessment_id, reason) values ($1, $2, $3, made-up)`,
      [account, matter, a.rows[0].id])).rejects.toThrow();
  });

  it("enables row level security", async () => {
    const r = await db.query<{ relrowsecurity: boolean }>(`select relrowsecurity from pg_class where relname = 'navigator_case_assessments'`);
    expect(r.rows[0].relrowsecurity).toBe(true);
  });

  it("refuses a second assessment for the same source set in the same case (no double charge)", async () => {
    const { account, matter } = await seed(db);
    await db.query(assessmentSql(matter, account).text, assessmentSql(matter, account).values);
    const again = assessmentSql(matter, account);
    await expect(db.query(again.text, again.values)).rejects.toThrow();
  });

  it("allows the same source set in a different case", async () => {
    const { account, matter } = await seed(db);
    const other = await db.query<{ id: string }>(`insert into public.navigator_matters (title) values ('Other case') returning id`);
    const a = assessmentSql(matter, account);
    const b = assessmentSql(other.rows[0].id, account);
    await db.query(a.text, a.values);
    await expect(db.query(b.text, b.values)).resolves.toBeDefined();
  });

  it("allows a different source set in the same case", async () => {
    const { account, matter } = await seed(db);
    const a = assessmentSql(matter, account, { fp: FP });
    const b = assessmentSql(matter, account, { fp: FP2 });
    await db.query(a.text, a.values);
    await expect(db.query(b.text, b.values)).resolves.toBeDefined();
  });

  it("rejects a malformed fingerprint and an unknown status", async () => {
    const { account, matter } = await seed(db);
    const badFp = assessmentSql(matter, account, { fp: "not-a-digest" });
    await expect(db.query(badFp.text, badFp.values)).rejects.toThrow();
    const badStatus = assessmentSql(matter, account, { status: "paid" });
    await expect(db.query(badStatus.text, badStatus.values)).rejects.toThrow();
  });

  it("refuses to mark a row completed or generated without a stored report", async () => {
    const { account, matter } = await seed(db);
    const completedNoReport = assessmentSql(matter, account, { status: "completed", report: null });
    await expect(db.query(completedNoReport.text, completedNoReport.values)).rejects.toThrow();
    const generatedNoReport = assessmentSql(matter, account, { fp: FP2, status: "generated", report: null });
    await expect(db.query(generatedNoReport.text, generatedNoReport.values)).rejects.toThrow();
  });

  it("accepts a running claim with no report", async () => {
    const { account, matter } = await seed(db);
    const claim = assessmentSql(matter, account, { status: "running", report: null });
    await expect(db.query(claim.text, claim.values)).resolves.toBeDefined();
  });

  it("removes its assessments when the case is deleted", async () => {
    const { account, matter } = await seed(db);
    const row = assessmentSql(matter, account, { status: "completed", report: '{"sections":{}}' });
    await db.query(row.text, row.values);
    await db.query(`delete from public.navigator_matters where id = $1`, [matter]);
    const left = await db.query<{ n: number }>(`select count(*)::int as n from public.navigator_case_assessments`);
    expect(left.rows[0].n).toBe(0);
  });

  it("rolls back by dropping only this table, and re-applies cleanly", async () => {
    const { account, matter } = await seed(db);
    await db.exec(DOWN);
    const gone = await db.query<{ n: number }>(`select count(*)::int as n from pg_tables where tablename = 'navigator_case_assessments'`);
    expect(gone.rows[0].n).toBe(0);
    // The stand-in tables survive the rollback.
    const matters = await db.query<{ n: number }>(`select count(*)::int as n from public.navigator_matters`);
    expect(matters.rows[0].n).toBe(1);
    await db.exec(UP);
    const row = assessmentSql(matter, account);
    await expect(db.query(row.text, row.values)).resolves.toBeDefined();
  });
});
