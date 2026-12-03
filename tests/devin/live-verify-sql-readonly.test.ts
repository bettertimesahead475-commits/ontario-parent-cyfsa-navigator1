// The live verification script is run by the owner against the production database. This pins that it can only read:
// a single SELECT inside a READ ONLY transaction that is rolled back, with no write, DDL or session-changing statement
// outside string literals and comments. PostgreSQL also rejects any write inside READ ONLY, so this is a second guard.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const SQL = readFileSync("engineering/migration-qualification/rc-20261128-live-verify.sql", "utf8");

/** Removes comments and the contents of quoted strings/identifiers, leaving only SQL keywords and structure. */
function codeOnly(sql: string): string {
  let out = "";
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === "-" && sql[i + 1] === "-") { while (i < sql.length && sql[i] !== "\n") i++; out += " "; continue; }
    if (c === "/" && sql[i + 1] === "*") { i = sql.indexOf("*/", i + 2); if (i < 0) break; i++; out += " "; continue; }
    if (c === "'" || c === '"') {
      const q = c; i++;
      while (i < sql.length && !(sql[i] === q && sql[i + 1] !== q)) i += sql[i] === q ? 2 : 1;
      out += " '' "; continue;
    }
    out += c;
  }
  return out.replace(/\s+/g, " ").trim().toLowerCase();
}

describe("rc-20261128-live-verify.sql is strictly read-only", () => {
  const code = codeOnly(SQL);
  const statements = code.split(";").map((s) => s.trim()).filter(Boolean);

  it("is exactly: begin read-only transaction, one SELECT (WITH ... SELECT), rollback", () => {
    expect(statements).toHaveLength(3);
    expect(statements[0]).toBe("begin transaction read only");
    expect(statements[1].startsWith("with ")).toBe(true);
    expect(statements[2]).toBe("rollback");
  });

  it("contains no write, DDL, privilege, session or server-side side-effect keyword outside strings and comments", () => {
    const forbidden = /\b(insert|update|delete|merge|truncate|create|alter|drop|grant|revoke|copy|call|do|execute|vacuum|analyze|reindex|cluster|lock|commit|set|reset|listen|notify|prepare|refresh|security|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_read_file|pg_write|lo_import|lo_export|dblink|nextval|setval|pg_advisory)\b/;
    expect(code.match(forbidden)).toBeNull();
  });

  it("reads only catalog and migration-history metadata, never a customer table's rows", () => {
    // Customer tables may appear only as arguments to catalog functions (to_regclass, has_table_privilege) or in
    // information_schema/pg_indexes filters, never in a FROM clause.
    const fromTargets = [...code.matchAll(/\bfrom ([a-z_][a-z0-9_.]*)/g)].map((m) => m[1]);
    const allowed = new Set(["pg_proc", "pg_namespace", "information_schema.columns", "pg_indexes", "supabase_migrations.schema_migrations", "fn", "col", "checks", "unnest"]);
    expect(fromTargets.filter((t) => !allowed.has(t))).toEqual([]);
  });
});
