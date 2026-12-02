/**
 * E2E backend for the browser harness. The browser's /api requests are answered here by the REAL route handlers
 * (functions/api/_case-assessment.ts), with the external edges replaced:
 *  - Firebase identity: the synthetic owner (the dev-server stub signs in this uid; the server accepts it).
 *  - Paid session and tier: a synthetic Pro session.
 *  - Database: an in-memory PostgREST-compatible store with the production table names and filters.
 *  - Credit ledger: an in-memory reserve / finalize / release model.
 *  - Model: a scripted answer chosen by the test. No network, no paid call.
 * Synthetic data only. Never enabled outside the E2E dev server.
 */
import {
  handleGetCaseAssessment, handleRequestCaseAssessment, type AssessmentEnv, type CaseAssessmentDeps,
} from "../functions/api/_case-assessment";

export const E2E_UID = "e2e-synthetic-owner";
export const E2E_ACCOUNT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const E2E_MATTER = "11111111-1111-4111-8111-111111111111";
export const E2E_SESSION = "22222222-2222-4222-8222-222222222222";
const SYNTHETIC_TEXT = "[Page 1]\nThe applicant states the parent missed visits in March.\n\nNo warrant was produced to the respondent.\n";
const ENV: AssessmentEnv = { ANALYZER_ENABLED: "true", STAGING_SUPABASE_URL: "https://e2e-db.test", STAGING_SUPABASE_SERVICE_ROLE_KEY: "e2e-synthetic" };

export type ModelMode = "good" | "invalid" | "down";
const GOOD = JSON.stringify({
  rights_concerns: [{ text: "No warrant is shown in the record.", basis: "legal_concern", sources: ["S2"] }],
  verified_facts: [{ text: "The affidavit says no warrant was produced.", basis: "verified", sources: ["S2"], quote: "No warrant was produced" }],
});

type Row = Record<string, any>;

export class E2EBackend {
  tables: Record<string, Row[]> = {};
  modelMode: ModelMode = "good";
  modelCalls = 0;
  ledger: { reserved: string[]; finalized: string[]; released: string[] } = { reserved: [], finalized: [], released: [] };
  private seq = 0;

  constructor() { this.reset(); }

  reset() {
    this.tables = {
      accounts: [{ id: E2E_ACCOUNT, firebase_uid: E2E_UID, status: "active", primary_role: "parent" }],
      navigator_matter_members: [{ matter_id: E2E_MATTER, account_id: E2E_ACCOUNT, role: "OWNER" }],
      navigator_case_documents: [{
        id: "doc-1", matter_id: E2E_MATTER, account_id: E2E_ACCOUNT, filename: "Synthetic affidavit.txt",
        text_storage_path: "text/doc-1.txt", deleted_at: null, created_at: "2026-11-01T00:00:00Z",
      }],
      navigator_case_assessments: [],
      navigator_settlement_exceptions: [],
    };
    this.modelMode = "good";
    this.modelCalls = 0;
    this.ledger = { reserved: [], finalized: [], released: [] };
  }

  /** Test helper: seed failed rows for the owner's account, as earlier attempts would have left them. */
  seedFailures(n: number, cls: "model-output" | "upstream", ageMs = 60_000) {
    for (let i = 0; i < n; i++) {
      this.tables.navigator_case_assessments.push({
        id: `seed-${cls}-${i}`, matter_id: E2E_MATTER, account_id: E2E_ACCOUNT,
        packet_fingerprint: `${String(i).padStart(2, "0")}`.repeat(32), status: "failed", report: null,
        failure_class: cls, failure_code: "INVALID_ASSESSMENT", attempts: 1,
        updated_at: new Date(Date.now() - ageMs).toISOString(), request_id: `req-seed-${i}`, session_id: E2E_SESSION, reservation_id: null,
      });
    }
  }

