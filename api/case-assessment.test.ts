/**
 * Offline tests for the case-wide Final Case Assessment route. Everything external is a fake: PostgREST
 * (in-memory tables), the object store, the credit RPC and the model. No network, no paid call.
 */
import { describe, expect, it, vi } from "vitest";
import {
  ACCOUNT_COOLDOWN_MS, ACCOUNT_DAILY_FAILURE_CAP, BREAKER_FAILURE_LIMIT, BREAKER_WINDOW_MS, GENERATION_TIMEOUT_MS, handleGetCaseAssessment,
  handleRequestCaseAssessment, PACKET_ATTEMPT_LIMIT, packetDigest, RESERVATION_TTL_MS, STALE_CLAIM_MS,
  type AssessmentEnv, type CaseAssessmentDeps, type StoredReport,
} from "../functions/api/_case-assessment";
import type { CreditRpc } from "../functions/api/_paid-credit-reservation";
import { canonicalDocumentId, freeDemoKey, freeFinalReportKey } from "../functions/api/_free-trial";
import type { ObjectStore } from "../functions/api/_case-documents";
import type { GenerateFn } from "./services/analyzerSections";
import { createCloudflareGenerateFn } from "../functions/api/_analyzer-model-adapter";
import { buildSourcePacket, type CaseDocumentText } from "../src/utils/caseWorkspace/caseSourcePacket";

const OWNER_UID = "synthetic-owner-uid";
const MATTER = "11111111-1111-4111-8111-111111111111";
const ACCOUNT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_ACCOUNT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SESSION = "22222222-2222-4222-8222-222222222222";
const ENV: AssessmentEnv = {
  ANALYZER_ENABLED: "true",
  STAGING_SUPABASE_URL: "https://synthetic-staging.test",
  STAGING_SUPABASE_SERVICE_ROLE_KEY: "synthetic-service-key",
};

const DOC_TEXT = "[Page 1]\nThe applicant states the parent missed visits in March.\n\nNo warrant was produced to the respondent.\n";
const DOCS: CaseDocumentText[] = [{ documentId: "doc-1", documentName: "Synthetic affidavit.txt", extractedText: DOC_TEXT }];

/** Model output that cites real sources and quotes one of them exactly. */
const GOOD = JSON.stringify({
  rights_concerns: [{ text: "No warrant is shown in the record.", basis: "legal_concern", sources: ["S2"] }],
  verified_facts: [{ text: "The affidavit says no warrant was produced.", basis: "verified", sources: ["S2"], quote: "No warrant was produced" }],
});

type Row = Record<string, any>;

function fakeRest(initial: { members?: Row[] } = {}) {
  const tables: Record<string, Row[]> = {
    accounts: [{ id: ACCOUNT, firebase_uid: OWNER_UID, status: "active", primary_role: "parent" }],
    navigator_matter_members: initial.members ?? [{ matter_id: MATTER, account_id: ACCOUNT, role: "OWNER" }],
    navigator_case_documents: [{
      id: "doc-1", matter_id: MATTER, account_id: ACCOUNT, filename: "Synthetic affidavit.txt",
      text_storage_path: "text/doc-1.txt", deleted_at: null, created_at: "2026-11-01T00:00:00Z",
    }],
    navigator_case_assessments: [],
    navigator_settlement_exceptions: [],
  };
  let seq = 0;
  const fetcher = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const table = url.pathname.replace("/rest/v1/", "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const rows = (tables[table] ??= []);
    const matches = (row: Row) => {
      for (const [k, v] of url.searchParams) {
        if (k === "select" || k === "order" || k === "limit") continue;
        if (k === "or") {
          const m = v.match(/status\.eq\.(\w+),and\(status\.eq\.(\w+),updated_at\.lt\.([^)]+)\)/);
          if (!m) throw new Error("fake: unsupported or=" + v);
          if (!(row.status === m[1] || (row.status === m[2] && row.updated_at < m[3]))) return false;
          continue;
        }
        if (v.startsWith("in.(")) { if (!v.slice(4, -1).split(",").includes(String(row[k]))) return false; continue; }
        if (v.startsWith("eq.")) { if (String(row[k]) !== v.slice(3)) return false; continue; }
        if (v === "is.null") { if (row[k] != null) return false; continue; }
        if (v.startsWith("lt.")) { if (!(row[k] < v.slice(3))) return false; continue; }
        if (v.startsWith("gte.")) { if (!(row[k] >= v.slice(4))) return false; continue; }
        throw new Error("fake: unsupported filter " + k + "=" + v);
      }
      return true;
    };
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (method === "GET") return json(rows.filter(matches));
    if (method === "POST") {
      const list: Row[] = Array.isArray(body) ? body : [body];
      const clash = list.some(b => table === "navigator_case_assessments" &&
        rows.some(r => r.matter_id === b.matter_id && r.packet_fingerprint === b.packet_fingerprint));
      if (clash) return json({ code: "23505" }, 409);
      if (table === "navigator_settlement_exceptions") {
        // on_conflict=assessment_id with resolution=ignore-duplicates: a repeat is silently skipped.
        const fresh = list.filter(b => !rows.some(r => r.assessment_id === b.assessment_id));
        if (fresh.length === 0) return json([], 201);
        rows.push(...fresh.map(b => ({ id: `exc-${++seq}`, ...b })));
        return json(fresh, 201);
      }
      const created = list.map(b => ({ id: `assess-${++seq}`, created_at: new Date().toISOString(), ...b }));
      rows.push(...created);
      return json(created, 201);
    }
    if (method === "PATCH") {
      const hit = rows.filter(matches);
      hit.forEach(r => Object.assign(r, body));
      return json(hit);
    }
    return json({ code: "405" }, 405);
  });
  return { fetcher, tables };
}

function fakeStore(files: Record<string, string>): ObjectStore {
  return {
    put: async () => undefined,
    get: async (path: string) => (files[path] === undefined ? null : new Response(files[path])),
    remove: async () => undefined,
  } as unknown as ObjectStore;
}

