// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import CaseReportRestore from "./CaseReportRestore";

const apiFetch = vi.fn();
const owner = { uid: "uid-a" as string | null };
vi.mock("../utils/api", () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
vi.mock("../utils/caseWorkspace/durableQueue", () => ({ currentQueueOwner: () => owner.uid }));
// The real renderer is covered in CaseReportRestore.render.test.tsx. Here we check what the panel passes to it.
vi.mock("./ReportSections", () => ({
  ReportSections: ({ report }: { report: { marker?: string } }) => <div data-testid="full-report">{report.marker}</div>,
}));

const DOC = "doc-1a2b3c4d";
const DOC2 = "doc-5e6f7a8b";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const quick = { analysisId: "basic-9f8e7d6c", mode: "basic", savedAt: "2026-12-06T00:00:00Z", report: { marker: "Synthetic quick marker", summary: "x" } };
const deep = { analysisId: "deep-1a2b3c4d", mode: "deep", savedAt: "2026-12-06T01:00:00Z", report: { marker: "Synthetic deep marker" } };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

function serverWith(reportsByDoc: Record<string, unknown[]> = { [DOC]: [quick, deep] }) {
  apiFetch.mockImplementation(async (url: string) => {
    if (url === "/api/workspace/cases/case-1/documents") {
      return json({ items: [{ id: "d1", filename: "Synthetic.txt", documentKey: DOC }, { id: "d2", filename: "NoKey.txt", documentKey: null }] });
    }
    const match = /analysis-reports\?documentId=(doc-[0-9a-f]{8})$/.exec(url);
    if (match && reportsByDoc[match[1]]) return json({ reports: reportsByDoc[match[1]] });
    return json({ reports: [] });
  });
}

const loadButton = () => screen.getByText("Load saved reports from your case");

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

  it("renders the complete saved Quick and Deep reports, not only a summary", async () => {
    serverWith();
    render(<CaseReportRestore />);
    fireEvent.click(loadButton());
    expect(await screen.findByText("Synthetic.txt")).toBeTruthy();
    expect(screen.getByText("Quick review", { exact: false })).toBeTruthy();
    expect(screen.getByText("Forensic Deep Scan", { exact: false })).toBeTruthy();
    const rendered = screen.getAllByTestId("full-report").map(n => n.textContent);
    expect(rendered).toEqual(["Synthetic quick marker", "Synthetic deep marker"]);
  });

  it("issues only GET requests and never posts, enqueues, runs analysis or touches credits", async () => {
    serverWith();
    render(<CaseReportRestore />);
    fireEvent.click(loadButton());
    await screen.findByText("Synthetic.txt");
    expect(apiFetch.mock.calls.map(c => [String(c[0]), (c[1] as RequestInit | undefined)?.method ?? "GET"])).toEqual([
      ["/api/workspace/cases/case-1/documents", "GET"],
      [`/api/workspace/cases/case-1/analysis-reports?documentId=${DOC}`, "GET"],
    ]);
  });

  it("does not touch this browser's own analyzer progress or report storage", async () => {
    serverWith();
    localStorage.setItem("OPA_DOC_ANALYZER_PROGRESS", "local-progress");
    localStorage.setItem("OPA_DEEPSCAN_REPORTS", "local-reports");
    const before = JSON.stringify(localStorage);
    render(<CaseReportRestore />);
    fireEvent.click(loadButton());
    await screen.findByText("Synthetic.txt");
    expect(JSON.stringify(localStorage)).toBe(before);
  });

  it("hides the view for a different account on the same browser, and fetches nothing for it", async () => {
    serverWith();
    const view = render(<CaseReportRestore />);
    fireEvent.click(loadButton());
    await screen.findByText("Synthetic.txt");
    owner.uid = "uid-b";
    view.rerender(<CaseReportRestore />);
    expect(screen.queryByText("Synthetic.txt")).toBeNull();
    expect(screen.queryAllByTestId("full-report")).toHaveLength(0);
    expect(apiFetch).toHaveBeenCalledTimes(2);
  });

  it("hides the view when the selected case changes after loading", async () => {
    serverWith();
    const view = render(<CaseReportRestore />);
    fireEvent.click(loadButton());
    await screen.findByText("Synthetic.txt");
    localStorage.setItem("OPA_SELECTED_CASE_ID", "case-2");
    view.rerender(<CaseReportRestore />);
    expect(screen.queryByText("Synthetic.txt")).toBeNull();
  });

  it("discards a response that arrives after the account changed", async () => {
    const gate = deferred<Response>();
    apiFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/documents")) return json({ items: [{ id: "d1", filename: "Synthetic.txt", documentKey: DOC }] });
      return gate.promise;
    });
    const view = render(<CaseReportRestore />);
    fireEvent.click(loadButton());
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2));
    owner.uid = "uid-b";
    view.rerender(<CaseReportRestore />);
    gate.resolve(json({ reports: [quick] }));
    await new Promise(r => setTimeout(r, 0));
    expect(screen.queryByText("Synthetic.txt")).toBeNull();
    expect(screen.queryAllByTestId("full-report")).toHaveLength(0);
  });

  it("discards a response that arrives after the selected case changed", async () => {
    const gate = deferred<Response>();
    apiFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/documents")) return json({ items: [{ id: "d1", filename: "Synthetic.txt", documentKey: DOC }] });
      return gate.promise;
    });
    const view = render(<CaseReportRestore />);
    fireEvent.click(loadButton());
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2));
    localStorage.setItem("OPA_SELECTED_CASE_ID", "case-2");
    view.rerender(<CaseReportRestore />);
    gate.resolve(json({ reports: [quick] }));
    await new Promise(r => setTimeout(r, 0));
    expect(screen.queryByText("Synthetic.txt")).toBeNull();
    expect(screen.queryAllByTestId("full-report")).toHaveLength(0);
  });

  it("shows the documents that loaded and says which one could not, when a single report request fails", async () => {
    apiFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/documents")) {
        return json({ items: [{ id: "d1", filename: "Good.txt", documentKey: DOC }, { id: "d2", filename: "Bad.txt", documentKey: DOC2 }] });
      }
      if (url.includes(DOC2)) return json({ code: "CASE_DATABASE_UNAVAILABLE" }, 503);
      return json({ reports: [quick] });
    });
    render(<CaseReportRestore />);
    fireEvent.click(loadButton());
    expect(await screen.findByText("Good.txt")).toBeTruthy();
    expect(screen.queryByText("Bad.txt")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("1 saved document could not be fully loaded");
  });

  it("flags a document as partly loaded when one saved record is malformed", async () => {
    serverWith({ [DOC]: [quick, { analysisId: "basic-00000000", mode: "basic", report: null }] });
    render(<CaseReportRestore />);
    fireEvent.click(loadButton());
    await screen.findByText("Synthetic.txt");
    expect(screen.getAllByTestId("full-report")).toHaveLength(1);
    expect(screen.getByRole("status").textContent).toContain("could not be fully loaded");
  });

  it("reports a failed document list without showing or changing anything", async () => {
    apiFetch.mockResolvedValue(json({ code: "CASE_DATABASE_UNAVAILABLE" }, 503));
    render(<CaseReportRestore />);
    fireEvent.click(loadButton());
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Nothing on this device has changed"));
    expect(screen.queryAllByTestId("full-report")).toHaveLength(0);
  });

  it("asks for a sign-in and makes no request when no account is signed in", async () => {
    serverWith();
    owner.uid = null;
    render(<CaseReportRestore />);
    fireEvent.click(loadButton());
    expect(await screen.findByText("Sign in to load reports saved to your case.")).toBeTruthy();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("asks for a case first and makes no request when no case is selected", async () => {
    serverWith();
    localStorage.clear();
    render(<CaseReportRestore />);
    fireEvent.click(loadButton());
    expect(await screen.findByText("Choose a case first. Nothing was loaded.")).toBeTruthy();
    expect(apiFetch).not.toHaveBeenCalled();
  });
});
