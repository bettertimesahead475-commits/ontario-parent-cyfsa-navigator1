// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import CaseReportRestore from "./CaseReportRestore";

const apiFetch = vi.fn();
vi.mock("../utils/api", () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
vi.mock("../utils/caseWorkspace/durableQueue", () => ({ currentQueueOwner: () => "uid-a" }));

const DOC = "doc-1a2b3c4d";
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("OPA_SELECTED_CASE_ID", "case-1");
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (url: string) => {
    if (url.endsWith("/documents")) return json({ items: [{ id: "d1", filename: "Synthetic.txt", documentKey: DOC }] });
    return json({ reports: [{ analysisId: "basic-9f8e7d6c", mode: "basic", savedAt: null, report: {} }] });
  });
});
afterEach(() => cleanup());

describe("CaseReportRestore with the real report renderer (synthetic)", () => {
  it("renders the same sectioned report the analyzer uses for a restored Quick review", async () => {
    render(<CaseReportRestore />);
    fireEvent.click(screen.getByText("Load saved reports from your case"));
    expect(await screen.findByText("Full report in 16 sections")).toBeTruthy();
    expect(screen.getAllByText("Quick review", { exact: false }).length).toBeGreaterThan(0);
  });
});