/** An in-memory free-scan ledger: one row per (key, request), counted against p_limit, like free_reserve_scan. */
function freeLedger() {
  const books = new Map<string, Map<string, { status: "reserved" | "consumed"; id: string }>>();
  const book = (key: string) => { if (!books.has(key)) books.set(key, new Map()); return books.get(key)!; };
  const handle = (name: string, a: Record<string, any>) => {
    const b = book(a.p_uid);
    const entry = b.get(a.p_request);
    if (name === "free_reserve_scan") {
      if (entry) return { status: entry.status === "consumed" ? "consumed" : "joined", reservation_id: null };
      if (b.size >= a.p_limit) return { status: "limit", reservation_id: null };
      const id = `free_res_${a.p_uid}_${crypto.randomUUID().replace(/-/g, "")}`;
      b.set(a.p_request, { status: "reserved", id });
      return { status: "reserved", reservation_id: id, used: b.size };
    }
    if (name === "free_finalize_scan") {
      if (!entry) return { status: "missing" };
      entry.status = "consumed";
      return { status: "consumed" };
    }
    if (entry?.status === "reserved" && entry.id === a.p_reservation_id) { b.delete(a.p_request); return { status: "released" }; }
    return { status: "noop" };
  };
  const seed = (key: string, request: string) => book(key).set(request, { status: "consumed", id: "seeded" });
  return { handle, books, book, seed };
}

function fakeRpc(
  reserve: Record<string, unknown> = { status: "reserved", reservation_id: "res-1" },
  opts: { finalize?: Record<string, unknown>[]; release?: Record<string, unknown> } = {},
) {
  const calls: string[] = [];
  const finalize = [...(opts.finalize ?? [])];
  const free = freeLedger();
  const rpc = vi.fn(async (name: string, args: Record<string, unknown> = {}) => {
    if (name.startsWith("free_")) {
      if (!String(args.p_uid).startsWith("plat:") && !String(args.p_uid).startsWith("fip:") && !String(args.p_uid).startsWith("fim:")) calls.push(name);
      return free.handle(name, args);
    }
    calls.push(name);
    if (name === "paid_reserve_credit") return reserve;
    if (name === "paid_finalize_credit") return finalize.length ? finalize.shift()! : { status: "consumed" };
    if (name === "paid_release_credit") return opts.release ?? { status: "released" };
    throw new Error("unexpected rpc " + name);
  });
  return { rpc, calls, free };
}

function setup(o: {
  tier?: string; reserve?: Record<string, unknown>; generate?: () => Promise<unknown>;
  members?: Row[]; auth?: "verified" | "denied"; paid?: "verified" | "unavailable";
  finalize?: Record<string, unknown>[]; release?: Record<string, unknown>; emailVerified?: boolean;
} = {}) {
  const rest = fakeRest({ members: o.members });
  const { rpc, calls, free } = fakeRpc(o.reserve, { finalize: o.finalize, release: o.release });
  const generate = vi.fn(o.generate ?? (async () => ({ text: GOOD, model: "test", durationMs: 1 })));
  const deps: CaseAssessmentDeps = {
    fetcher: rest.fetcher as unknown as typeof fetch,
    authenticate: async () => (o.auth === "denied"
      ? { status: "denied" as const }
      : { status: "verified" as const, uid: OWNER_UID, email: "owner@example.test", emailVerified: o.emailVerified ?? true }),
    readPaidSession: async () => (o.paid === "unavailable"
      ? { status: "unavailable" as const }
      : { status: "verified" as const, session: {
          sessionId: SESSION, ownerUid: OWNER_UID, tier: o.tier ?? "Pro",
          issuedAt: new Date(Date.now() - 3_600_000).toISOString(), expiresAt: null,
        } }),
    store: fakeStore({ "text/doc-1.txt": DOC_TEXT }),
    rpc: rpc as unknown as CreditRpc,
    generate: generate as unknown as GenerateFn,
  };
  return { deps, rest, calls, generate, rpc, free };
}

function req(body: unknown = { requestId: "req-00000001" }, session: string | null = SESSION) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (session) headers["X-PS-Session"] = session;
  return new Request(`https://navigator.test/api/workspace/cases/${MATTER}/assessment`, {
    method: "POST", headers, body: JSON.stringify(body),
  });
}

