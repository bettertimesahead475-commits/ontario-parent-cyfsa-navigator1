import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { handleOfficialForms } from "../functions/api/official-forms/[[path]]";
import { handleAssessment } from "../functions/api/final-case-assessment";
import { handleProfessionalWorkspace } from "../functions/api/professional-workspace/[[path]]";
import { consumeFreeToolUse } from "../functions/api/_express-port-auth";
import { handleMatterAccess } from "../functions/api/_matter-access-handler";

const ENV = { STAGING_SUPABASE_URL: "https://nxfhvebzzobegubefcda.supabase.co", STAGING_SUPABASE_SERVICE_ROLE_KEY: "test-key-not-real" };
const ID = "7f1c2a3e-1111-4222-8333-944455556666";

function fakeFetch(rows: unknown[], seen: string[] = []): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    seen.push(String(input));
    return new Response(JSON.stringify(rows), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
}
const req = (path: string, method = "GET") => new Request("https://example.test" + path, { method });

describe("Pages Functions official-form registry route", () => {
  it("lists active forms with mapped names and never sends the service key back", async () => {
    const seen: string[] = [];
    const res = await handleOfficialForms(req("/api/official-forms?cyfsaRelevant=true"), ENV, {
      fetcher: fakeFetch([{ id: ID, jurisdiction: "ON", form_number: "33B.1", official_title: "Answer", rule_family: "FLR", category: "child protection", cyfsa_relevant: true, is_active: true, is_synthetic: false }], seen)
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any[];
    expect(body[0].formNumber).toBe("33B.1");
    expect(JSON.stringify(body)).not.toContain("test-key-not-real");
    expect(seen[0]).toContain("cyfsa_relevant=eq.true");
    expect(seen[0]).toContain("is_active=eq.true");
  });

  it("returns 404 NO_VERIFIED_CURRENT_VERSION when no verified CURRENT row exists", async () => {
    const res = await handleOfficialForms(req(`/api/official-forms/${ID}/current-version`), ENV, { fetcher: fakeFetch([]) });
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).code).toBe("NO_VERIFIED_CURRENT_VERSION");
  });

  it("never exposes storage bucket or path for templates", async () => {
    const res = await handleOfficialForms(req(`/api/official-forms/templates/${ID}`), ENV, {
      fetcher: fakeFetch([{ id: ID, form_version_id: ID, file_format: "DOCX", mime_type: "application/vnd.openxmlformats", storage_bucket: "private", storage_path: "x/y.docx", byte_size: 55033, sha256_hex: "a".repeat(64), is_synthetic: false, trust_status: "UNTRUSTED" }])
    });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain("storage");
    expect(text).not.toContain("private");
  });

  it("rejects non-UUID ids, unknown routes and non-GET methods", async () => {
    expect((await handleOfficialForms(req("/api/official-forms/not-a-uuid/current-version"), ENV, { fetcher: fakeFetch([]) })).status).toBe(400);
    expect((await handleOfficialForms(req("/api/official-forms/a/b/c/d"), ENV, { fetcher: fakeFetch([]) })).status).toBe(404);
    expect((await handleOfficialForms(req("/api/official-forms", "POST"), ENV, { fetcher: fakeFetch([]) })).status).toBe(405);
  });

  it("fails closed without leaking detail when config or the database is unavailable", async () => {
    const noConfig = await handleOfficialForms(req("/api/official-forms"), {}, { fetcher: fakeFetch([]) });
    expect(noConfig.status).toBe(503);
    const failing = (async () => new Response("db secret detail", { status: 500 })) as unknown as typeof fetch;
    const res = await handleOfficialForms(req("/api/official-forms"), ENV, { fetcher: failing });
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("secret detail");
  });
});

describe("environment guard for the official-form route", () => {
  const PROD = { APP_ENVIRONMENT: "production", PRODUCTION_SUPABASE_URL: "https://qboidsfpjuxeqtfotryj.supabase.co", PRODUCTION_SUPABASE_SERVICE_ROLE_KEY: "prod-key-not-real" };

  it("never reads staging when APP_ENVIRONMENT is production", async () => {
    const seen: string[] = [];
    const res = await handleOfficialForms(req("/api/official-forms"), { ...ENV, APP_ENVIRONMENT: "production" }, { fetcher: fakeFetch([], seen) });
    expect(res.status).toBe(503);
    expect(seen).toHaveLength(0);
  });

  it("uses the production pair only when production is selected", async () => {
    const seen: string[] = [];
    const res = await handleOfficialForms(req("/api/official-forms"), { ...ENV, ...PROD }, { fetcher: fakeFetch([], seen) });
    expect(res.status).toBe(200);
    expect(seen[0].startsWith("https://qboidsfpjuxeqtfotryj.supabase.co/")).toBe(true);
    expect(seen[0]).not.toContain("nxfhvebzzobegubefcda");
  });

  it("staging stays on staging credentials by default", async () => {
    const seen: string[] = [];
    await handleOfficialForms(req("/api/official-forms"), { ...ENV, ...PROD, APP_ENVIRONMENT: "staging" }, { fetcher: fakeFetch([], seen) });
    expect(seen[0].startsWith(ENV.STAGING_SUPABASE_URL)).toBe(true);
  });
});