  /** PostgREST-compatible subset used by the route code. */
  private async fetcher(input: unknown, init?: RequestInit): Promise<Response> {
    const url = new URL(String(input));
    const table = url.pathname.replace("/rest/v1/", "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const rows = (this.tables[table] ??= []);
    const matches = (row: Row) => {
      for (const [k, v] of url.searchParams) {
        if (k === "select" || k === "order" || k === "limit") continue;
        if (k === "or") {
          const m = v.match(/status\.eq\.(\w+),and\(status\.eq\.(\w+),updated_at\.lt\.([^)]+)\)/);
          if (!m) throw new Error("e2e fake: unsupported or=" + v);
          if (!(row.status === m[1] || (row.status === m[2] && row.updated_at < m[3]))) return false;
          continue;
        }
        if (v.startsWith("in.(")) { if (!v.slice(4, -1).split(",").includes(String(row[k]))) return false; continue; }
        if (v.startsWith("eq.")) { if (String(row[k]) !== v.slice(3)) return false; continue; }
        if (v === "is.null") { if (row[k] != null) return false; continue; }
        if (v.startsWith("lt.")) { if (!(row[k] < v.slice(3))) return false; continue; }
        if (v.startsWith("gte.")) { if (!(row[k] >= v.slice(4))) return false; continue; }
        throw new Error("e2e fake: unsupported filter " + k + "=" + v);
      }
      return true;
    };
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (method === "GET") {
      // Text of stored documents is served from the object store, not from PostgREST.
      return json(rows.filter(matches));
    }
    if (method === "POST") {
      const list: Row[] = Array.isArray(body) ? body : [body];
      const clash = list.some(b => table === "navigator_case_assessments" && rows.some(r => r.matter_id === b.matter_id && r.packet_fingerprint === b.packet_fingerprint));
      if (clash) return json({ code: "23505" }, 409);
      if (table === "navigator_settlement_exceptions") {
        const fresh = list.filter(b => !rows.some(r => r.assessment_id === b.assessment_id));
        rows.push(...fresh.map(b => ({ id: `exc-${++this.seq}`, ...b })));
        return json(fresh, 201);
      }
      const created = list.map(b => ({ id: `assess-${++this.seq}`, created_at: new Date().toISOString(), ...b }));
      rows.push(...created);
      return json(created, 201);
    }
    if (method === "PATCH") {
      const hit = rows.filter(matches);
      hit.forEach(r => Object.assign(r, body));
      return json(hit);
    }
    return json({ code: "405" }, 405);
  }

  private rpc = async (name: string, args: Record<string, any>) => {
    if (name === "paid_reserve_credit") { const id = `res-${++this.seq}`; this.ledger.reserved.push(id); return { status: "reserved", reservation_id: id }; }
    if (name === "paid_finalize_credit") { this.ledger.finalized.push(String(args.p_request)); return { status: "consumed" }; }
    if (name === "paid_release_credit") { this.ledger.released.push(String(args.p_request)); return { status: "released" }; }
    throw new Error("unexpected rpc " + name);
  };

  private deps(): CaseAssessmentDeps {
    return {
      fetcher: ((i: unknown, n?: RequestInit) => this.fetcher(i, n)) as unknown as typeof fetch,
      authenticate: async () => ({ status: "verified" as const, uid: E2E_UID, email: "owner.e2e@example.test", emailVerified: true }),
      readPaidSession: async () => ({
        status: "verified" as const,
        session: { sessionId: E2E_SESSION, ownerUid: E2E_UID, tier: "Pro", issuedAt: new Date(Date.now() - 3_600_000).toISOString(), expiresAt: null },
      }),
      store: {
        put: async () => undefined,
        get: async (path: string) => (path === "text/doc-1.txt" ? new Response(SYNTHETIC_TEXT) : null),
        remove: async () => undefined,
      } as unknown as CaseAssessmentDeps["store"],
      rpc: this.rpc as unknown as CaseAssessmentDeps["rpc"],
      generate: (async () => {
        this.modelCalls++;
        if (this.modelMode === "down") throw new Error("e2e: model unavailable");
        const text = this.modelMode === "invalid" ? "not json" : GOOD;
        return { text, model: "e2e-scripted", durationMs: 1 };
      }) as unknown as CaseAssessmentDeps["generate"],
    };
  }

  /** Answers one browser request. Unknown /api routes get a 404, as the real API would for a missing route. */
  async dispatch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === `/api/workspace/cases/${E2E_MATTER}/assessment`) {
      return request.method === "POST"
        ? handleRequestCaseAssessment(request, ENV, E2E_MATTER, this.deps())
        : handleGetCaseAssessment(request, ENV, E2E_MATTER, this.deps());
    }
    if (url.pathname === "/api/review-matters") {
      return Response.json({ items: [{ id: E2E_MATTER, title: "Synthetic case" }] });
    }
    return Response.json({ code: "E2E_NOT_MODELLED", error: "Not part of this harness" }, { status: 404 });
  }
}