describe("case assessment route", () => {
  it("builds a validated report from the case's own documents and settles the credit", async () => {
    const s = setup();
    const res = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.reused).toBe(false);
    expect(body.parent.pointCount).toBe(2);
    expect(body.professional.flatMap((c: any) => c.entries)).toHaveLength(2);
    expect(s.calls).toEqual(["paid_reserve_credit", "paid_finalize_credit"]);
    expect(s.generate).toHaveBeenCalledTimes(1);
    const sent = (s.generate.mock.calls as unknown as any[][])[0][0];
    expect(sent.system).toContain("Use ONLY the numbered sources");
    expect(sent.messages[0].content[0].text).toContain("[S2] Synthetic affidavit.txt, page 1, paragraph 2");
    expect(s.rest.tables.navigator_case_assessments[0].status).toBe("completed");
  });

  it("returns the same finished report for the same source set without a new charge", async () => {
    const s = setup();
    await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    const again = await handleRequestCaseAssessment(req({ requestId: "req-00000002" }), ENV, MATTER, s.deps);
    const body = await again.json();
    expect(body.reused).toBe(true);
    expect(s.calls).toEqual(["paid_reserve_credit", "paid_finalize_credit"]);
    expect(s.generate).toHaveBeenCalledTimes(1);
  });

  it("treats a request that is not from a Pro session as the free demonstration, and never touches paid credit", async () => {
    const s = setup({ tier: "Basic" });
    const res = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("FREE_DEMO_NOT_STARTED");
    expect(s.calls.filter(c => c.startsWith("paid_"))).toEqual([]);
    expect(s.generate).not.toHaveBeenCalled();
  });

  it("refuses when the caller does not own the case, and reveals nothing about it", async () => {
    const s = setup({ members: [{ matter_id: MATTER, account_id: OTHER_ACCOUNT, role: "OWNER" }] });
    const res = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(res.status).toBe(404);
    expect(s.calls).toEqual([]);
    expect(s.generate).not.toHaveBeenCalled();
  });

  it("refuses a case with no document that has readable text", async () => {
    const s = setup();
    s.rest.tables.navigator_case_documents[0].text_storage_path = null;
    const res = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(res.status).toBe(422);
    expect(s.calls).toEqual([]);
    expect(s.generate).not.toHaveBeenCalled();
  });

  it("releases the credit and marks the attempt failed when the model output is not JSON", async () => {
    const s = setup({ generate: async () => ({ text: "not json", model: "test", durationMs: 1 }) });
    const res = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(res.status).toBe(502);
    expect(s.calls).toEqual(["paid_reserve_credit", "paid_release_credit"]);
    expect(s.rest.tables.navigator_case_assessments[0].status).toBe("failed");
  });

  it("releases the credit when the model cites a source the packet does not contain", async () => {
    const bad = JSON.stringify({ rights_concerns: [{ text: "Invented.", basis: "allegation", sources: ["S99"] }] });
    const s = setup({ generate: async () => ({ text: bad, model: "test", durationMs: 1 }) });
    const res = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(res.status).toBe(502);
    expect(s.calls).toEqual(["paid_reserve_credit", "paid_release_credit"]);
  });

  it("refuses at the allowance limit without calling the model", async () => {
    const s = setup({ reserve: { status: "limit" } });
    const res = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(res.status).toBe(402);
    expect(s.calls).toEqual(["paid_reserve_credit"]);
    expect(s.generate).not.toHaveBeenCalled();
    expect(s.rest.tables.navigator_case_assessments[0].status).toBe("failed");
  });

  it("releases the credit when generation throws", async () => {
    const s = setup({ generate: async () => { throw new Error("upstream down"); } });
    const res = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(res.status).toBe(503);
    expect(s.calls).toEqual(["paid_reserve_credit", "paid_release_credit"]);
    expect(s.rest.tables.navigator_case_assessments[0].status).toBe("failed");
  });

  it("lets a retry succeed after a failure, reusing the same row", async () => {
    const s = setup({ generate: async () => { throw new Error("transient"); } });
    await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    s.generate.mockImplementation(async () => ({ text: GOOD, model: "test", durationMs: 1 }));
    const retry = await handleRequestCaseAssessment(req({ requestId: "req-00000003" }), ENV, MATTER, s.deps);
    expect(retry.status).toBe(200);
    expect(s.rest.tables.navigator_case_assessments).toHaveLength(1);
    expect(s.rest.tables.navigator_case_assessments[0].status).toBe("completed");
  });

  it("refuses a second request while the first is still running, without a second charge", async () => {
    const s = setup();
    const digest = await packetDigest(buildSourcePacket(DOCS));
    s.rest.tables.navigator_case_assessments.push({
      id: "assess-live", matter_id: MATTER, account_id: ACCOUNT, packet_fingerprint: digest, status: "running",
      report: null, updated_at: new Date().toISOString(), request_id: "req-live", session_id: SESSION, reservation_id: "res-live",
    });
    const res = await handleRequestCaseAssessment(req({ requestId: "req-00000004" }), ENV, MATTER, s.deps);
    expect(res.status).toBe(409);
    expect(s.calls).toEqual([]);
  });

  it("reclaims a running claim that has gone stale", async () => {
    const s = setup();
    const digest = await packetDigest(buildSourcePacket(DOCS));
    s.rest.tables.navigator_case_assessments.push({
      id: "assess-stale", matter_id: MATTER, account_id: ACCOUNT, packet_fingerprint: digest, status: "running",
      report: null, updated_at: new Date(Date.now() - STALE_CLAIM_MS - 60_000).toISOString(), request_id: "req-old", session_id: SESSION, reservation_id: null,
    });
    const res = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(res.status).toBe(200);
    expect(s.rest.tables.navigator_case_assessments).toHaveLength(1);
  });

  it("settles a saved but unfinalized report without regenerating it", async () => {
    const s = setup();
    const digest = await packetDigest(buildSourcePacket(DOCS));
    const report: StoredReport = {
      matterId: MATTER, createdAt: new Date().toISOString(), sections: JSON.parse(GOOD),
      packet: buildSourcePacket(DOCS), documentsWithoutText: [],
    };
    s.rest.tables.navigator_case_assessments.push({
      id: "assess-saved", matter_id: MATTER, account_id: ACCOUNT, packet_fingerprint: digest, status: "generated",
      report, updated_at: new Date().toISOString(), request_id: "req-saved", session_id: SESSION, reservation_id: "res-saved",
    });
    const res = await handleRequestCaseAssessment(req({ requestId: "req-00000005" }), ENV, MATTER, s.deps);
    expect(res.status).toBe(200);
    expect((await res.json()).reused).toBe(true);
    expect(s.calls).toEqual(["paid_finalize_credit"]);
    expect(s.generate).not.toHaveBeenCalled();
  });

  it("refuses when analysis is switched off, and when there is no signed-in user", async () => {
    const s = setup();
    expect((await handleRequestCaseAssessment(req(), { ...ENV, ANALYZER_ENABLED: "false" }, MATTER, s.deps)).status).toBe(503);
    const denied = setup({ auth: "denied" });
    expect((await handleRequestCaseAssessment(req(), ENV, MATTER, denied.deps)).status).toBe(401);
    expect(denied.calls).toEqual([]);
  });

  it("without a session header, offers only the free demonstration and never touches paid credit", async () => {
    const s = setup();
    const res = await handleRequestCaseAssessment(req({ requestId: "req-00000006" }, null), ENV, MATTER, s.deps);
    expect(res.status).toBe(403);
    expect(s.calls.filter(c => c.startsWith("paid_"))).toEqual([]);
    expect(s.generate).not.toHaveBeenCalled();
  });

  it("returns no report from GET until one has completed", async () => {
    const s = setup();
    const none = await handleGetCaseAssessment(new Request(`https://navigator.test/api/workspace/cases/${MATTER}/assessment`), ENV, MATTER, s.deps);
    expect(await none.json()).toEqual({ report: null });
    await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    const got = await handleGetCaseAssessment(new Request(`https://navigator.test/api/workspace/cases/${MATTER}/assessment`), ENV, MATTER, s.deps);
    const body = await got.json();
    expect(body.reused).toBe(true);
    expect(body.parent.pointCount).toBe(2);
  });
});

function getReq() {
  return new Request(`https://navigator.test/api/workspace/cases/${MATTER}/assessment`);
}

async function seedGenerated(s: ReturnType<typeof setup>, rowOver: Record<string, unknown> = {}) {
  const digest = await packetDigest(buildSourcePacket(DOCS));
  const report: StoredReport = {
    matterId: MATTER, createdAt: new Date().toISOString(), sections: JSON.parse(GOOD),
    packet: buildSourcePacket(DOCS), documentsWithoutText: [],
  };
  s.rest.tables.navigator_case_assessments.push({
    id: "assess-gen", matter_id: MATTER, account_id: ACCOUNT, packet_fingerprint: digest, status: "generated",
    report, updated_at: new Date().toISOString(), request_id: "req-gen", session_id: SESSION, reservation_id: "res-gen", ...rowOver,
  });
}

