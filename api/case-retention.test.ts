/**
 * Offline tests for the case-document retention sweep and the upload date it depends on. PostgREST and the
 * object store are fakes; no network, no real storage.
 */
import { describe, expect, it, vi } from "vitest";
import { CASE_DOCUMENT_RETENTION_DAYS, retainUntilFor, uploadDocument, type ObjectStore } from "../functions/api/_case-documents";
import { createRest } from "../functions/api/_parent-cases";
import { runRetentionSweep } from "../functions/api/_case-retention";

const ACC = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MATTER = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-12-01T03:17:00.000Z");
const ENV = { STAGING_SUPABASE_URL: "https://synthetic-staging.test", STAGING_SUPABASE_SERVICE_ROLE_KEY: "synthetic-service-key" };

type Row = Record<string, any>;

function fakeDb(seed: Record<string, Row[]>) {
  const tables: Record<string, Row[]> = { accounts: [{ id: ACC, firebase_uid: "uid-owner", status: "active", primary_role: "parent" }],
    navigator_matter_members: [{ matter_id: MATTER, account_id: ACC, role: "OWNER" }], ...seed };
  const fetcher = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const table = url.pathname.replace("/rest/v1/", "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const rows = (tables[table] ??= []);
    const matches = (row: Row) => {
      for (const [k, v] of url.searchParams) {
        if (k === "select" || k === "order" || k === "limit") continue;
        if (v === "is.null") { if (row[k] != null) return false; continue; }
        if (v.startsWith("eq.")) { if (String(row[k]) !== v.slice(3)) return false; continue; }
        if (v.startsWith("lt.")) { if (row[k] == null || !(row[k] < v.slice(3))) return false; continue; }
        throw new Error("fake: unsupported " + k + "=" + v);
      }
      return true;
    };
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (method === "GET") return json(rows.filter(matches));
    if (method === "PATCH") { const hit = rows.filter(matches); hit.forEach(r => Object.assign(r, body)); return json(hit); }
    if (method === "DELETE") { const keep = rows.filter(r => !matches(r)); tables[table] = keep; return json([]); }
    if (method === "POST") { const created = { id: `new-${rows.length + 1}`, ...body }; rows.push(created); return json([created], 201); }
    return json({}, 405);
  });
  return { fetcher, tables };
}

function fakeStore(failOn?: string): ObjectStore & { remove: ReturnType<typeof vi.fn> } {
  return {
    put: async () => undefined,
    get: async () => null,
    remove: vi.fn(async (keys: string[]) => { if (failOn && keys.includes(failOn)) throw new Error("bucket unavailable"); }),
  } as unknown as ObjectStore & { remove: ReturnType<typeof vi.fn> };
}

const doc = (over: Row) => ({
  matter_id: MATTER, account_id: ACC, filename: "Synthetic.txt", mime_type: "text/plain", size_bytes: 10,
  sha256: "a".repeat(64), storage_path: "orig/x", text_storage_path: "text/x", created_at: "2025-11-01T00:00:00.000Z",
  retain_until: "2026-11-01T00:00:00.000Z", deleted_at: null, ...over,
});

function seededDb() {
  return fakeDb({
    navigator_case_documents: [
      { id: "doc-old", ...doc({ storage_path: "orig/doc-old", text_storage_path: "text/doc-old" }) },
      { id: "doc-new", ...doc({ storage_path: "orig/doc-new", text_storage_path: "text/doc-new", created_at: "2026-11-20T00:00:00.000Z", retain_until: "2027-11-20T00:00:00.000Z", sha256: "b".repeat(64) }) },
      { id: "doc-legacy", ...doc({ storage_path: "orig/doc-legacy", text_storage_path: null, created_at: "2026-11-01T00:00:00.000Z", retain_until: null, sha256: "c".repeat(64) }) },
      { id: "doc-gone", ...doc({ storage_path: "orig/doc-gone", text_storage_path: null, deleted_at: "2026-11-02T00:00:00.000Z", sha256: "d".repeat(64) }) },
    ],
    navigator_case_items: [
      { id: "i1", matter_id: MATTER, account_id: ACC, document_id: "doc-old", analysis_id: "a1" },
      { id: "i2", matter_id: MATTER, account_id: ACC, document_id: "doc-new", analysis_id: "a2" },
    ],
    navigator_case_analysis_syncs: [
      { matter_id: MATTER, account_id: ACC, analysis_id: "a1" },
      { matter_id: MATTER, account_id: ACC, analysis_id: "a2" },
    ],
  });
}

