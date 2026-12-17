import { describe, expect, it, vi } from "vitest";
import { attachOriginalDocument, type SyncStorage } from "./syncClient";

const CASE = "11111111-1111-4111-8111-111111111111";
const PDF_B64 = "JVBERi0xLjQKJSBzeW50aGV0aWM="; // "%PDF-1.4 synthetic" — synthetic fixture bytes
const memory = (seed: Record<string, string> = { OPA_SELECTED_CASE_ID: CASE }): SyncStorage => {
  const m = new Map(Object.entries(seed));
  return { get: k => m.get(k) ?? null, set: (k, v) => { m.set(k, v); }, remove: k => { m.delete(k); } };
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const route = (upload: (url: string, init?: RequestInit) => Response) => vi.fn(async (url: string, init?: RequestInit) => url.startsWith("/api/review-matters") ? json({ items: [{ id: CASE }] }) : upload(url, init));
const uploadCall = (apiFetch: ReturnType<typeof route>) => apiFetch.mock.calls.find(c => String(c[0]).includes("/documents")) as unknown as [string, RequestInit];
const base = { filename: "synthetic.pdf", mimeType: "application/pdf", extractedText: "[Page 1]\nSynthetic text." };

describe("attachOriginalDocument", () => {
  it("sends the original bytes once to the selected case, with the extracted text", async () => {
    const apiFetch = route(() => json({ document: { id: "doc-1" }, duplicate: false }, 201));
    const out = await attachOriginalDocument({ ...base, originalContent: PDF_B64 }, { apiFetch, storage: memory() });
    expect(out).toEqual({ status: "attached", documentId: "doc-1", duplicate: false });
    expect(apiFetch.mock.calls.filter(c => String(c[0]).includes("/documents"))).toHaveLength(1);
    const [url, init] = uploadCall(apiFetch);
    expect(url).toBe(`/api/workspace/cases/${CASE}/documents`);
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ filename: "synthetic.pdf", mimeType: "application/pdf", contentBase64: PDF_B64, extractedText: "[Page 1]\nSynthetic text." });
  });

  it("encodes a plain-text original as base64 before sending", async () => {
    const apiFetch = route(() => json({ document: { id: "doc-2" }, duplicate: false }, 201));
    await attachOriginalDocument({ filename: "note.txt", mimeType: "text/plain", originalContent: "Hello", extractedText: "" }, { apiFetch, storage: memory() });
    const body = JSON.parse(String(uploadCall(apiFetch)[1].body));
    expect(atob(body.contentBase64)).toBe("Hello");
    expect(body.extractedText).toBeUndefined();
  });

  it("reports a duplicate without storing it twice, as the server answers it", async () => {
    const apiFetch = route(() => json({ document: { id: "doc-1" }, duplicate: true }, 200));
    const out = await attachOriginalDocument({ ...base, originalContent: PDF_B64 }, { apiFetch, storage: memory() });
    expect(out).toEqual({ status: "attached", documentId: "doc-1", duplicate: true });
  });

  it("skips files it cannot keep rather than sending something unknown", async () => {
    const apiFetch = route(() => json({}, 201));
    expect(await attachOriginalDocument({ ...base, mimeType: "audio/mpeg", originalContent: PDF_B64 }, { apiFetch, storage: memory() })).toEqual({ status: "skipped", reason: "unsupported-type" });
    expect(await attachOriginalDocument({ ...base, originalContent: null }, { apiFetch, storage: memory() })).toEqual({ status: "skipped", reason: "no-original" });
    expect(await attachOriginalDocument({ ...base, originalContent: "not base64 !!" }, { apiFetch, storage: memory() })).toEqual({ status: "skipped", reason: "original-not-base64" });
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("reports a failure instead of throwing, so the analysis result is never affected", async () => {
    const apiFetch = route(() => json({ code: "X" }, 503));
    const out = await attachOriginalDocument({ ...base, originalContent: PDF_B64 }, { apiFetch, storage: memory() });
    expect(out).toEqual({ status: "failed", reason: "http-503" });
  });

  it("reports a failure when the network itself fails", async () => {
    const apiFetch = vi.fn(async () => { throw new Error("offline"); });
    const out = await attachOriginalDocument({ ...base, originalContent: PDF_B64 }, { apiFetch: apiFetch as never, storage: memory() });
    expect(out.status).toBe("failed");
  });
});