describe("settlement reconciliation for saved reports", () => {
  it("a report whose settlement failed is delivered at once, settled once on the next read, and never regenerated", async () => {
    const s = setup({ finalize: [{ status: "unavailable" }] });
    const first = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.pendingSettlement).toBe(true);
    expect(firstBody.parent.pointCount).toBe(2);
    expect(s.rest.tables.navigator_case_assessments[0].status).toBe("generated");
    expect(s.rest.tables.navigator_settlement_exceptions).toEqual([
      expect.objectContaining({ reason: "settlement-unavailable", assessment_id: s.rest.tables.navigator_case_assessments[0].id }),
    ]);

    const read = await handleGetCaseAssessment(getReq(), ENV, MATTER, s.deps);
    const body = await read.json();
    expect(body.pendingSettlement).toBe(false);
    expect(body.parent.pointCount).toBe(2);
    expect(s.rest.tables.navigator_case_assessments[0].status).toBe("completed");
    expect(s.rest.tables.navigator_settlement_exceptions).toHaveLength(1);

    const again = await handleRequestCaseAssessment(req({ requestId: "req-00000009" }), ENV, MATTER, s.deps);
    expect((await again.json()).reused).toBe(true);
    expect(s.generate).toHaveBeenCalledTimes(1);
    expect(s.calls).toEqual(["paid_reserve_credit", "paid_finalize_credit", "paid_finalize_credit"]);
  });

  it("a read while the ledger still cannot answer shows the saved report, marked pending, and leaves it saved", async () => {
    const s = setup({ finalize: [{ status: "unavailable" }, { status: "unavailable" }] });
    await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    const read = await handleGetCaseAssessment(getReq(), ENV, MATTER, s.deps);
    const body = await read.json();
    expect(body.pendingSettlement).toBe(true);
    expect(body.parent.pointCount).toBe(2);
    expect(s.rest.tables.navigator_case_assessments[0].status).toBe("generated");
    const retry = await handleRequestCaseAssessment(req({ requestId: "req-00000010" }), ENV, MATTER, s.deps);
    expect(retry.status).toBe(200);
    expect(s.generate).toHaveBeenCalledTimes(1);
  });

  it("a released reservation still delivers the saved report, records one exception, and charges nothing", async () => {
    const s = setup({ finalize: [{ status: "released" }] });
    const res = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(res.status).toBe(200);
    expect((await res.json()).reused).toBe(false);
    expect(s.rest.tables.navigator_case_assessments[0].status).toBe("completed");
    expect(s.rest.tables.navigator_settlement_exceptions).toEqual([expect.objectContaining({ reason: "reservation-released" })]);
    expect(s.calls).toEqual(["paid_reserve_credit", "paid_finalize_credit"]);
  });

  it("a missing reservation is delivered and recorded as an exception, once", async () => {
    const s = setup({ finalize: [{ status: "missing" }] });
    const res = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(res.status).toBe(200);
    expect((await res.json()).pendingSettlement).toBe(false);
    await handleGetCaseAssessment(getReq(), ENV, MATTER, s.deps);
    expect(s.rest.tables.navigator_settlement_exceptions).toEqual([expect.objectContaining({ reason: "reservation-missing" })]);
  });

  it("repeated missing reservations pause the account before any reservation, so exceptions cannot be used for repeated reports", async () => {
    const s = setup();
    const now = new Date().toISOString();
    for (let i = 0; i < 2; i++) {
      s.rest.tables.navigator_settlement_exceptions.push({ id: `old-${i}`, account_id: ACCOUNT, matter_id: MATTER, assessment_id: `old-a-${i}`, reason: "reservation-missing", recorded_at: now });
    }
    const res = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("SETTLEMENT_REVIEW_REQUIRED");
    expect(s.rpc).not.toHaveBeenCalled();
    expect(s.generate).not.toHaveBeenCalled();
    expect(s.rest.tables.navigator_case_assessments).toHaveLength(0);
  });

  it("exceptions caused by Navigator's own ledger or latency never pause the customer", async () => {
    const s = setup();
    const now = new Date().toISOString();
    s.rest.tables.navigator_settlement_exceptions.push(
      { id: "u-1", account_id: ACCOUNT, matter_id: MATTER, assessment_id: "u-a-1", reason: "settlement-unavailable", recorded_at: now },
      { id: "u-2", account_id: ACCOUNT, matter_id: MATTER, assessment_id: "u-a-2", reason: "reservation-released", recorded_at: now },
      { id: "u-3", account_id: ACCOUNT, matter_id: MATTER, assessment_id: "u-a-3", reason: "reservation-released", recorded_at: now },
    );
    const res = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(res.status).toBe(200);
    expect(s.calls).toContain("paid_reserve_credit");
  });

  it("exceptions older than the window do not count against the account", async () => {
    const s = setup();
    const old = new Date(Date.now() - 31 * 24 * 60 * 60_000).toISOString();
    for (let i = 0; i < 2; i++) {
      s.rest.tables.navigator_settlement_exceptions.push({ id: `stale-${i}`, account_id: ACCOUNT, matter_id: MATTER, assessment_id: `stale-a-${i}`, reason: "reservation-missing", recorded_at: old });
    }
    const res = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(res.status).toBe(200);
  });

  it("another account's exceptions do not pause this account", async () => {
    const s = setup();
    const now = new Date().toISOString();
    for (let i = 0; i < 2; i++) {
      s.rest.tables.navigator_settlement_exceptions.push({ id: `other-${i}`, account_id: OTHER_ACCOUNT, matter_id: MATTER, assessment_id: `other-a-${i}`, reason: "reservation-released", recorded_at: now });
    }
    expect((await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps)).status).toBe(200);
  });

  it("simultaneous reads while the ledger cannot answer record one exception and settle nothing twice", async () => {
    const s = setup({ finalize: [{ status: "unavailable" }, { status: "unavailable" }, { status: "unavailable" }] });
    await seedGenerated(s);
    const [a, b] = await Promise.all([
      handleGetCaseAssessment(getReq(), ENV, MATTER, s.deps),
      handleGetCaseAssessment(getReq(), ENV, MATTER, s.deps),
    ]);
    expect((await a.json()).pendingSettlement).toBe(true);
    expect((await b.json()).pendingSettlement).toBe(true);
    expect(s.rest.tables.navigator_settlement_exceptions).toHaveLength(1);
    expect(s.rest.tables.navigator_case_assessments[0].status).toBe("generated");
  });

  it("simultaneous reads of one saved report settle it once and both return it", async () => {
    const s = setup();
    await seedGenerated(s);
    const [a, b] = await Promise.all([
      handleGetCaseAssessment(getReq(), ENV, MATTER, s.deps),
      handleGetCaseAssessment(getReq(), ENV, MATTER, s.deps),
    ]);
    expect((await a.json()).parent.pointCount).toBe(2);
    expect((await b.json()).parent.pointCount).toBe(2);
    expect(s.rest.tables.navigator_case_assessments.filter(r => r.status === "completed")).toHaveLength(1);
    expect(s.generate).not.toHaveBeenCalled();
  });

  it("a stale claim that still holds a reservation releases it before reserving again", async () => {
    const s = setup();
    const digest = await packetDigest(buildSourcePacket(DOCS));
    s.rest.tables.navigator_case_assessments.push({
      id: "assess-stale-res", matter_id: MATTER, account_id: ACCOUNT, packet_fingerprint: digest, status: "running",
      report: null, updated_at: new Date(Date.now() - STALE_CLAIM_MS - 60_000).toISOString(), request_id: "req-old", session_id: SESSION, reservation_id: "res-old",
    });
    const res = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(res.status).toBe(200);
    expect(s.calls.slice(0, 2)).toEqual(["paid_release_credit", "paid_reserve_credit"]);
    const release = (s.rpc.mock.calls as unknown as any[][]).find(c => c[0] === "paid_release_credit")!;
    expect(release[1]).toMatchObject({ p_reservation_id: "res-old", p_request: "req-old" });
  });

  it("when the earlier reservation cannot be released, the stale claim is not reclaimed and nothing is reserved again", async () => {
    const s = setup({ release: { status: "unavailable" } });
    const digest = await packetDigest(buildSourcePacket(DOCS));
    s.rest.tables.navigator_case_assessments.push({
      id: "assess-stale-held", matter_id: MATTER, account_id: ACCOUNT, packet_fingerprint: digest, status: "running",
      report: null, updated_at: new Date(Date.now() - STALE_CLAIM_MS - 60_000).toISOString(), request_id: "req-old", session_id: SESSION, reservation_id: "res-old",
    });
    const res = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(res.status).toBe(503);
    expect(s.calls).toEqual(["paid_release_credit"]);
    expect(s.generate).not.toHaveBeenCalled();
    expect(s.rest.tables.navigator_case_assessments[0]).toMatchObject({ status: "running", reservation_id: "res-old" });
  });
});

