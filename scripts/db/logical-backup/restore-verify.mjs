// Restores a backup made by backup.mjs into a disposable local PostgreSQL and verifies every table against production
// (row count + md5 of rows ordered by their text form, COLLATE "C" on both sides). Usage:
//   node restore-verify.mjs <backupDir> <project-ref> <localPgUrl>
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire("C:/Users/pelki/Projects/cyfsa-worktrees/cf-staging-e2e/package.json");
const { Client } = require("pg");

// The CLI is called by absolute path with a fixed system-only PATH, never the caller's PATH (SonarCloud S4036).
const FIXED_ENV = { ...process.env, PATH: "C:\\Windows\\System32" };
const SB = "C:\\Users\\pelki\\tools\\supabase-cli\\node_modules\\@supabase\\cli-windows-x64\\bin\\supabase.exe";
const WORK = "C:/Users/pelki/AppData/Local/Temp/sbwork";
const [dir, ref, url] = process.argv.slice(2);
const parts = JSON.parse(readFileSync(path.join(dir, "schema.parts.json"), "utf8"));
const manifest = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8"));
const checksumSql = (q) => `select count(*)::bigint as n, md5(coalesce(string_agg(x::text, E'\\n' order by x::text collate "C"), '')) as h from ${q} x`;
const prodQuery = (sql) => {
  const raw = execFileSync(SB, ["db", "query", "--read-only", `--remote=${ref}`, "--workdir", WORK, "--output-format", "json", sql], { env: FIXED_ENV, encoding: "utf8", maxBuffer: 64 << 20 });
  return JSON.parse(raw.slice(raw.indexOf("{"))).rows;
};

const db = new Client({ connectionString: url });
await db.connect();
const failures = [];
const run = async (sql, label) => { try { await db.query(sql); } catch (e) { failures.push({ label, error: e.message.split("\n")[0] }); } };

// Supabase-like roles and schemas used by the DDL.
for (const r of ["anon", "authenticated", "service_role", "authenticator", "supabase_read_only_user"]) await run(`create role ${r} nologin`, `role ${r}`);
for (const s of ["extensions", "vault", "supabase_migrations"]) await run(`create schema if not exists ${s}`, `schema ${s}`);
await db.query(`set check_function_bodies = off; set search_path = public, extensions`);
for (const p of parts) await run(p.ddl, `${p.ord}:${p.k}`);
// Second pass: functions whose signature uses a table row type can only be created after the tables; then their grants.
const retry = failures.filter((f) => /^(40|98|99):/.test(f.label)).map((f) => f.label);
for (const label of retry) failures.splice(failures.findIndex((f) => f.label === label), 1);
for (const p of parts.filter((x) => retry.includes(`${x.ord}:${x.k}`)).sort((a, b) => a.ord - b.ord)) await run(p.ddl, `retry ${p.ord}:${p.k}`);

// Migration history table (outside public): columns inferred from the exported rows.
// Migration history table (outside public): exact column definitions read from production.
const [hist] = prodQuery(`select string_agg(format('%I %s%s', a.attname, format_type(a.atttypid, a.atttypmod), case when a.attnotnull then ' not null' else '' end), ', ' order by a.attnum) as cols from pg_attribute a where a.attrelid = 'supabase_migrations.schema_migrations'::regclass and a.attnum > 0 and not a.attisdropped`);
await run(`create table supabase_migrations.schema_migrations (${hist.cols})`, "schema_migrations");

// Data: triggers and FK checks off during the load; generated columns skipped; identity values kept.
await db.query(`set session_replication_role = replica`);
for (const t of manifest.tables) {
  const rows = JSON.parse(readFileSync(path.join(dir, "data", `${t.schema}.${t.table}.json`), "utf8"));
  if (rows.length === 0) continue;
  const q = `"${t.schema}"."${t.table}"`;
  const cols = (await db.query(`select string_agg(quote_ident(attname), ', ' order by attnum) as c from pg_attribute
    where attrelid = $1::regclass and attnum > 0 and not attisdropped and attgenerated = ''`, [q])).rows[0].c;
  await run(`insert into ${q} (${cols}) overriding system value select ${cols} from json_populate_recordset(null::${q}, $json$${JSON.stringify(rows)}$json$::json)`, `data ${q}`);
}
await db.query(`set session_replication_role = origin`);
for (const s of manifest.sequences ?? []) if (s.last_value != null) await run(`select setval('public."${s.name}"', ${Number(s.last_value)}, true)`, `seq ${s.name}`);

// Verify every table against production.
const results = [];
for (const t of manifest.tables) {
  const q = `"${t.schema}"."${t.table}"`;
  let local; try { local = (await db.query(checksumSql(q))).rows[0]; } catch (e) { local = { n: -1, h: "ERROR " + e.message }; }
  const [prod] = prodQuery(checksumSql(q));
  results.push({ table: `${t.schema}.${t.table}`, prodRows: Number(prod.n), localRows: Number(local.n), match: Number(prod.n) === Number(local.n) && prod.h === local.h });
}
await db.end();
const report = { verifiedAt: new Date().toISOString(), tables: results.length, matched: results.filter((r) => r.match).length, ddlParts: parts.length, failures, mismatches: results.filter((r) => !r.match) };
writeFileSync(path.join(dir, "restore-verification.json"), JSON.stringify(report, null, 1));
console.log(JSON.stringify({ tables: report.tables, matched: report.matched, ddlFailures: failures.length, mismatches: report.mismatches }, null, 1));
for (const f of failures.slice(0, 15)) console.log("DDL/data failure:", f.label, "->", f.error);
