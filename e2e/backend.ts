/**
 * E2E backend for the browser harness. Every /api request the browser makes is answered here by the REAL route
 * handlers (functions/api/...), with only the external edges replaced:
 *  - Firebase identity: the browser sends `Authorization: Bearer e2e:<uid>` (the dev-server stub mints it). The
 *    backend accepts only that form; it stands in for Firebase token verification.
 *  - Paid session and tier: synthetic Pro sessions for the uids in `paidUids`.
 *  - Database: an in-memory PostgREST-compatible store with the production table names, the filter grammar the
 *    routes use, upserts with on_conflict, and the create-matter RPC.
 *  - Object storage: an in-memory map for original and extracted-text objects.
 *  - Credit ledger: an in-memory reserve / finalize / release model.
 *  - AI: scripted. /api/analyze returns a mocked report chosen from the synthetic document text; the assessment
 *    model is scripted by the test. No network, no paid call.
 * Synthetic data only. Never enabled outside the E2E dev server.
 */
import { randomUUID } from "node:crypto";
import {
  handleGetCaseAssessment, handleRequestCaseAssessment, type AssessmentEnv, type CaseAssessmentDeps,
} from "../functions/api/_case-assessment";
import { handleAnalysisSync, handleCreateAssistantItem, handleListItems, handleSetParentNote } from "../functions/api/_case-items";
import { handleCaseAssistant } from "../functions/api/_case-assistant";
import {
  handleDeleteDocument, handleDocumentFile, handleListDocuments, handleUploadDocument,
} from "../functions/api/_case-documents";
import { handleCreateCase, handleListCases, type CaseEnv } from "../functions/api/_parent-cases";

export const E2E_UID = "e2e-synthetic-owner";
export const E2E_ACCOUNT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const E2E_MATTER = "11111111-1111-4111-8111-111111111111";
export const E2E_SESSION = "22222222-2222-4222-8222-222222222222";
export const E2E_OTHER_UID = "e2e-synthetic-other";
export const E2E_OTHER_SESSION = "33333333-3333-4333-8333-333333333333";

const ENV: AssessmentEnv & CaseEnv = {
  ANALYZER_ENABLED: "true", CASE_ASSESSMENT_BROWSER_ENABLED: "true", CASE_ASSESSMENT_BROWSER_RETENTION_CONFIRMED: "true",
  STAGING_SUPABASE_URL: "https://e2e-db.test", STAGING_SUPABASE_SERVICE_ROLE_KEY: "e2e-synthetic",
};

const SEEDED_TEXT = "[Page 1]\nThe applicant states the parent missed visits in March.\n\nNo warrant was produced to the respondent.\n";

/**
 * A valid scripted assessment for whatever packet the request carries. Source ids are per paragraph ([S1], [S2], ...
 * in document order), so the warrant paragraph is S2 for the seeded document but has another id in the customer
 * journey, whose own upload holds it. The answer cites the paragraph that actually contains the quotation, exactly as a
 * correct model would; the server's validator still checks it against the packet.
 */
function goodAssessment(prompt: string): string {
  const blocks = prompt.split(/\n(?=\[S\d+\] )/);
  const hit = blocks.find((b) => /no warrant was produced/i.test(b));
  const id = /^\[(S\d+)\]/.exec(hit?.trim() ?? "")?.[1] ?? "S2";
  return JSON.stringify({
    rights_concerns: [{ text: "No warrant is shown in the record.", basis: "legal_concern", sources: [id] }],
    verified_facts: [{ text: "The affidavit says no warrant was produced.", basis: "verified", sources: [id], quote: "No warrant was produced" }],
    outstanding_requirements: [{ text: "Produce the signed warrant and the date it was served on the Respondent", basis: "analysis", sources: [id] }],
  });
}

/**
 * The Case Assistant's scripted model: it cites the source that holds the warrant passage and proposes one lawyer
 * question quoting it, as a correct model would. The server still checks the citation and the quotation.
 */