const BAD_OUTPUT = { text: "not json", model: "test", durationMs: 1 };

function seedFailed(s: ReturnType<typeof setup>, n: number, cls: "model-output" | "upstream", o: { account?: string; ageMs?: number; attempts?: number } = {}) {
  for (let i = 0; i < n; i++) {
    s.rest.tables.navigator_case_assessments.push({
      id: `seed-${cls}-${i}-${o.account ?? ACCOUNT}`, matter_id: MATTER, account_id: o.account ?? ACCOUNT,
      packet_fingerprint: `${String(i).padStart(2, "0")}`.repeat(32), status: "failed", report: null,
      failure_class: cls, failure_code: "INVALID_ASSESSMENT", attempts: o.attempts ?? 1,
      updated_at: new Date(Date.now() - (o.ageMs ?? 60_000)).toISOString(), request_id: `req-seed-${i}`, session_id: SESSION, reservation_id: null,
    });
  }
}

describe("cost controls for model calls", () => {
  it("keeps the reservation lifetime far above the generation timeout", () => {
    expect(GENERATION_TIMEOUT_MS * 2).toBeLessThanOrEqual(RESERVATION_TTL_MS);
  });

  it("reproduces the isolated-staging failure with the real model adapter: no usable key or a provider rejection both release the credit", async () => {
    const providerCalls: string[] = [];
    const provider = (status: number) => (async (input: unknown) => {
      providerCalls.push(String(input));
      return new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }), { status, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    for (const [key, status, expectedProviderCalls] of [["", 401, 0], ["sk-ant-synthetic-key-for-tests-only-000000", 401, 1]] as const) {
      providerCalls.length = 0;
      const s = setup();
      s.deps.generate = createCloudflareGenerateFn({ ANTHROPIC_API_KEY: key } as never, provider(status));
      const res = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: "ASSESSMENT_UNAVAILABLE", retryable: true });
      expect(providerCalls).toHaveLength(expectedProviderCalls);
      expect(s.calls).toEqual(["paid_reserve_credit", "paid_release_credit"]);
      expect(s.rest.tables.navigator_case_assessments[0]).toMatchObject({ status: "failed", report: null, failure_class: "upstream", failure_code: "ASSESSMENT_UNAVAILABLE" });
    }
  });

  it("records what kind of failure it was, so the controls can tell them apart", async () => {
    const invalid = setup({ generate: async () => BAD_OUTPUT });
    await handleRequestCaseAssessment(req(), ENV, MATTER, invalid.deps);
    expect(invalid.rest.tables.navigator_case_assessments[0]).toMatchObject({ status: "failed", failure_class: "model-output", failure_code: "INVALID_ASSESSMENT" });

    const down = setup({ generate: async () => { throw new Error("timeout"); } });
    await handleRequestCaseAssessment(req(), ENV, MATTER, down.deps);
    expect(down.rest.tables.navigator_case_assessments[0]).toMatchObject({ status: "failed", failure_class: "upstream" });
  });

  it("does not classify a failure that happened before any model call, and still releases the credit", async () => {
    const s = setup({ reserve: { status: "limit" } });
    await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(s.rest.tables.navigator_case_assessments[0].failure_class).toBeNull();
    expect(s.calls).toEqual(["paid_reserve_credit"]);
  });

  it("does not count refusals before a model call toward the source set's retry limit", async () => {
    const s = setup({ reserve: { status: "limit" } });
    for (let i = 0; i < PACKET_ATTEMPT_LIMIT; i++) {
      expect((await handleRequestCaseAssessment(req({ requestId: `req-refused-${i}00` }), ENV, MATTER, s.deps)).status).toBe(402);
    }
    expect(s.rest.tables.navigator_case_assessments[0].attempts).toBe(0);
  });

  it("stops retrying a source set that failed its checks the limit number of times, before any charge", async () => {
    const s = setup({ generate: async () => BAD_OUTPUT });
    for (let i = 0; i < PACKET_ATTEMPT_LIMIT; i++) {
      const res = await handleRequestCaseAssessment(req({ requestId: `req-attempt-${i}00` }), ENV, MATTER, s.deps);
      expect(res.status).toBe(502);
    }
    const calls = s.generate.mock.calls.length;
    const blocked = await handleRequestCaseAssessment(req({ requestId: "req-attempt-final" }), ENV, MATTER, s.deps);
    expect(blocked.status).toBe(422);
    expect((await blocked.json()).code).toBe("ASSESSMENT_RETRY_LIMIT");
    expect(s.generate.mock.calls.length).toBe(calls);
    expect(s.rest.tables.navigator_case_assessments[0].attempts).toBe(PACKET_ATTEMPT_LIMIT);
  });

  it("pauses an account after repeated model-output failures on its cases, with a Retry-After", async () => {
    const s = setup();
    seedFailed(s, 3, "model-output", { ageMs: 60_000 });
    const res = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.code).toBe("ASSESSMENT_COOLDOWN");
    expect(body.retryAfterSeconds).toBeGreaterThan(0);
    expect(Number(res.headers.get("Retry-After"))).toBeCloseTo((ACCOUNT_COOLDOWN_MS - 60_000) / 1000, -2);
    expect(s.calls).toEqual([]);
    expect(s.generate).not.toHaveBeenCalled();
  });

  it("the cooldown ends once the newest failure is old enough", async () => {
    const s = setup();
    seedFailed(s, 3, "model-output", { ageMs: ACCOUNT_COOLDOWN_MS + 60_000 });
    expect((await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps)).status).toBe(200);
  });

  it("a daily cap stops a failing account at a fixed number of model calls, however often it retries", async () => {
    const s = setup();
    // Aged past the breaker window, so the per-account cap (not the system breaker) is what answers.
    seedFailed(s, ACCOUNT_DAILY_FAILURE_CAP, "model-output", { ageMs: 3 * 60 * 60_000 });
    const res = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(res.status).toBe(429);
    expect((await res.json()).retryAfterSeconds).toBeGreaterThan(70_000);
    expect(s.generate).not.toHaveBeenCalled();
  });

  it("a release that cannot be confirmed leaves the attempt running with its reservation, not failed", async () => {
    const s = setup({ generate: async () => { throw new Error("timeout"); }, release: { status: "unavailable" } });
    const res = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(res.status).toBe(503);
    expect(s.rest.tables.navigator_case_assessments[0]).toMatchObject({ status: "running", reservation_id: "res-1" });
  });

  it("a fault while checking the model's answer is counted as a model-output failure", async () => {
    const s = setup({ generate: async () => ({ text: "null", model: "test", durationMs: 1 }) });
    await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(s.rest.tables.navigator_case_assessments[0]).toMatchObject({ status: "failed", failure_class: "model-output" });
  });

  it("upstream failures never count against the customer's account", async () => {
    const s = setup();
    seedFailed(s, 3, "upstream", { ageMs: 60_000 });
    expect((await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps)).status).toBe(200);
  });

  it("other accounts' failures do not pause this account", async () => {
    const s = setup();
    seedFailed(s, 3, "model-output", { account: OTHER_ACCOUNT, ageMs: 60_000 });
    expect((await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps)).status).toBe(200);
  });

  it("a system-wide breaker stops new model calls for everyone during an upstream outage, and charges nothing", async () => {
    const s = setup();
    seedFailed(s, BREAKER_FAILURE_LIMIT, "upstream", { account: OTHER_ACCOUNT, ageMs: 60_000 });
    const res = await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("ASSESSMENT_TEMPORARILY_UNAVAILABLE");
    expect(res.headers.get("Retry-After")).toBe("300");
    expect(s.calls).toEqual([]);
    expect(s.generate).not.toHaveBeenCalled();
  });

  it("the breaker closes after its window, and failures outside the window do not count", async () => {
    const s = setup();
    seedFailed(s, BREAKER_FAILURE_LIMIT, "model-output", { account: OTHER_ACCOUNT, ageMs: BREAKER_WINDOW_MS + 60_000 });
    expect((await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps)).status).toBe(200);
  });

  it("saved reports stay readable while the breaker is open", async () => {
    const s = setup();
    await seedGenerated(s);
    seedFailed(s, BREAKER_FAILURE_LIMIT, "upstream", { account: OTHER_ACCOUNT, ageMs: 60_000 });
    const got = await handleGetCaseAssessment(getReq(), ENV, MATTER, s.deps);
    expect(got.status).toBe(200);
    expect((await got.json()).parent.pointCount).toBe(2);
  });

  it("a failed attempt that is retried after an upstream outage succeeds, with one charge", async () => {
    const s = setup({ generate: async () => { throw new Error("timeout"); } });
    await handleRequestCaseAssessment(req(), ENV, MATTER, s.deps);
    s.generate.mockImplementation(async () => ({ text: GOOD, model: "test", durationMs: 1 }));
    const ok = await handleRequestCaseAssessment(req({ requestId: "req-recovered-1" }), ENV, MATTER, s.deps);
    expect(ok.status).toBe(200);
    expect(s.calls.filter(c => c === "paid_finalize_credit")).toHaveLength(1);
    expect(s.calls.filter(c => c === "paid_reserve_credit")).toHaveLength(2);
  });
});

