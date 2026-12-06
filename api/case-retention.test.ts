/**
 * Offline tests for the case-document retention sweep. Destructive enforcement is disabled by default and no
 * retention period is applied at upload. PostgREST and the object store are fakes; no network, no real storage.
 */
import { describe, expect, it, vi } from "vitest";
import { uploadDocument, type ObjectStore } from "../functions/api/_case-documents";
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
    if (method === "DELETE") { tables[table] = rows.filter(r => !matches(r)); return json([]); }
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
  retain_until: null, deleted_at: null, ...over,
});

/** Synthetic rows: one past a (hypothetical, approved) retain_until, one not yet due, one with no date, one deleted. */
function seededDb() {
  return fakeDb({
    navigator_case_documents: [
      { id: "doc-old", ...doc({ storage_path: "orig/doc-old", text_storage_path: "text/doc-old", retain_until: "2026-11-01T00:00:00.000Z" }) },
      { id: "doc-new", ...doc({ storage_path: "orig/doc-new", text_storage_path: "text/doc-new", retain_until: "2027-11-20T00:00:00.000Z", sha256: "b".repeat(64) }) },
      { id: "doc-undated", ...doc({ storage_path: "orig/doc-undated", text_storage_path: null, sha256: "c".repeat(64) }) },
      { id: "doc-gone", ...doc({ storage_path: "orig/doc-gone", retain_until: "2026-11-01T00:00:00.000Z", deleted_at: "2026-11-02T00:00:00.000Z", sha256: "d".repeat(64) }) },
    ],
    navigator_case_items: [
      { id: "i1", matter_id: MATTER, account_id: ACC, document_id: "doc-key-old", document_record_id: "doc-old", analysis_id: "a1" },
      { id: "i2", matter_id: MATTER, account_id: ACC, document_id: "doc-key-new", document_record_id: "doc-new", analysis_id: "a2" },
    ],
    navigator_case_analysis_syncs: [
      { matter_id: MATTER, account_id: ACC, analysis_id: "a1" },
      { matter_id: MATTER, account_id: ACC, analysis_id: "a2" },
    ],
  });
}

describe("case document retention sweep: enforcement disabled by default", () => {
  it("makes no requests and removes nothing when enforce is not passed", async () => {
    const db = seededDb();
    const store = fakeStore();
    const result = await runRetentionSweep(ENV, { fetcher: db.fetcher as unknown as typeof fetch, store, now: NOW });
    expect(result).toEqual({ enforced: false, removed: 0, failed: 0 });
    expect(db.fetcher).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });

  it("does not remove an expired document when enforce is false", async () => {
    const db = seededDb();
    const store = fakeStore();
    await runRetentionSweep(ENV, { fetcher: db.fetcher as unknown as typeof fetch, store, now: NOW, enforce: false });
    expect(store.remove).not.toHaveBeenCalled();
    expect(db.tables.navigator_case_documents.find(d => d.id === "doc-old")?.deleted_at).toBeNull();
  });
});

describe("case document retention sweep: gated enforcement path (for a future approved policy)", () => {
  it("removes an expired document with its bytes, derived points and sync record, and keeps the others", async () => {
    const db = seededDb();
    const store = fakeStore();
    const result = await runRetentionSweep(ENV, { fetcher: db.fetcher as unknown as typeof fetch, store, now: NOW, enforce: true });
    expect(result).toEqual({ enforced: true, removed: 1, failed: 0 });
    expect(store.remove).toHaveBeenCalledWith(["orig/doc-old", "text/doc-old"]);
    const docs = db.tables.navigator_case_documents;
    expect(docs.find(d => d.id === "doc-old")?.deleted_at).toBeTruthy();
    expect(docs.find(d => d.id === "doc-new")?.deleted_at).toBeNull();
    expect(db.tables.navigator_case_items.map(i => i.document_record_id)).toEqual(["doc-new"]);
    expect(db.tables.navigator_case_analysis_syncs.map(s => s.analysis_id)).toEqual(["a2"]);
  });

  it("never removes a document with no retention date, even when enforcement is on", async () => {
    const db = seededDb();
    const store = fakeStore();
    await runRetentionSweep(ENV, { fetcher: db.fetcher as unknown as typeof fetch, store, now: NOW, enforce: true });
    expect(store.remove.mock.calls.flat(2)).not.toContain("orig/doc-undated");
    expect(db.tables.navigator_case_documents.find(d => d.id === "doc-undated")?.deleted_at).toBeNull();
  });

  it("keeps the record when its bytes cannot be removed, and the next run retries it", async () => {
    const db = seededDb();
    const failing = await runRetentionSweep(ENV, { fetcher: db.fetcher as unknown as typeof fetch, store: fakeStore("orig/doc-old"), now: NOW, enforce: true });
    expect(failing.failed).toBe(1);
    expect(db.tables.navigator_case_documents.find(d => d.id === "doc-old")?.deleted_at).toBeNull();
    const retry = await runRetentionSweep(ENV, { fetcher: db.fetcher as unknown as typeof fetch, store: fakeStore(), now: NOW, enforce: true });
    expect(retry.removed).toBe(1);
    expect(db.tables.navigator_case_documents.find(d => d.id === "doc-old")?.deleted_at).toBeTruthy();
  });

  it("ignores documents the parent already deleted", async () => {
    const db = seededDb();
    const store = fakeStore();
    await runRetentionSweep(ENV, { fetcher: db.fetcher as unknown as typeof fetch, store, now: NOW, enforce: true });
    expect(store.remove.mock.calls.flat(2)).not.toContain("orig/doc-gone");
  });
});

describe("retention at upload", () => {
  it("does not set any retention date when a document is uploaded", async () => {
    const db = fakeDb({ navigator_case_documents: [] });
    const rest = createRest(ENV, db.fetcher as unknown as typeof fetch);
    const body = Buffer.from("Synthetic statement for the case.", "utf8").toString("base64");
    const result = await uploadDocument(rest, fakeStore(), "uid-owner", null, MATTER, {
      filename: "Synthetic.txt", mimeType: "text/plain", contentBase64: body, extractedText: "Synthetic statement for the case.",
    });
    expect(result.duplicate).toBe(false);
    const stored = db.tables.navigator_case_documents[0];
    expect("retain_until" in stored).toBe(false);
  });
});
