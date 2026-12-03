/**
 * Offline migration test for supabase/migrations_pending_approval/create_navigator_case_items.sql
 * and its rollback, run against PGlite (in-process PostgreSQL, development dependency only).
 *
 * Stand-ins: public.accounts and public.navigator_matters are minimal tables with the columns the
 * migration references. They are NOT the production definitions; compatibility with the real
 * staging-named schema is checked separately (see engineering notes). Supabase-only features
 * (auth.uid(), storage buckets, the anon/authenticated roles' grants) cannot run in PGlite and are
 * not exercised here.
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const UP = readFileSync(new URL("../supabase/migrations_pending_approval/create_navigator_case_items.sql", import.meta.url), "utf8");
const DOWN = readFileSync(new URL("../supabase/migrations_pending_approval/create_navigator_case_items.down.sql", import.meta.url), "utf8");

const STANDINS = `
create table public.accounts (
  id uuid primary key default gen_random_uuid(),
  firebase_uid text not null unique,
  role text not null default 'parent',
  status text not null default 'active'
);
create table public.navigator_matters (
  id uuid primary key default gen_random_uuid(),
  title text not null
);
`;

const SHA = "a".repeat(64);
const SHA2 = "b".repeat(64);

async function freshDb(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(STANDINS);
  await db.exec(UP);
  return db;
}

async function seed(db: PGlite) {
  const acc = await db.query<{ id: string }>(`insert into public.accounts (firebase_uid) values ('synthetic-owner') returning id`);
  const other = await db.query<{ id: string }>(`insert into public.accounts (firebase_uid) values ('synthetic-other') returning id`);
  const matter = await db.query<{ id: string }>(`insert into public.navigator_matters (title) values ('My case') returning id`);
  return { account: acc.rows[0].id, other: other.rows[0].id, matter: matter.rows[0].id };
}

function itemSql(matter: string, account: string, o: Partial<Record<string, string | number | null>> = {}) {
  const v = { kind: "EVENT", title: "Child taken", description: "Child was taken", fingerprint: "1a2b3c4d", content_hash: "5e6f7a8b", analysis_mode: "basic", analysis_id: "basic-1", document_id: "doc-1", verification: "ANALYZER_ASSERTION", ...o };
  return {
    text: `insert into public.navigator_case_items (matter_id, account_id, kind, title, description, verification, analysis_mode, analysis_id, document_id, fingerprint, content_hash)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id`,
    values: [matter, account, v.kind, v.title, v.description, v.verification, v.analysis_mode, v.analysis_id, v.document_id, v.fingerprint, v.content_hash],
  };
}

async function expectReject(p: Promise<unknown>) {
  await expect(p).rejects.toThrow();
}

describe("create_navigator_case_items migration (PGlite)", () => {
  let db: PGlite;
  beforeEach(async () => { db = await freshDb(); });

  it("applies cleanly and enables row-level security on all three tables", async () => {
    const rls = await db.query<{ relname: string; relrowsecurity: boolean }>(
      `select relname, relrowsecurity from pg_class where relname in ('navigator_case_items','navigator_case_analysis_syncs','navigator_case_documents') order by relname`);
    expect(rls.rows).toHaveLength(3);
    expect(rls.rows.every(r => r.relrowsecurity)).toBe(true);
  });

  it("is safe to apply twice (create ... if not exists)", async () => {
    await expect(db.exec(UP)).resolves.not.toThrow();
  });

  it("rejects an unknown point kind, an unknown verification and a bad analysis mode", async () => {
    const { account, matter } = await seed(db);
    await expectReject(db.query(itemSql(matter, account, { kind: "MADE_UP" }).text, itemSql(matter, account, { kind: "MADE_UP" }).values));
    await expectReject(db.query(itemSql(matter, account, { verification: "PROVEN" }).text, itemSql(matter, account, { verification: "PROVEN" }).values));
    await expectReject(db.query(itemSql(matter, account, { analysis_mode: "fast" }).text, itemSql(matter, account, { analysis_mode: "fast" }).values));
  });

  it("rejects a malformed fingerprint or content hash", async () => {
    const { account, matter } = await seed(db);
    const bad = itemSql(matter, account, { fingerprint: "XYZ" });
    await expectReject(db.query(bad.text, bad.values));
    const bad2 = itemSql(matter, account, { content_hash: "12345678a" });
    await expectReject(db.query(bad2.text, bad2.values));
  });

  it("rejects a page or paragraph of zero", async () => {
    const { account, matter } = await seed(db);
    await expectReject(db.query(
      `insert into public.navigator_case_items (matter_id, account_id, kind, title, description, verification, analysis_mode, analysis_id, document_id, fingerprint, content_hash, page_number)
       values ($1,$2,'EVENT','t','d','ANALYZER_ASSERTION','basic','a','d','1a2b3c4d','5e6f7a8b',0)`, [matter, account]));
    await expectReject(db.query(
      `insert into public.navigator_case_items (matter_id, account_id, kind, title, description, verification, analysis_mode, analysis_id, document_id, fingerprint, content_hash, paragraph_number)
       values ($1,$2,'EVENT','t','d','ANALYZER_ASSERTION','basic','a','d','1a2b3c4d','5e6f7a8b',-1)`, [matter, account]));
  });

  it("rejects a parent status outside the four allowed values", async () => {
    const { account, matter } = await seed(db);
    const { rows } = await db.query<{ id: string }>(itemSql(matter, account).text, itemSql(matter, account).values);
    await expectReject(db.query(`update public.navigator_case_items set parent_status = 'resolved' where id = $1`, [rows[0].id]));
    await db.query(`update public.navigator_case_items set parent_status = 'disputed' where id = $1`, [rows[0].id]);
  });

  it("blocks a second identical point in the same matter (duplicate prevention)", async () => {
    const { account, matter } = await seed(db);
    const q = itemSql(matter, account);
    await db.query(q.text, q.values);
    await expectReject(db.query(q.text, q.values));
    // The sync route uses ON CONFLICT ... DO NOTHING; the second insert must add nothing.
    const again = await db.query(q.text.replace("returning id", "on conflict (matter_id, fingerprint, content_hash) do nothing returning id"), q.values);
    expect(again.rows).toHaveLength(0);
    const count = await db.query<{ n: number }>(`select count(*)::int as n from public.navigator_case_items`);
    expect(count.rows[0].n).toBe(1);
  });

  it("keeps a same-point different-wording row as a conflict, linked to the original", async () => {
    const { account, matter } = await seed(db);
    const first = await db.query<{ id: string }>(itemSql(matter, account, { content_hash: "11111111" }).text, itemSql(matter, account, { content_hash: "11111111" }).values);
    const second = itemSql(matter, account, { content_hash: "22222222" });
    const conflict = await db.query<{ id: string }>(
      `insert into public.navigator_case_items (matter_id, account_id, kind, title, description, verification, analysis_mode, analysis_id, document_id, fingerprint, content_hash, conflict_of)
       values ($1, $2, 'EVENT', 'Child taken', 'Child was taken', 'ANALYZER_ASSERTION', 'deep', 'deep-1', 'doc-1', '1a2b3c4d', '22222222', $3) returning id`,
      [matter, account, first.rows[0].id]);
    void second;
    expect(conflict.rows).toHaveLength(1);
    await db.query(`delete from public.navigator_case_items where id = $1`, [first.rows[0].id]);
    const kept = await db.query<{ conflict_of: string | null }>(`select conflict_of from public.navigator_case_items where id = $1`, [conflict.rows[0].id]);
    expect(kept.rows[0].conflict_of).toBeNull();
  });

  it("does not allow a live document to be stored twice for the same matter, but allows it after deletion", async () => {
    const { account, matter } = await seed(db);
    const doc = (path: string) => db.query(
      `insert into public.navigator_case_documents (matter_id, account_id, filename, mime_type, size_bytes, sha256, storage_path)
       values ($1,$2,'synthetic.txt','text/plain',10,$3,$4) returning id`, [matter, account, SHA, path]);
    const first = await doc("p/one");
    await expectReject(doc("p/two"));
    await db.query(`update public.navigator_case_documents set deleted_at = now() where id = $1`, [(first.rows[0] as { id: string }).id]);
    await expect(doc("p/three")).resolves.toBeDefined();
  });

  it("does not allow two live documents to share one storage path", async () => {
    const { account, matter } = await seed(db);
    const ins = (sha: string) => db.query(
      `insert into public.navigator_case_documents (matter_id, account_id, filename, mime_type, size_bytes, sha256, storage_path)
       values ($1,$2,'synthetic.txt','text/plain',10,$3,'same/path')`, [matter, account, sha]);
    await ins(SHA);
    await expectReject(ins(SHA2));
  });

  it("rejects a document over the 15 MB limit, an unlisted type and a bad checksum", async () => {
    const { account, matter } = await seed(db);
    const ins = (size: number, mime: string, sha: string) => db.query(
      `insert into public.navigator_case_documents (matter_id, account_id, filename, mime_type, size_bytes, sha256, storage_path)
       values ($1,$2,'f',$3,$4,$5,$6)`, [matter, account, mime, size, sha, `p/${size}/${mime.length}`]);
    await expectReject(ins(15728641, "text/plain", SHA));
    await expectReject(ins(10, "application/x-msdownload", SHA));
    await expectReject(ins(10, "text/plain", "NOT-A-HASH"));
  });

  it("removes a matter's items, syncs and documents when the matter is deleted", async () => {
    const { account, matter } = await seed(db);
    await db.query(itemSql(matter, account).text, itemSql(matter, account).values);
    await db.query(`insert into public.navigator_case_analysis_syncs (matter_id, analysis_id, account_id, item_count, duplicate_count, conflict_count) values ($1,'basic-1',$2,1,0,0)`, [matter, account]);
    await db.query(`insert into public.navigator_case_documents (matter_id, account_id, filename, mime_type, size_bytes, sha256, storage_path) values ($1,$2,'f','text/plain',10,$3,'p/x')`, [matter, account, SHA]);
    await db.query(`delete from public.navigator_matters where id = $1`, [matter]);
    for (const table of ["navigator_case_items", "navigator_case_analysis_syncs", "navigator_case_documents"]) {
      const n = await db.query<{ n: number }>(`select count(*)::int as n from public.${table}`);
      expect(n.rows[0].n, table).toBe(0);
    }
  });

  it("removes a user's rows when the account is deleted, and leaves other accounts' rows alone", async () => {
    const { account, other, matter } = await seed(db);
    await db.query(itemSql(matter, account).text, itemSql(matter, account).values);
    await db.query(itemSql(matter, other, { fingerprint: "9999aaaa" }).text, itemSql(matter, other, { fingerprint: "9999aaaa" }).values);
    await db.query(`delete from public.accounts where id = $1`, [account]);
    const left = await db.query<{ account_id: string }>(`select account_id from public.navigator_case_items`);
    expect(left.rows.map(r => r.account_id)).toEqual([other]);
  });

  it("denies a non-owner database role every row until policies are written (deny by default)", async () => {
    const { account, matter } = await seed(db);
    await db.query(itemSql(matter, account).text, itemSql(matter, account).values);
    await db.exec(`create role app_reader; grant select on public.navigator_case_items to app_reader;`);
    await db.exec(`set role app_reader;`);
    const rows = await db.query(`select id from public.navigator_case_items`);
    await db.exec(`reset role;`);
    expect(rows.rows).toHaveLength(0);
  });

  it("rolls back: the down migration drops only the three tables, and the up migration restores them", async () => {
    await db.exec(DOWN);
    const gone = await db.query<{ n: number }>(`select count(*)::int as n from information_schema.tables where table_schema='public' and table_name in ('navigator_case_items','navigator_case_analysis_syncs','navigator_case_documents')`);
    expect(gone.rows[0].n).toBe(0);
    const stand = await db.query<{ n: number }>(`select count(*)::int as n from information_schema.tables where table_schema='public' and table_name in ('accounts','navigator_matters')`);
    expect(stand.rows[0].n).toBe(2);
    await db.exec(UP);
    const back = await db.query<{ n: number }>(`select count(*)::int as n from information_schema.tables where table_schema='public' and table_name in ('navigator_case_items','navigator_case_analysis_syncs','navigator_case_documents')`);
    expect(back.rows[0].n).toBe(3);
  });
});