describe("assessment from selected Binder files", () => {
  const KEY = "7d".repeat(32);
  const ALT_KEY = "a1".repeat(32);
  const browser = { ...ENV, CASE_ASSESSMENT_BROWSER_ENABLED: "true", CASE_ASSESSMENT_BROWSER_RETENTION_CONFIRMED: "true" };
  const FILES = [
    { name: "A fictional affidavit.txt", text: "[Page 2]\nWorker notes the March visit was missed." },
    { name: "B fictional visit log.txt", text: "[Page 4]\nSign-in records that the March visit was attended." },
  ];
  const both = JSON.stringify({ contradictions: [{ text: "The accounts disagree about the March visit.", basis: "disputed", sources: ["S1", "S2"] }] });
  const reportFn = async () => ({ text: both, model: "test", durationMs: 1 });
  const recoveryHeader = "X-Case-Assessment-Recovery";
  function send(files = FILES, opts: { consent?: boolean; key?: string; id?: string } = {}) {
    const request = req({ requestId: opts.id ?? "req-binder-1", shareBrowserText: opts.consent ?? true, browserDocuments: files });
    request.headers.set(recoveryHeader, opts.key ?? KEY);
    return request;
  }
  function get(key = KEY) {
    return new Request("https://navigator.test", { headers: { [recoveryHeader]: key } });
  }
  function withRecovery(s: ReturnType<typeof setup>) {
    const stored = new Map<string, Uint8Array>();
    const fallback = s.deps.fetcher!;
    s.deps.fetcher = vi.fn(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (!path.startsWith("/storage/v1/")) return fallback(input, init);
      expect(init?.redirect).toBe("manual");
      const name = path.split("/").at(-1)!;
      expect(name).toMatch(/^caseassess_[0-9a-f]{32}\.json$/);
      if (init?.method === "POST") {
        expect(stored.has(name)).toBe(false);
        expect(new Headers(init.headers).get("x-upsert")).toBe("false");
        stored.set(name, init.body as Uint8Array);
        return new Response(null, { status: 201 });
      }
      const blob = stored.get(name);
      return new Response(blob?.slice(), { status: blob ? 200 : 404 });
    });
    return stored;
  }

  it("combines both source files, persists only encrypted recovery, and reopens or retries without a new charge", async () => {
    const s = setup({ generate: reportFn });
    const storage = withRecovery(s);
    const first = await handleRequestCaseAssessment(send(), browser, MATTER, s.deps);
    expect(first.status).toBe(200);
    const view = await first.json();
    expect(view.professional[0].entries[0].sources.map((source: any) => source.reference))
      .toEqual(["A fictional affidavit.txt, page 2, paragraph 1", "B fictional visit log.txt, page 4, paragraph 1"]);
    const saved = s.rest.tables.navigator_case_assessments[0];
    expect(saved.status).toBe("completed");
    expect(Object.keys(saved.report).sort()).toEqual(["expiresAt", "kind", "objectId"]);
    expect(storage.size).toBe(1);
    for (const value of [...FILES.map(file => file.text), KEY, view.professional[0].entries[0].text]) {
      expect(JSON.stringify(saved)).not.toContain(value);
      expect(new TextDecoder().decode([...storage.values()][0])).not.toContain(value);
    }
    expect(s.rest.fetcher.mock.calls.some(([url]) => /navigator_case_documents/.test(String(url)))).toBe(false);
    const retry = await handleRequestCaseAssessment(send([...FILES].reverse(), { id: "req-binder-2" }), browser, MATTER, s.deps);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ reused: true, parent: view.parent });
    const restore = await handleGetCaseAssessment(get(), browser, MATTER, s.deps);
    expect(await restore.json()).toMatchObject({ reused: true, parent: view.parent });
    const wrongKey = await handleGetCaseAssessment(get(ALT_KEY), browser, MATTER, s.deps);
    expect(wrongKey.status).toBe(410);
    saved.report.expiresAt = Date.now() - 1000;
    const expired = await handleRequestCaseAssessment(send(), browser, MATTER, s.deps);
    expect(expired.status).toBe(410);
    expect(s.generate).toHaveBeenCalledTimes(1);
    expect(s.calls).toEqual(["paid_reserve_credit", "paid_finalize_credit"]);
  });

  it("refuses a model reply that omitted either file and cancels the reservation", async () => {
    const s = setup({ generate: async () => ({ text: JSON.stringify({ allegations: [
      { text: "A visit was reportedly missed.", basis: "allegation", sources: ["S1"] },
    ] }) }) });
    const storage = withRecovery(s);
    const result = await handleRequestCaseAssessment(send(), browser, MATTER, s.deps);
    expect(result.status).toBe(502);
    expect(await result.json()).toMatchObject({ code: "INVALID_ASSESSMENT" });
    expect(s.calls).toEqual(["paid_reserve_credit", "paid_release_credit"]);
    expect(storage.size).toBe(0);
  });

  it("requires retention gates, consent, a valid recovery key and authenticated case ownership", async () => {
    const s = setup({ generate: reportFn });
    expect((await handleRequestCaseAssessment(send(), ENV, MATTER, s.deps)).status).toBe(503);
    expect((await handleRequestCaseAssessment(send(FILES, { consent: false }), browser, MATTER, s.deps)).status).toBe(400);
    expect((await handleRequestCaseAssessment(send(FILES, { key: "bad" }), browser, MATTER, s.deps)).status).toBe(400);
    expect((await handleRequestCaseAssessment(send([]), browser, MATTER, s.deps)).status).toBe(400);
    expect((await handleRequestCaseAssessment(send([{ name: FILES[0].name, text: "q".repeat(250_001) }]), browser, MATTER, s.deps)).status).toBe(413);
    const noOwner = setup({ members: [] });
    expect((await handleRequestCaseAssessment(send(), browser, MATTER, noOwner.deps)).status).toBe(404);
    expect(s.calls).toEqual([]);
    expect(noOwner.calls).toEqual([]);
  });

  it("releases the charge if encrypted recovery could not be stored", async () => {
    const s = setup({ generate: reportFn });
    const fallback = s.deps.fetcher!;
    s.deps.fetcher = async (input, init) => String(input).includes("/storage/v1/") ? new Response(null, { status: 503 }) : fallback(input, init);
    const result = await handleRequestCaseAssessment(send(), browser, MATTER, s.deps);
    expect(result.status).toBe(503);
    expect(s.calls).toEqual(["paid_reserve_credit", "paid_release_credit"]);
    expect(s.rest.tables.navigator_case_assessments[0].report).toBeNull();
  });
});

