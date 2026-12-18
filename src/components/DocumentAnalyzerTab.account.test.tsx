/**
 * @vitest-environment jsdom
 */
// A parent signs in on a second browser: documents saved to their account appear in the analyzer cabinet and in this
// browser's Parent Case Binder, with their reports. Only the network helper and Firebase are mocked; nothing here
// runs an analysis or spends credit.
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";

const { mockApiFetch, mockAuth } = vi.hoisted(() => ({
  mockApiFetch: vi.fn(),
  mockAuth: { currentUser: null as { uid: string } | null },
}));

vi.mock("../utils/firebase", () => ({ auth: mockAuth, db: {}, googleProvider: {} }));
vi.mock("../utils/api", async () => {
  const actual = await vi.importActual<typeof import("../utils/api")>("../utils/api");
  return { ...actual, apiFetch: mockApiFetch };
});

const { default: DocumentAnalyzerTab } = await import("./DocumentAnalyzerTab");
const { setQueueOwnerProvider } = await import("../utils/caseWorkspace/durableQueue");
const { listBrowserWorkspaceDocuments, writeLocalSelectedCase } = await import("../utils/caseWorkspace/localWorkspace");
const { documentKeyFor } = await import("../utils/caseWorkspace/syncClient");

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? "application/json" : null) },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

const TEXT = "Synthetic note: a neighbour told me the child was unsafe.";
const REPORT = { documentTitle: "Synthetic account report", documentType: "Note", fileSummary: "Synthetic summary.", redFlags: [] };

beforeEach(() => {
  localStorage.clear();
  mockApiFetch.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); mockAuth.currentUser = null; setQueueOwnerProvider(() => null); });

it("adds documents saved to the account to the cabinet and this browser's binder on a second browser", async () => {
  const uid = "synthetic-second-browser";
  mockAuth.currentUser = { uid };
  setQueueOwnerProvider(() => mockAuth.currentUser?.uid ?? null);
  writeLocalSelectedCase(uid, "case-1");
  mockApiFetch.mockImplementation(async (url: string) => {
    if (url === "/api/review-matters") return jsonResponse(200, { items: [{ id: "case-1" }] });
    if (url === "/api/workspace/cases/case-1/documents") return jsonResponse(200, { items: [{
      id: "doc-1", filename: "synthetic-note.txt", mimeType: "text/plain", sizeBytes: TEXT.length,
      createdAt: "2026-12-16T12:00:00.000Z", hasExtractedText: true, documentKey: documentKeyFor(TEXT),
    }] });
    if (url === "/api/workspace/cases/case-1/documents/doc-1/text") return jsonResponse(200, { text: TEXT });
    if (url.startsWith("/api/workspace/cases/case-1/analysis-reports")) {
      return jsonResponse(200, { reports: [{ mode: "basic", report: REPORT, savedAt: "2026-12-16T12:05:00.000Z" }] });
    }
    return jsonResponse(404, {});
  });

  render(<DocumentAnalyzerTab />);

  expect(await screen.findByText("1 document saved to your account was added here.")).toBeTruthy();
  const rows = await waitFor(async () => {
    const saved = await listBrowserWorkspaceDocuments(uid, "case-1");
    expect(saved).toHaveLength(1);
    return saved;
  });
  expect(rows[0].filename).toBe("synthetic-note.txt");
  expect(rows[0].extractedText).toBe(TEXT);
  expect(rows[0].reports.basic?.documentTitle).toBe("Synthetic account report");
  expect(mockApiFetch.mock.calls.some(([url]) => ["/api/analyze", "/api/deep-scan"].includes(String(url)))).toBe(false);
});

it("files the account's documents under the case they were saved to when this browser has no case selected yet", async () => {
  const uid = "synthetic-fresh-browser";
  mockAuth.currentUser = { uid };
  setQueueOwnerProvider(() => mockAuth.currentUser?.uid ?? null);
  mockApiFetch.mockImplementation(async (url: string) => {
    if (url === "/api/review-matters") return jsonResponse(200, { items: [{ id: "case-1" }, { id: "case-2" }] });
    if (url === "/api/workspace/cases/case-1/documents") return jsonResponse(200, { items: [{
      id: "doc-1", filename: "synthetic-note.txt", mimeType: "text/plain", sizeBytes: TEXT.length,
      createdAt: "2026-12-16T12:00:00.000Z", hasExtractedText: true, documentKey: documentKeyFor(TEXT),
    }] });
    if (url === "/api/workspace/cases/case-1/documents/doc-1/text") return jsonResponse(200, { text: TEXT });
    if (url.startsWith("/api/workspace/cases/case-1/analysis-reports")) {
      return jsonResponse(200, { reports: [{ mode: "basic", report: REPORT, savedAt: "2026-12-16T12:05:00.000Z" }] });
    }
    return jsonResponse(404, {});
  });

  render(<DocumentAnalyzerTab />);

  expect(await screen.findByText("1 document saved to your account was added here.")).toBeTruthy();
  await waitFor(async () => {
    expect((await listBrowserWorkspaceDocuments(uid, "case-1")).map(r => r.filename)).toEqual(["synthetic-note.txt"]);
  });
  expect(await listBrowserWorkspaceDocuments(uid, "case-2")).toHaveLength(0);
});

it("loads nothing from the account and shows no notice when nobody is signed in", async () => {
  render(<DocumentAnalyzerTab />);
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(mockApiFetch.mock.calls.some(([url]) => String(url).startsWith("/api/workspace/cases"))).toBe(false);
  expect(screen.queryByText(/saved to your account/)).toBeNull();
});