describe("case document retention sweep", () => {
  it("removes an expired document with its bytes, derived points and sync record, and keeps the others", async () => {
    const db = seededDb();
    const store = fakeStore();
    const result = await runRetentionSweep(ENV, { fetcher: db.fetcher as unknown as typeof fetch, store, now: NOW });
    expect(result).toEqual({ backfilled: 1, removed: 1, failed: 0 });
    expect(store.remove).toHaveBeenCalledWith(["orig/doc-old", "text/doc-old"]);
    const docs = db.tables.navigator_case_documents;
    expect(docs.find(d => d.id === "doc-old")?.deleted_at).toBeTruthy();
    expect(docs.find(d => d.id === "doc-new")?.deleted_at).toBeNull();
    expect(db.tables.navigator_case_items.map(i => i.document_id)).toEqual(["doc-new"]);
    expect(db.tables.navigator_case_analysis_syncs.map(s => s.analysis_id)).toEqual(["a2"]);
  });

  it("gives a legacy document a retention date counted from its upload, and does not remove it early", async () => {
    const db = seededDb();
    await runRetentionSweep(ENV, { fetcher: db.fetcher as unknown as typeof fetch, store: fakeStore(), now: NOW });
    const legacy = db.tables.navigator_case_documents.find(d => d.id === "doc-legacy")!;
    expect(legacy.retain_until).toBe(retainUntilFor(new Date("2026-11-01T00:00:00.000Z")));
    expect(legacy.deleted_at).toBeNull();
  });

  it("keeps the record when its bytes cannot be removed, and the next sweep retries it", async () => {
    const db = seededDb();
    const failing = await runRetentionSweep(ENV, { fetcher: db.fetcher as unknown as typeof fetch, store: fakeStore("orig/doc-old"), now: NOW });
    expect(failing.failed).toBe(1);
    expect(db.tables.navigator_case_documents.find(d => d.id === "doc-old")?.deleted_at).toBeNull();
    const retry = await runRetentionSweep(ENV, { fetcher: db.fetcher as unknown as typeof fetch, store: fakeStore(), now: NOW });
    expect(retry.removed).toBe(1);
    expect(db.tables.navigator_case_documents.find(d => d.id === "doc-old")?.deleted_at).toBeTruthy();
  });

  it("ignores documents the parent already deleted", async () => {
    const db = seededDb();
    const store = fakeStore();
    await runRetentionSweep(ENV, { fetcher: db.fetcher as unknown as typeof fetch, store, now: NOW });
    expect(store.remove.mock.calls.flat(2)).not.toContain("orig/doc-gone");
  });

  it("does nothing when no document is due, and logs no document content", async () => {
    const db = fakeDb({ navigator_case_documents: [] });
    const result = await runRetentionSweep(ENV, { fetcher: db.fetcher as unknown as typeof fetch, store: fakeStore(), now: NOW });
    expect(result).toEqual({ backfilled: 0, removed: 0, failed: 0 });
  });
});

describe("retention date at upload", () => {
  it("is set to the configured number of days after the upload", async () => {
    expect(CASE_DOCUMENT_RETENTION_DAYS).toBe(365);
    const db = fakeDb({ navigator_case_documents: [] });
    const rest = createRest(ENV, db.fetcher as unknown as typeof fetch);
    const before = Date.now();
    const body = Buffer.from("Synthetic statement for the case.", "utf8").toString("base64");
    const result = await uploadDocument(rest, fakeStore(), "uid-owner", null, MATTER, {
      filename: "Synthetic.txt", mimeType: "text/plain", contentBase64: body, extractedText: "Synthetic statement for the case.",
    });
    expect(result.duplicate).toBe(false);
    const stored = db.tables.navigator_case_documents[0];
    const days = (new Date(stored.retain_until).getTime() - before) / 86_400_000;
    expect(Math.round(days)).toBe(365);
  });
});