describe("free demonstration: single-document Final Report", () => {
  const EMAIL = "owner@example.test";
  const bindDemo = async (s: ReturnType<typeof setup>, text = DOC_TEXT) =>
    s.free.seed(await freeDemoKey(EMAIL), `doc_${await canonicalDocumentId(text)}`);
  const finalBook = async (s: ReturnType<typeof setup>) => [...s.free.book(await freeFinalReportKey(EMAIL)).values()];
  const addSecondDocument = (s: ReturnType<typeof setup>) => {
    s.rest.tables.navigator_case_documents.push({
      id: "doc-2", matter_id: MATTER, account_id: ACCOUNT, filename: "Synthetic notes.txt",
      text_storage_path: "text/doc-2.txt", deleted_at: null, created_at: "2026-11-02T00:00:00Z",
    });
    s.deps.store = fakeStore({ "text/doc-1.txt": DOC_TEXT, "text/doc-2.txt": "[Page 1]\nA second synthetic document.\n" });
  };

  it("a new customer gets one Final Report of the demonstration document, with no paid credit", async () => {
    const s = setup();
    await bindDemo(s);
    const res = await handleRequestCaseAssessment(req({ requestId: "req-free-0001" }, null), ENV, MATTER, s.deps);
    expect(res.status).toBe(200);
    expect((await res.json()).reused).toBe(false);
    expect(s.calls.filter(c => c.startsWith("paid_"))).toEqual([]);
    expect(await finalBook(s)).toEqual([expect.objectContaining({ status: "consumed" })]);
    expect(s.rest.tables.navigator_case_assessments[0]).toMatchObject({ status: "completed", session_id: "free-demo" });
    // Reopening it is free and does not generate again.
    const again = await handleRequestCaseAssessment(req({ requestId: "req-free-0002" }, null), ENV, MATTER, s.deps);
    expect((await again.json()).reused).toBe(true);
    expect(s.generate).toHaveBeenCalledTimes(1);
  });

  it("the free Final Report is used once: a changed source set needs a plan", async () => {
    const s = setup();
    await bindDemo(s);
    await handleRequestCaseAssessment(req({ requestId: "req-free-0003" }, null), ENV, MATTER, s.deps);
    s.deps.store = fakeStore({ "text/doc-1.txt": DOC_TEXT + "\nAn added synthetic paragraph.\n" });
    const res = await handleRequestCaseAssessment(req({ requestId: "req-free-0004" }, null), ENV, MATTER, s.deps);
    expect(res.status).toBe(402);
    expect((await res.json()).code).toBe("FREE_FINAL_REPORT_USED");
    expect(s.generate).toHaveBeenCalledTimes(1);
  });

  it("refuses a document other than the demonstration document and releases the reservation", async () => {
    const s = setup();
    await bindDemo(s, "A different synthetic document that was analysed for free.");
    const res = await handleRequestCaseAssessment(req({ requestId: "req-free-0005" }, null), ENV, MATTER, s.deps);
    expect(res.status).toBe(402);
    expect((await res.json()).code).toBe("FREE_DEMO_OTHER_DOCUMENT");
    expect(await finalBook(s)).toEqual([]);
    expect(s.generate).not.toHaveBeenCalled();
    expect(s.rest.tables.navigator_case_assessments[0].status).toBe("failed");
  });

  it("does not choose the demonstration document itself: a free analysis must come first", async () => {
    const s = setup();
    const res = await handleRequestCaseAssessment(req({ requestId: "req-free-0006" }, null), ENV, MATTER, s.deps);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("FREE_DEMO_NOT_STARTED");
    expect([...s.free.book(await freeDemoKey(EMAIL)).values()]).toEqual([]);
    expect(await finalBook(s)).toEqual([]);
  });

  it("a case-wide assessment of several documents stays paid", async () => {
    const s = setup();
    await bindDemo(s);
    addSecondDocument(s);
    const res = await handleRequestCaseAssessment(req({ requestId: "req-free-0007" }, null), ENV, MATTER, s.deps);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("ENTITLEMENT_REQUIRED");
    expect(s.calls).toEqual([]);
    expect(s.generate).not.toHaveBeenCalled();
    // A Pro session still assesses both documents from its allowance.
    const pro = await handleRequestCaseAssessment(req({ requestId: "req-free-0008" }), ENV, MATTER, s.deps);
    expect(pro.status).toBe(200);
    expect(s.calls).toEqual(["paid_reserve_credit", "paid_finalize_credit"]);
  });

  it("needs a verified email", async () => {
    const s = setup({ emailVerified: false });
    await bindDemo(s);
    const res = await handleRequestCaseAssessment(req({ requestId: "req-free-0009" }, null), ENV, MATTER, s.deps);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("EMAIL_UNVERIFIED");
    expect(s.generate).not.toHaveBeenCalled();
  });

  it("a failed generation releases the free report, and a retry uses it once", async () => {
    let fail = true;
    const s = setup({ generate: async () => { if (fail) { fail = false; throw new Error("synthetic upstream failure"); } return { text: GOOD, model: "test", durationMs: 1 }; } });
    await bindDemo(s);
    const first = await handleRequestCaseAssessment(req({ requestId: "req-free-0010" }, null), ENV, MATTER, s.deps);
    expect(first.status).toBeGreaterThanOrEqual(500);
    expect(await finalBook(s)).toEqual([]);
    const retry = await handleRequestCaseAssessment(req({ requestId: "req-free-0011" }, null), ENV, MATTER, s.deps);
    expect(retry.status).toBe(200);
    expect(await finalBook(s)).toEqual([expect.objectContaining({ status: "consumed" })]);
    expect(s.calls.filter(c => c.startsWith("paid_"))).toEqual([]);
  });

  it("the free report is shared across Gmail aliases of one address", async () => {
    const s = setup();
    s.deps.authenticate = async () => ({ status: "verified" as const, uid: OWNER_UID, email: "Own.Er+demo@gmail.com", emailVerified: true });
    s.free.seed(await freeDemoKey("owner@gmail.com"), `doc_${await canonicalDocumentId(DOC_TEXT)}`);
    s.free.seed(await freeFinalReportKey("owner@gmail.com"), "req-earlier-report");
    const res = await handleRequestCaseAssessment(req({ requestId: "req-free-0012" }, null), ENV, MATTER, s.deps);
    expect(res.status).toBe(402);
    expect((await res.json()).code).toBe("FREE_FINAL_REPORT_USED");
  });

  it("page markers do not change a document's identity", async () => {
    expect(await canonicalDocumentId("[Page 1]\nThe parent attended.\n[Page 2]\nVisits resumed.")).toBe(await canonicalDocumentId("The parent attended. Visits resumed."));
  });
});