describe("Cloudflare Workers redirect mode compatibility", () => {
  it("uses redirect: 'manual' on official-forms upstream fetch and fails closed on 3xx redirects", async () => {
    let seenRedirect: RequestRedirect | undefined;
    const redirectFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenRedirect = init?.redirect;
      return new Response(null, { status: 302, headers: { Location: "https://evil.example/steal" } });
    }) as unknown as typeof fetch;

    const res = await handleOfficialForms(req("/api/official-forms"), ENV, { fetcher: redirectFetch });
    expect(seenRedirect).toBe("manual");
    expect(res.status).toBe(503);
  });

  it("uses redirect: 'manual' and rejects 3xx redirects for authenticated FCA, professional workspace, free-tool, and matter-access handlers", async () => {
    const verifiedAuth = async () => ({
      status: "verified" as const,
      uid: "synthetic-uid-281",
      email: "synthetic@example.test",
      emailVerified: true,
    });

    const seenRedirects: (RequestRedirect | undefined)[] = [];
    const redirectFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenRedirects.push(init?.redirect);
      return new Response(null, { status: 302, headers: { Location: "https://evil.example/redirect" } });
    }) as unknown as typeof fetch;

    const okAuthFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenRedirects.push(init?.redirect);
      const u = String(input);
      if (u.includes("/rest/v1/accounts")) return Response.json([{ id: ID, status: "active" }]);
      if (u.includes("/rest/v1/navigator_matters")) return Response.json([{ id: ID, title: "Synthetic Matter" }]);
      if (u.includes("/rest/v1/navigator_matter_members")) return Response.json([]);
      if (u.includes("/rest/v1/free_tool_usage")) return new Response(null, { status: 201 });
      return Response.json([]);
    }) as unknown as typeof fetch;

    // 1. Authenticated FCA: OK synthetic fixture + 302 redirect rejection
    const fcaOk = await handleAssessment(req("/api/final-case-assessment"), { ...ENV, ANALYZER_ENABLED: "true" }, {
      authenticate: verifiedAuth,
      fetcher: okAuthFetch,
    });
    expect(fcaOk.status).toBe(200);
    expect(((await fcaOk.json()) as any).matters).toHaveLength(1);

    const fcaRedirect = await handleAssessment(req("/api/final-case-assessment"), { ...ENV, ANALYZER_ENABLED: "true" }, {
      authenticate: verifiedAuth,
      fetcher: redirectFetch,
    });
    expect(fcaRedirect.status).toBe(503);

    // 2. Authenticated Professional Workspace: OK synthetic fixture + 302 redirect rejection
    const pwOk = await handleProfessionalWorkspace(req("/api/professional-workspace/matters"), ENV, {
      authenticate: verifiedAuth,
      fetcher: okAuthFetch,
    });
    expect(pwOk.status).toBe(200);

    const pwRedirect = await handleProfessionalWorkspace(req("/api/professional-workspace/matters"), ENV, {
      authenticate: verifiedAuth,
      fetcher: redirectFetch,
    });
    expect(pwRedirect.status).toBe(503);

    // 3. Free tool usage: OK + 302 redirect rejection
    expect(await consumeFreeToolUse(ENV, "synthetic@example.test", "timeline", okAuthFetch)).toBe("granted");
    await expect(consumeFreeToolUse(ENV, "synthetic@example.test", "timeline", redirectFetch)).rejects.toThrow();

    // 4. Matter access events: 302 redirect rejection fails closed
    const maRedirect = await handleMatterAccess(
      req(`/api/matters/${ID}/access-events`),
      { ...ENV, MATTER_ACCESS_ENABLED: "true" },
      { authenticate: verifiedAuth, fetcher: redirectFetch },
    );
    expect(maRedirect.status).toBe(503);

    expect(seenRedirects.length).toBeGreaterThanOrEqual(6);
    expect(seenRedirects.every(r => r === "manual")).toBe(true);
  });

  it("never uses Workers-unsupported redirect: 'error' in functions/api or workers", () => {
    const root = process.cwd();
    const offenders: string[] = [];
    const walk = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith(".ts")) {
          const content = fs.readFileSync(full, "utf8");
          const lines = content.split("\n");
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i].replace(/\/\/.*$/, "");
            if (/redirect\s*:\s*['"]error['"]/.test(line)) {
              offenders.push(`${path.relative(root, full)}:${i + 1}`);
            }
          }
        }
      }
    };
    walk(path.join(root, "functions", "api"));
    walk(path.join(root, "workers"));
    expect(offenders).toEqual([]);
  });
});
