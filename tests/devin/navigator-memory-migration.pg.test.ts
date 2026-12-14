import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const url = process.env.NAVIGATOR_PG_TEST_ADMIN_URL;
const local = url && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
const sql = (name: string) => readFileSync(
  new URL(`../../supabase/migrations_pending_approval/${name}.sql`, import.meta.url), "utf8",
);
const preflight = sql("create_navigator_memory.preflight");
const applySql = sql("create_navigator_memory");
const verify = sql("create_navigator_memory.verify");
const down = sql("rollback_navigator_memory");
const chatUp = sql("create_legal_chatbot_tables");
const chatDown = sql("create_legal_chatbot_tables_rollback");
const owner = "firebaseParentNotAUuid";
const reviewer = "firebaseReviewerNotAUuid";
const other = "firebaseOtherParentNotAUuid";
const matter = randomUUID();
const otherMatter = randomUUID();
const secondMatter = randomUUID();
const note = (extra: Record<string, unknown> = {}) => ({
  op: "insert",
  record: {
    id: randomUUID(), category: "fact", content: "Synthetic parent note", confidence: 0.9,
    assertion: "stated", verification: "user_reported", source: "user_stated", ...extra,
  },
});
const patch = (id: string) => ({ op: "patch", id, version: 1, set: { assertion: "belief" } });
const supersede = (id: string, by: string) => ({ op: "supersede", id, version: 1, by });