function scriptedAssistantReply(prompt: string): string {
  const blocks = prompt.split(/\n(?=\[S\d+\] )/);
  const hit = blocks.find((b) => /no warrant was produced/i.test(b));
  const id = /^\[(S\d+)\]/.exec(hit?.trim() ?? "")?.[1];
  if (!id) return "Your documents here don't show that.";
  const quote = /no warrant was produced to the respondent\./i.exec(hit ?? "")?.[0] ?? "";
  return `Your affidavit says no warrant was produced [${id}]. That is what the worker wrote; it is not a finding by a court.\n\n` +
    "```workspace-suggestions\n" +
    JSON.stringify([{ kind: "QUESTION_FOR_LAWYER", title: "Ask about the removal without a warrant", details: "The affidavit says no warrant was produced. Ask your lawyer what that means for your case.", sourceIds: [id], quote, date: "" }]) +
    "\n```";
}

export type ModelMode = "good" | "invalid" | "down";
type Row = Record<string, any>;

/** Phrases the synthetic documents contain, each with the category the mocked analysis gives it. */
const MOCK_FINDINGS: Array<{ phrase: string; category: string; explanation: string }> = [
  { phrase: "No warrant was produced to the Respondent.", category: "Procedural concern", explanation: "The affidavit says no warrant was produced to the respondent." },
  { phrase: "A warrant was produced to the Respondent on March 4.", category: "Procedural concern", explanation: "The second record says a warrant was produced on March 4." },
  { phrase: "The parent missed the scheduled visits in March.", category: "Procedural concern", explanation: "The parent missed the scheduled visits in March." },
  { phrase: "The parent attended the scheduled visits in March.", category: "Procedural concern", explanation: "The parent attended the scheduled visits in March." },
  // FairFile's walkthrough files (e2e/fixtures/casecore).
  { phrase: "Sam was left alone in the apartment for about an hour", category: "Allegation", explanation: "A neighbour's report that the child was left alone." },
  { phrase: "Our incident report dated February 20, 2026 is enclosed with this letter.", category: "Missing record", explanation: "The letter refers to an incident report that is not attached." },
  { phrase: "Morgan Lee no longer lives with the family.", category: "Changed circumstances", explanation: "The household has changed since the affidavit." },
  { phrase: "Alex Moreau attended the access visit with Casey on time", category: "Positive record", explanation: "The parent attended the access visit." },
];

/**
 * Dated events the mocked analyzers report, keyed by the sentence in the synthetic document that states them.
 * Each date is stated in the document (the fixtures say all dates are in 2026), so the timeline must reproduce it.
 */
export const MOCK_CHRONOLOGY: Array<{ phrase: string; date: string; event: string; location: string }> = [
  { phrase: "The worker attended on 2026-03-02 and did not show a warrant.", date: "2026-03-02", event: "Worker attended the visit and did not show a warrant", location: "Page 1, paragraph 2" },
  { phrase: "A warrant was produced to the Respondent on March 4.", date: "2026-03-04", event: "Warrant produced to the Respondent (case note)", location: "Page 1, paragraph 1" },
  { phrase: "The parent missed the scheduled visits on 2026-03-09.", date: "2026-03-09", event: "Parent recorded as missing the scheduled visits (applicant's account)", location: "Page 1, paragraph 4" },
  { phrase: "The parent attended the scheduled visits in March.", date: "2026-03-12", event: "Parent recorded as attending the scheduled visits (visit note)", location: "Page 1" },
];

/** Outstanding requirements the record states, each with the wording the mocked analyzer reports. */
export const MOCK_REQUIREMENTS: Array<{ phrase: string; requirement: string }> = [
  { phrase: "Outstanding requirement: the signed warrant", requirement: "Produce the signed warrant and the date it was served on the Respondent" },
  { phrase: "Outstanding requirement: the visit log for March", requirement: "Produce the March visit log showing who attended and when" },
];

/** Wording only a Forensic Deep Scan adds, so the test can prove the deep analyzer ran and its result was kept. */
export const DEEP_ONLY_CHECK = "Deep scan: confirm each dated event against the original court file";

/** Synthetic analysis report for a document, chosen by the text the browser sent. Quotations are copied verbatim. */
export function mockedAnalysisFor(text: string, mode: string): Record<string, unknown> {
  const deep = mode === "full";
  const redFlags = MOCK_FINDINGS.filter(f => text.includes(f.phrase)).map(f => ({
    category: f.category, explanation: f.explanation, phraseDetected: f.phrase, locationInDocument: "Page 1, paragraph 1", severity: "high",
  }));
  const chronology = MOCK_CHRONOLOGY.filter(c => text.includes(c.phrase)).map(c => ({
    date: c.date, event: c.event, locationInDocument: c.location,
  }));
  const missingEvidence = MOCK_REQUIREMENTS.filter(r => text.includes(r.phrase)).map(r => r.requirement);
  const whatToVerify = deep && redFlags.length > 0 ? [DEEP_ONLY_CHECK] : [];
  return { mode, redFlags, chronology, missingEvidence, whatToVerify, metadata: { modelUsed: "e2e-scripted" } };
}

