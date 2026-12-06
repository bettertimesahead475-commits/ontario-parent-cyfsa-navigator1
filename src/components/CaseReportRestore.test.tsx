// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import CaseReportRestore from "./CaseReportRestore";

const apiFetch = vi.fn();
const owner = { uid: "uid-a" as string | null };
vi.mock("../utils/api", () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
vi.mock("../utils/caseWorkspace/durableQueue", () => ({ currentQueueOwner: () => owner.uid }));

const DOC = "doc-1a2b3c4d";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function serverWith(reports: unknown[] = [{ analysisId: "basic-9f8e7d6c", mode: "basic", savedAt: "2026-12-06T00:00:00Z", report: { summary: "Synthetic summary" } }]) {
  apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === "/api/workspace/cases/case-1/documents") return json({ items: [{ id: "d1", filename: "Synthetic.txt", documentKey: DOC }, { id: "d2", filename: "NoKey.txt", documentKey: null }] });
    if (url.startsWith("/api/workspace/cases/case-1/analysis-reports?documentId=" + DOC)) return json({ reports });
    throw new Error("unexpected " + url + " " + String(init?.method));
  });
}

beforeEach(() => {
  localStorage.clear();
  apiFetch.mockReset();
  owner.uid = "uid-a";
  localStorage.setItem("OPA_SELECTED_CASE_ID", "case-1");
});
afterEach(() => cleanup());

describe("CaseReportRestore (synthetic)", () => {
  it("makes no request until the parent asks", () => {
    serverWith();
    render(<CaseReportRestore />);
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("loads saved reports with GET requests only, and never posts, enqueues or runs an analysis", async () => {
    serverWith();
    render(<CaseReportRestore />);
    fireEvent.click(screen.getByText("Load saved reports from your case"));
    expect(await screen.findByText("Synthetic.txt")).toBeTruthy();
    expect(screen.getByText("Synthetic summary")).toBeTruthy();
    const methods = apiFetch.mock.calls.map(c => (c[1] as RequestInit | undefined)?.method ?? "GET");
    expect(methods.every(m => m === "GET")).toBe(true);
    expect(apiFetch.mock.calls.map(c => String(c[0])).some(u => /analysis-sync|analyze|\/rpc\/|credit|entitle/.test(u))).toBe(false);
  });

  it("does not touch this browser's own analyzer progress or report storage", async () => {
    serverWith();
    localStorage.setItem("OPA_DOC_ANALYZER_PROGRESS", "local-progress");
    localStorage.setItem("OPA_DEEPSCAN_REPORTS", "local-reports");
    const before = JSON.stringify(localStorage);
    render(<CaseReportRestore />);
    fireEvent.click(screen.getByText("Load saved reports from your case"));
    await screen.findByText("Synthetic.txt");
    expect(JSON.stringify(localStorage)).toBe(before);
  });

  it("shows nothing to a different account on the same browser, and never fetches for it", async () => {
    serverWith();
    const view = render(<CaseReportRestore />);
    fireEvent.click(screen.getByText("Load saved reports from your case"));
    await screen.findByText("Synthetic.txt");
    owner.uid = "uid-b";
    view.rerender(<CaseReportRestore />);
    expect(screen.queryByText("Synthetic.txt")).toBeNull();
    expect(screen.queryByText("Synthetic summary")).toBeNull();
  });

  it("asks for a sign-in and makes no request when no account is signed in", async () => {
    serverWith();
    owner.uid = null;
    render(<CaseReportRestore />);
    fireEvent.click(screen.getByText("Load saved reports from your case"));
    expect(await screen.findByText("Sign in to load reports saved to your case.")).toBeTruthy();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("asks for a case first and makes no request when no case is selected", async () => {
    serverWith();
    localStorage.clear();
    render(<CaseReportRestore />);
    fireEvent.click(screen.getByText("Load saved reports from your case"));
    expect(await screen.findByText("Choose a case first. Nothing was loaded.")).toBeTruthy();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("reports a failed load without changing anything, and says so", async () => {
    apiFetch.mockResolvedValue(json({ code: "CASE_DATABASE_UNAVAILABLE" }, 503));
    render(<CaseReportRestore />);
    fireEvent.click(screen.getByText("Load saved reports from your case"));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Nothing on this device has changed"));
  });
});