describe.skipIf(!local)("Navigator memory migration (disposable PostgreSQL)", () => {
  const name = `navigator_memory_${process.pid}_${Date.now()}`;
  let admin: pg.Client;
  let db: pg.Client;
  let service: pg.Client;
  let peer: pg.Client;
  let servicePid: number;
  let peerPid: number;
  const apply = (uid: string, caseId: string | null, ops: unknown[], client = service) =>
    client.query("select * from public.navigator_memory_apply($1, $2, $3)", [uid, caseId, JSON.stringify(ops)]);
  const forget = async (uid: string, id: string, client = service) =>
    (await client.query("select public.navigator_memory_forget_chain($1, $2) as n", [uid, id])).rows[0].n;
  const checks = async (script: string) =>
    (await db.query(script)).rows.filter((r) => !r.ok).map((r) => r.check_name);
  const row = async (id: string) =>
    (await db.query("select * from public.navigator_memory where id = $1", [id])).rows[0];
  const blockedBy = async (pid: number, blocker: number, active: pg.Client) => {
    await expect.poll(async () => (await active.query(
      "select $2::integer = any(pg_blocking_pids($1)) as blocked", [pid, blocker],
    )).rows[0].blocked).toBe(true);
  };
  const source = async (uid: string, caseId: string | null, role = "user", messageUid = uid) => {
    const session = randomUUID();
    const message = randomUUID();
    await db.query("insert into public.chatbot_sessions (id, user_id, case_id) values ($1, $2, $3)", [session, uid, caseId]);
    await db.query("insert into public.chatbot_messages (id, session_id, user_id, role, content) values ($1, $2, $3, $4, 'Synthetic source')",
      [message, session, messageUid, role]);
    return { source_session_id: session, source_message_id: message, source_quote: "Synthetic source" };
  };

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`create database ${name} template template0 lc_collate 'C' lc_ctype 'C'`);
    for (const role of ["anon", "authenticated", "service_role", "memory_untrusted"]) {
      await admin.query(`do $$ begin create role ${role} nologin; exception when duplicate_object or unique_violation then null; end $$`);
    }
    const target = new URL(url!);
    target.pathname = `/${name}`;
    const connection = () => new pg.Client({ connectionString: target.toString(), statement_timeout: 4500 });
    db = connection();
    service = connection();
    peer = connection();
    await Promise.all([db.connect(), service.connect(), peer.connect()]);
    await Promise.all([service.query("set role service_role"), peer.query("set role service_role")]);
    servicePid = (await service.query("select pg_backend_pid() as pid")).rows[0].pid;
    peerPid = (await peer.query("select pg_backend_pid() as pid")).rows[0].pid;
    await db.query(`
      create table public.accounts (id uuid primary key, firebase_uid text not null unique, status text not null default 'active');
      create table public.navigator_matters (id uuid primary key, account_id uuid not null references public.accounts(id));
      create table public.navigator_matter_members (
        id uuid primary key default gen_random_uuid(), matter_id uuid not null references public.navigator_matters(id),
        account_id uuid not null references public.accounts(id), role text not null check (role in ('OWNER')),
        constraint navigator_matter_members_matter_account_key unique (matter_id, account_id)
      );
    `);
    await db.query(sql("create_navigator_matter_access_grants"));
    await db.query("insert into public.accounts (id, firebase_uid) values (gen_random_uuid(), $1), (gen_random_uuid(), $2), (gen_random_uuid(), $3)", [owner, reviewer, other]);
    await db.query(`insert into public.navigator_matters
      select $1::uuid, id from public.accounts where firebase_uid = $4
      union all select $2::uuid, id from public.accounts where firebase_uid = $5
      union all select $3::uuid, id from public.accounts where firebase_uid = $4`, [matter, otherMatter, secondMatter, owner, other]);
    await db.query(`insert into public.navigator_matter_access_grants
      (matter_id, grantor_account_id, token_digest, expires_at)
      select id, account_id, 'synthetic-digest', now() + interval '1 day' from public.navigator_matters where id = $1`, [matter]);
    await db.query("select public.accept_matter_grant($1, 'synthetic-digest')", [reviewer]);
    expect(await checks(preflight)).toContain("column:chatbot_sessions.user_id");
    await db.query(chatUp);
    expect(await checks(preflight)).toEqual([]);
    await db.query(applySql);
  });

  beforeEach(async () => {
    await db.query("truncate public.navigator_memory, public.chatbot_sessions, public.chatbot_messages, public.chatbot_usage_metrics");
  });

  afterAll(async () => {
    await Promise.all([db?.end(), service?.end(), peer?.end()]);
    await admin?.query(`drop database if exists ${name} with (force)`);
    await admin?.end();
  });

  it("verifies the installed contract and detects an unexpected grant without changing it", async () => {
    expect(await checks(preflight)).toEqual(["memory_not_installed"]);
    expect(await checks(verify)).toEqual([]);
    await db.query("grant select on public.navigator_memory to memory_untrusted");
    try {
      expect(await checks(verify)).toEqual(["owner_access"]);
      expect((await db.query("select has_table_privilege('memory_untrusted', 'public.navigator_memory', 'select') as allowed")).rows[0].allowed).toBe(true);
    } finally {
      await db.query("revoke select on public.navigator_memory from memory_untrusted");
    }
  });

  it("stores and versions a Firebase text owner's note using its own case and source", async () => {
    const n = note(await source(owner, matter));
    expect((await apply(owner, matter, [n])).rows[0]).toMatchObject({ user_id: owner, case_id: matter, version: 1 });
    expect((await apply(owner, matter, [patch(n.record.id)])).rows[0]).toMatchObject({ assertion: "belief", version: 2 });
    expect((await service.query("select id from public.navigator_memory where user_id = $1", [owner])).rows).toEqual([{ id: n.record.id }]);
    await expect(service.query("update public.navigator_memory set version = 99")).rejects.toMatchObject({ code: "42501" });
  });

  it("denies table and RPC access to anon, authenticated and an unrelated role", async () => {
    for (const role of ["anon", "authenticated", "memory_untrusted"]) {
      await db.query(`set role ${role}`);
      try {
        await expect(db.query("select * from public.navigator_memory")).rejects.toMatchObject({ code: "42501" });
        await expect(apply(owner, null, [note()], db)).rejects.toMatchObject({ code: "42501" });
        await expect(forget(owner, randomUUID(), db)).rejects.toMatchObject({ code: "42501" });
      } finally {
        await db.query("reset role");
      }
    }
  });

  it("rejects other users, missing cases, and even an accepted invited reviewer", async () => {
    expect((await db.query("select status from public.navigator_matter_access_grants where matter_id = $1", [matter])).rows[0].status).toBe("ACCEPTED");
    const n = note();
    await apply(owner, matter, [n]);
    for (const uid of [reviewer, other]) {
      await expect(apply(uid, matter, [patch(n.record.id)])).rejects.toThrow(/MEMORY_CASE_NOT_OWNED/);
      await expect(apply(uid, matter, [note()])).rejects.toThrow(/MEMORY_CASE_NOT_OWNED/);
      expect(await forget(uid, n.record.id)).toBe(0);
    }
    await expect(apply(owner, randomUUID(), [note()])).rejects.toThrow(/MEMORY_CASE_NOT_OWNED/);
    expect(await row(n.record.id)).toMatchObject({ user_id: owner, version: 1 });
  });

  it("rejects foreign sessions, messages, cases and mismatched provenance atomically", async () => {
    const foreign = await source(other, otherMatter);
    const localSource = await source(owner, matter);
    const another = await source(owner, matter);
    const wrongCase = await source(owner, secondMatter);
    const assistant = await source(owner, matter, "assistant");
    const mislabeled = await source(other, matter, "user", owner);
    for (const fields of [
      { source_session_id: foreign.source_session_id },
      { source_message_id: foreign.source_message_id },
      { source_message_id: wrongCase.source_message_id },
      { source_session_id: wrongCase.source_session_id },
      { ...localSource, source_message_id: another.source_message_id },
      { source_message_id: assistant.source_message_id },
      { source_message_id: mislabeled.source_message_id },
    ]) {
      const valid = note(localSource);
      await expect(apply(owner, matter, [valid, note(fields)])).rejects.toThrow(/MEMORY_SOURCE_NOT_OWNED/);
      expect(await row(valid.record.id)).toBeUndefined();
    }
    expect((await apply(owner, matter, [note({ source_message_id: localSource.source_message_id })])).rowCount).toBe(1);
  });

  it("rejects links in either direction to another owner or case", async () => {
    const base = note();
    const foreign = note();
    const wrongCase = note();
    await apply(owner, null, [base]);
    await apply(other, null, [foreign]);
    await apply(owner, matter, [wrongCase]);
    await expect(apply(other, null, [patch(base.record.id)])).rejects.toThrow(/MEMORY_CONFLICT/);
    for (const target of [foreign, wrongCase]) {
      const linked = note({ supersedes: target.record.id });
      await expect(apply(owner, null, [linked])).rejects.toThrow(/MEMORY_CONFLICT/);
      await expect(apply(owner, null, [supersede(base.record.id, target.record.id)])).rejects.toThrow(/MEMORY_CONFLICT/);
      expect(await row(linked.record.id)).toBeUndefined();
    }
    expect(await row(base.record.id)).toMatchObject({ status: "active", version: 1 });
  });

  it("clears deleted source IDs and quotes without deleting notes or touching unrelated provenance", async () => {
    const originals = await source(owner, matter);
    const independent = await source(other, otherMatter);
    const deletedMessage = note(originals);
    const deletedSession = note({ source_session_id: originals.source_session_id, source_quote: originals.source_quote });
    const unaffected = note(independent);
    await apply(owner, matter, [deletedMessage, deletedSession]);
    await apply(other, otherMatter, [unaffected]);
    await db.query("delete from public.chatbot_messages where id = $1", [originals.source_message_id]);
    expect(await row(deletedMessage.record.id)).toMatchObject({
      source_message_id: null, source_session_id: originals.source_session_id, source_quote: null, version: 2,
    });
    await db.query("delete from public.chatbot_sessions where id = $1", [originals.source_session_id]);
    expect(await row(deletedSession.record.id)).toMatchObject({
      source_session_id: null, source_quote: null, content: "Synthetic parent note", version: 2,
    });
    expect(await row(deletedMessage.record.id)).toMatchObject({ source_session_id: null, source_quote: null });
    expect(await row(unaffected.record.id)).toMatchObject(independent);
  });

  it("serializes concurrent updates, rejects the stale version, and leaves another owner unblocked", async () => {
    const n = note();
    await apply(owner, null, [n]);
    await service.query("begin");
    try {
      await apply(owner, null, [patch(n.record.id)]);
      await apply(other, null, [note()], peer);
      const result = apply(owner, null, [patch(n.record.id)], peer).catch((e: unknown) => e);
      await blockedBy(peerPid, servicePid, service);
      await service.query("commit");
      expect(await result).toMatchObject({ code: "40001", message: "MEMORY_CONFLICT" });
    } finally {
      await service.query("rollback");
    }
    expect(await row(n.record.id)).toMatchObject({ version: 2 });
  });

  it("forgets more than 600 correction versions in either link direction, without crossing owner or case", async () => {
    const root = note();
    const unaffected = note();
    await apply(owner, matter, [root, unaffected]);
    const sameOwnerDifferentCase = note();
    const otherOwner = note();
    await apply(owner, secondMatter, [sameOwnerDifferentCase]);
    await apply(other, otherMatter, [otherOwner]);
    let prev = root.record.id;
    let middle = prev;
    for (let batch = 0; batch < 25; batch++) {
      const ops = [];
      for (let i = 0; i < 25; i++) {
        const next = note(i === 0 ? {} : { supersedes: prev });
        ops.push(next, supersede(prev, next.record.id));
        prev = next.record.id;
      }
      await apply(owner, matter, ops);
      if (batch === 12) middle = prev;
    }
    expect(await forget(other, middle)).toBe(0);
    expect(await forget(owner, middle)).toBe(626);
    expect(await forget(owner, root.record.id)).toBe(0);
    expect((await db.query("select id from public.navigator_memory")).rows.map((r) => r.id).sort()).toEqual(
      [unaffected.record.id, sameOwnerDifferentCase.record.id, otherOwner.record.id].sort(),
    );
  });

  it("includes a concurrently committed correction in the atomic forget", async () => {
    const root = note();
    await apply(owner, null, [root]);
    const next = note({ supersedes: root.record.id });
    await service.query("begin");
    try {
      await apply(owner, null, [next, supersede(root.record.id, next.record.id)]);
      const result = forget(owner, root.record.id, peer).catch((e: unknown) => e);
      await blockedBy(peerPid, servicePid, service);
      await service.query("commit");
      expect(await result).toBe(2);
    } finally {
      await service.query("rollback");
    }
    expect(await row(next.record.id)).toBeUndefined();
  });

  it("refuses rollback after an in-flight insert commits and keeps the table and RPCs", async () => {
    const adminPid = (await db.query("select pg_backend_pid() as pid")).rows[0].pid;
    const n = note();
    await service.query("begin");
    try {
      await apply(owner, null, [n]);
      const result = db.query(down).catch((e: unknown) => e);
      await blockedBy(adminPid, servicePid, service);
      await service.query("commit");
      expect(await result).toMatchObject({ code: "55000", message: expect.stringContaining("MEMORY_ROLLBACK_REFUSED") });
    } finally {
      await service.query("rollback");
      await db.query("rollback");
    }
    expect(await row(n.record.id)).toBeDefined();
    expect(await checks(verify)).toEqual([]);
  });

  it("rolls memory back only when empty, keeps chatbot data, and refuses populated chatbot rollback", async () => {
    const chat = await source(owner, matter);
    await expect(db.query(chatDown)).rejects.toThrow(/remove Navigator memory first/);
    await db.query("rollback");
    await db.query(down);
    expect(await checks(preflight)).toEqual([]);
    expect((await db.query("select id from public.chatbot_messages where id = $1", [chat.source_message_id])).rowCount).toBe(1);
    await expect(db.query(chatDown)).rejects.toThrow(/chatbot tables contain rows/);
    await db.query("rollback");
    await db.query("truncate public.chatbot_sessions, public.chatbot_messages, public.chatbot_usage_metrics");
    await db.query(chatDown);
    expect((await db.query("select to_regclass('public.chatbot_sessions') as t")).rows[0].t).toBeNull();
    await db.query(chatDown);
    await db.query(chatUp);
    await db.query(applySql);
    expect(await checks(verify)).toEqual([]);
  });
});