export class E2EBackend {
  tables: Record<string, Row[]> = {};
  objects = new Map<string, { bytes: Uint8Array; mimeType: string }>();
  /** Uids whose account has a paid Pro session. */
  paidUids = new Set<string>([E2E_UID]);
  modelMode: ModelMode = "good";
  modelCalls = 0;
  assistantCalls = 0;
  lastAssistantPrompt = "";
  analyzeCalls = 0;
  /** Forensic Deep Scan requests served (the Basic Review path counts in analyzeCalls). */
  deepCalls = 0;
  /** Scripted faults: the next N sync writes or analyses fail with a transient error. */
  faults = { sync: 0, analyze: 0 };
  ledger: { reserved: string[]; finalized: string[]; released: string[] } = { reserved: [], finalized: [], released: [] };
  /** Turns on the FairFile case review (Citation Firewall) for assessments, as CASECORE_CASE_REVIEW does in a deploy. */
  caseReview = false;
  /** Replaces the scripted assessment answer. Gets the prompt the model would see. */
  assessmentScript: ((prompt: string) => string) | null = null;
  /** Replaces the scripted Case Assistant answer. Gets the prompt the model would see. */
  assistantScript: ((prompt: string) => string) | null = null;
  /** Every prompt the Case Assistant's model was given, oldest first. */
  assistantPrompts: string[] = [];
  /** While set, Case Assistant answers wait for it, so a test can act while an answer is pending. */
  private assistantHold: Promise<void> | null = null;
  private seq = 0;

  constructor() { this.reset(); }

