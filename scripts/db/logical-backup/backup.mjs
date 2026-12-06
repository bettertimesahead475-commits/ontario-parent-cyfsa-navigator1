// Read-only logical backup of a Supabase project through the Supabase CLI (`db query --read-only`).
// Writes schema DDL, per-table JSON rows and a manifest of server-side row counts and checksums.
// Output stays outside any repository. Usage: node backup.mjs <project-ref> <outDir>
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

// The CLI is called by absolute path with a fixed system-only PATH, never the caller's PATH (SonarCloud S4036).
const FIXED_ENV = { ...process.env, PATH: "C:\\Windows\\System32" };
const SB = "C:\\Users\\pelki\\tools\\supabase-cli\\node_modules\\@supabase\\cli-windows-x64\\bin\\supabase.exe";
const WORK = "C:/Users/pelki/AppData/Local/Temp/sbwork";
const [ref, outDir] = process.argv.slice(2);
if (!/^[a-z]{20}$/.test(ref ?? "") || !outDir) throw new Error("usage: node backup.mjs <project-ref> <outDir>");

function query(sql) {
  const raw = execFileSync(SB, ["db", "query", "--read-only", `--remote=${ref}`, "--workdir", WORK, "--output-format", "json", sql],
    { env: FIXED_ENV, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const j = JSON.parse(raw.slice(raw.indexOf("{")));
  if (!Array.isArray(j.rows)) throw new Error("query failed: " + raw.slice(0, 300));
  return j.rows;
}
const queryFile = (file) => {
  const raw = execFileSync(SB, ["db", "query", "--read-only", `--remote=${ref}`, "--workdir", WORK, "--output-format", "json", "-f", file],
    { env: FIXED_ENV, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return JSON.parse(raw.slice(raw.indexOf("{"))).rows;
};

mkdirSync(path.join(outDir, "data"), { recursive: true });
const parts = queryFile("C:/Users/pelki/tools/db-backup/schema.sql");
writeFileSync(path.join(outDir, "schema.parts.json"), JSON.stringify(parts, null, 1));

const tables = query(`select n.nspname as s, c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where (n.nspname = 'public' and c.relkind in ('r','p')) or (n.nspname = 'supabase_migrations' and c.relname = 'schema_migrations')
  order by 1, 2`);
const manifest = { project: ref, takenAt: new Date().toISOString(), tables: [] };
for (const { s, t } of tables) {
  const q = `"${s}"."${t.replace(/"/g, '""')}"`;
  const [r] = query(`select count(*)::bigint as n, md5(coalesce(string_agg(x::text, E'\\n' order by x::text), '')) as h,
    coalesce(json_agg(x), '[]'::json) as rows from ${q} x`);
  writeFileSync(path.join(outDir, "data", `${s}.${t}.json`), JSON.stringify(r.rows));
  manifest.tables.push({ schema: s, table: t, rows: Number(r.n), md5: r.h });
  process.stdout.write(`${s}.${t} ${r.n}\n`);
}
const seq = query(`select sequencename as name, last_value from pg_sequences where schemaname = 'public'`);
manifest.sequences = seq;
writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 1));
console.log(`done: ${manifest.tables.length} tables, ${manifest.tables.reduce((a, b) => a + b.rows, 0)} rows`);