  reset() {
    this.tables = {
      accounts: [{ id: E2E_ACCOUNT, firebase_uid: E2E_UID, status: "active", primary_role: "parent" }],
      clients: [],
      navigator_matters: [{ id: E2E_MATTER, title: "Synthetic case", client_id: null, created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-01T00:00:00Z" }],
      navigator_matter_members: [{ matter_id: E2E_MATTER, account_id: E2E_ACCOUNT, role: "OWNER" }],
      navigator_case_documents: [{
        id: "doc-1", matter_id: E2E_MATTER, account_id: E2E_ACCOUNT, filename: "Synthetic affidavit.txt",
        text_storage_path: "text/doc-1.txt", deleted_at: null, created_at: "2026-11-01T00:00:00Z",
      }],
      navigator_case_items: [],
      navigator_case_analysis_syncs: [],
      navigator_case_assessments: [],
      navigator_settlement_exceptions: [],
    };
    this.objects = new Map([["text/doc-1.txt", { bytes: new TextEncoder().encode(SEEDED_TEXT), mimeType: "text/plain" }]]);
    this.paidUids = new Set([E2E_UID]);
    this.modelMode = "good";
    this.modelCalls = 0;
    this.assistantCalls = 0;
    this.lastAssistantPrompt = "";
    this.analyzeCalls = 0;
    this.deepCalls = 0;
    this.faults = { sync: 0, analyze: 0 };
    this.ledger = { reserved: [], finalized: [], released: [] };
    this.caseReview = false;
    this.assessmentScript = null;
    this.assistantScript = null;
    this.assistantPrompts = [];
    this.assistantHold = null;
  }

  /** Holds every Case Assistant answer until the returned function is called. */
  holdAssistant(): () => void {
    let release!: () => void;
    this.assistantHold = new Promise<void>(r => { release = r; });
    return () => { this.assistantHold = null; release(); };
  }

  private assessmentEnv(): AssessmentEnv & CaseEnv {
    return this.caseReview ? { ...ENV, CASECORE_CASE_REVIEW: "true" } : ENV;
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

  /** Identity from the browser's bearer token. Only the synthetic `e2e:<uid>` form is accepted. */
  identityOf(request: Request): { status: "verified"; uid: string; email: string | null; emailVerified: boolean } | { status: "denied" } {
    const header = request.headers.get("authorization") || "";
    const match = /^Bearer e2e:([A-Za-z0-9-]{3,64})$/.exec(header);
    if (!match) return { status: "denied" };
    return { status: "verified", uid: match[1], email: `${match[1]}@example.test`, emailVerified: true };
  }

  /** PostgREST-compatible subset used by the route code. */
  private async fetcher(input: unknown, init?: RequestInit): Promise<Response> {
    const url = new URL(String(input));
    const path = url.pathname.replace("/rest/v1/", "");
    const method = init?.method ?? "GET";
    const recovery = /^\/storage\/v1\/object\/(?:authenticated\/)?analysis_jobs\/(caseassess_[0-9a-f]{32}\.json)$/.exec(url.pathname);
    if (recovery) {
      const key = recovery[1];
      if (method === "POST") {
        if (this.objects.has(key) || !(init?.body instanceof Uint8Array)) return new Response(null, { status: 400 });
        this.objects.set(key, { bytes: init.body, mimeType: "application/octet-stream" });
        return new Response(null, { status: 201 });
      }
      const obj = this.objects.get(key);
      return new Response(obj?.bytes, { status: obj ? 200 : 404 });
    }
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const prefer = String((init?.headers as Record<string, string> | undefined)?.Prefer ?? "");
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

    if (path.startsWith("rpc/")) return this.rpcHttp(path.slice(4), body, json);

    const table = path.split("?")[0];
    const rows = (this.tables[table] ??= []);
    const matches = (row: Row) => {
      for (const [k, v] of url.searchParams) {
        if (["select", "order", "limit", "on_conflict", "offset"].includes(k)) continue;
        if (k === "or") {
          const m = v.match(/status\.eq\.(\w+),and\(status\.eq\.(\w+),updated_at\.lt\.([^)]+)\)/);
          if (!m) throw new Error("e2e fake: unsupported or=" + v);
          if (!(row.status === m[1] || (row.status === m[2] && row.updated_at < m[3]))) return false;
          continue;
        }
        if (v.startsWith("in.(")) { if (!v.slice(4, -1).split(",").includes(String(row[k]))) return false; continue; }
        if (v.startsWith("eq.")) { if (String(row[k]) !== v.slice(3)) return false; continue; }
        if (v.startsWith("neq.")) { if (String(row[k]) === v.slice(4)) return false; continue; }
        if (v === "is.null") { if (row[k] != null) return false; continue; }
        if (v.startsWith("lt.")) { if (!(row[k] < v.slice(3))) return false; continue; }
        if (v.startsWith("gte.")) { if (!(row[k] >= v.slice(4))) return false; continue; }
        throw new Error("e2e fake: unsupported filter " + k + "=" + v);
      }
      return true;
    };
    const embedsMatter = table === "navigator_matter_members" && (url.searchParams.get("select") || "").includes("navigator_matters(");
    const project = (row: Row): Row => {
      if (!embedsMatter) return row;
      const matter = this.tables.navigator_matters.find(x => x.id === row.matter_id);
      return { ...row, navigator_matters: matter ? { id: matter.id, title: matter.title, created_at: matter.created_at, updated_at: matter.updated_at } : null };
    };

    if (method === "GET") {
      let hits = rows.filter(matches);
      const order = url.searchParams.get("order");
      if (order) {
        const [field, dir] = order.split(".");
        const sign = dir === "desc" ? -1 : 1;
        hits = [...hits].sort((a, b) => (a[field] > b[field] ? 1 : a[field] < b[field] ? -1 : 0) * sign);
      }
      const limit = Number(url.searchParams.get("limit") || 0);
      if (limit) hits = hits.slice(0, limit);
      return json(hits.map(project));
    }

    if (method === "POST") {
      const list: Row[] = Array.isArray(body) ? body : [body];
      const onConflict = url.searchParams.get("on_conflict");
      const created: Row[] = [];
      for (const raw of list) {
        const b = { ...raw };
        if (table === "navigator_case_assessments" && rows.some(r => r.matter_id === b.matter_id && r.packet_fingerprint === b.packet_fingerprint)) {
          return json({ code: "23505" }, 409);
        }
        if (onConflict) {
          const keys = onConflict.split(",");
          const existing = rows.find(r => keys.every(k => String(r[k]) === String(b[k])));
          if (existing) {
            if (prefer.includes("merge-duplicates")) Object.assign(existing, b);
            continue;
          }
        }
        const row: Row = { id: randomUUID(), created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...b };
        rows.push(row);
        created.push(row);
      }
      if (prefer.includes("return=representation")) return json(created.map(project), 201);
      return new Response(null, { status: 201 });
    }

    if (method === "PATCH") {
      const hit = rows.filter(matches);
      hit.forEach(r => Object.assign(r, body));
      if (prefer.includes("return=representation")) return json(hit.map(project));
      return new Response(null, { status: 204 });
    }

    if (method === "DELETE") {
      const hit = rows.filter(matches);
      this.tables[table] = rows.filter(r => !hit.includes(r));
      return new Response(null, { status: 204 });
    }
    return json({ code: "405" }, 405);
  }

  private rpcHttp(name: string, args: Row, json: (b: unknown, s?: number) => Response): Response {
    if (name === "create_navigator_matter_with_owner") {
      const account = this.tables.accounts.find(a => a.firebase_uid === args.p_firebase_uid);
      const now = new Date().toISOString();
      const matter = { id: randomUUID(), title: args.p_title, client_id: args.p_client_id, created_at: now, updated_at: now };
      this.tables.navigator_matters.push(matter);
      this.tables.navigator_matter_members.push({ matter_id: matter.id, account_id: account?.id, role: "OWNER" });
      return json([matter]);
    }
    return json({ code: "E2E_RPC_NOT_MODELLED", name }, 404);
  }

  private rpc = async (name: string, args: Record<string, any>) => {
    if (name === "paid_reserve_credit") { const id = `res-${++this.seq}`; this.ledger.reserved.push(id); return { status: "reserved", reservation_id: id }; }
    if (name === "paid_finalize_credit") { this.ledger.finalized.push(String(args.p_request)); return { status: "consumed" }; }
    if (name === "paid_release_credit") { this.ledger.released.push(String(args.p_request)); return { status: "released" }; }
    throw new Error("unexpected rpc " + name);
  };

  /** Dependencies for one request. The identity is the request's own; the database and storage are shared. */
  private deps(uid: string) {
    const fetcher = ((i: unknown, n?: RequestInit) => this.fetcher(i, n)) as unknown as typeof fetch;
    const store = {
      put: async (key: string, bytes: Uint8Array, mimeType: string) => { this.objects.set(key, { bytes, mimeType }); },
      get: async (key: string) => {
        const o = this.objects.get(key);
        return o ? new Response(o.bytes, { headers: { "content-type": o.mimeType } }) : null;
      },
      remove: async (keys: string[]) => { for (const k of keys) this.objects.delete(k); },
    };
    return {
      fetcher,
      authenticate: async (request: Request) => this.identityOf(request),
      store,
      readPaidSession: async () => (this.paidUids.has(uid)
        ? {
          status: "verified" as const,
          session: {
            sessionId: uid === E2E_UID ? E2E_SESSION : E2E_OTHER_SESSION, ownerUid: uid, tier: "Pro",
            issuedAt: new Date(Date.now() - 3_600_000).toISOString(), expiresAt: null,
          },
        }
        : { status: "denied" as const }),
      rpc: this.rpc,
      generate: async (params: { messages?: Array<{ content?: Array<{ text?: string }> | string }> }) => {
        this.modelCalls++;
        if (this.modelMode === "down") throw new Error("e2e: model unavailable");
        const first = params?.messages?.[0]?.content;
        const prompt = typeof first === "string" ? first : (first ?? []).map((c) => c.text ?? "").join("\n");
        const sources = [...prompt.matchAll(/^\[(S[0-9]+)\] (?:synthetic-binder-a|synthetic-binder-b)\.txt,/gm)].map(m => m[1]);
        const binder = JSON.stringify({ contradictions: [{
          text: "The fictional accounts disagree about the March visit.", basis: "disputed", sources,
        }] });
        const text = this.modelMode === "invalid" ? "not json" : sources.length ? binder : (this.assessmentScript ?? goodAssessment)(prompt);
        return { text, model: "e2e-scripted", durationMs: 1 };
      },
    };
  }

  /** Answers one browser request. Unknown /api routes get a 404, as the real API would for a missing route. */
  async dispatch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const p = url.pathname;
    const identity = this.identityOf(request);
    if (p === "/api/_auth-check") {
      return identity.status === "verified" ? Response.json({ authenticated: true }) : Response.json({ code: "SIGN_IN_REQUIRED" }, { status: 401 });
    }
    if (identity.status !== "verified") {
      return Response.json({ code: "SIGN_IN_REQUIRED", error: "Sign in to use your cases." }, { status: 401 });
    }
    const uid = identity.uid;
    const deps = this.deps(uid);

    if (p === "/api/workspace/cases") {
      if (request.method === "GET") return handleListCases(request, ENV, deps);
      if (request.method === "POST") return handleCreateCase(request, ENV, deps);
    }
    if (p === "/api/review-matters" && request.method === "GET") {
      const list = await handleListCases(request, ENV, deps);
      const body = await list.json().catch(() => ({ items: [] }));
      return Response.json({ items: (body.items ?? []).map((i: any) => ({ id: i.id, title: i.title })) }, { status: list.status });
    }

    const m = /^\/api\/workspace\/cases\/([^/]+)(\/.*)?$/.exec(p);
    if (m) {
      const matterId = decodeURIComponent(m[1]);
      const rest = m[2] ?? "";
      if (rest === "/assessment") {
        return request.method === "POST"
          ? handleRequestCaseAssessment(request, this.assessmentEnv(), matterId, deps as unknown as CaseAssessmentDeps)
          : handleGetCaseAssessment(request, this.assessmentEnv(), matterId, deps as unknown as CaseAssessmentDeps);
      }
      if (rest === "/documents" && request.method === "GET") return handleListDocuments(request, ENV, matterId, deps);
      if (rest === "/documents" && request.method === "POST") return this.guardSync(() => handleUploadDocument(request, ENV, matterId, deps));
      const doc = /^\/documents\/([^/]+)(\/file)?$/.exec(rest);
      if (doc) {
        const docId = decodeURIComponent(doc[1]);
        if (doc[2] && request.method === "GET") return handleDocumentFile(request, ENV, matterId, docId, deps);
        if (!doc[2] && request.method === "DELETE") return handleDeleteDocument(request, ENV, matterId, docId, deps);
      }
      if (rest === "/analysis-sync" && request.method === "POST") {
        return this.guardSync(() => handleAnalysisSync(request, ENV, matterId, deps));
      }
      if (rest === "/items" && request.method === "GET") return handleListItems(request, ENV, matterId, deps);
      if (rest === "/items" && request.method === "POST") return handleCreateAssistantItem(request, ENV, matterId, { ...deps, reader: deps.store });
      const item = /^\/items\/([^/]+)$/.exec(rest);
      if (item && request.method === "PATCH") return handleSetParentNote(request, ENV, matterId, decodeURIComponent(item[1]), deps);
    }

    if (p === "/api/case-assistant" && request.method === "POST") {
      return handleCaseAssistant(request, ENV as any, {
        ...deps,
        generate: async (params: any) => {
          this.assistantCalls++;
          const prompt = String(params?.messages?.[0]?.content?.[0]?.text ?? "");
          this.lastAssistantPrompt = prompt;
          this.assistantPrompts.push(prompt);
          if (this.assistantHold !== null) await this.assistantHold;
          return { text: (this.assistantScript ?? scriptedAssistantReply)(prompt), model: "e2e-scripted", durationMs: 1 };
        },
      });
    }

    if (p === "/api/analyze" && request.method === "POST") {
      this.analyzeCalls++;
      if (this.faults.analyze > 0) {
        this.faults.analyze--;
        return Response.json({ code: "TEMPORARY_UNAVAILABLE", error: "The AI analysis engine is temporarily busy. Your document is safe." }, { status: 503 });
      }
      const payload = (await request.json().catch(() => ({}))) as Record<string, any>;
      return Response.json(mockedAnalysisFor(String(payload.textContent ?? ""), String(payload.mode ?? "basic")));
    }

    if (p === "/api/deep-scan" && request.method === "POST") {
      // The Forensic Deep Scan path: same synthetic text, deep-mode report. Deep-scan credit accounting is not modelled here.
      this.deepCalls++;
      const payload = (await request.json().catch(() => ({}))) as Record<string, any>;
      return Response.json(mockedAnalysisFor(String(payload.documentText ?? ""), "full"));
    }

    return Response.json({ code: "E2E_NOT_MODELLED", error: "Not part of this harness" }, { status: 404 });
  }

  /** Scripted interruption: the next N sync-type writes fail with a transient error the client must recover from. */
  private async guardSync(run: () => Promise<Response>): Promise<Response> {
    if (this.faults.sync > 0) {
      this.faults.sync--;
      return Response.json({ code: "E2E_INTERRUPTED", error: "The connection dropped. Nothing was lost." }, { status: 503 });
    }
    return run();
  }
}
