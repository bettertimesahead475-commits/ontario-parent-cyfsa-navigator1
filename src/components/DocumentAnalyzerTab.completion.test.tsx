/**
 * @vitest-environment jsdom
 */
// Frontend completion tests for the Document Analyzer: upload -> automatic analysis -> result
// rendered without a refresh, and server failures surfaced with their real reason instead of a
// silent "Scan Failed". Only the network helper (apiFetch) and Firebase are mocked; the real
// component, state handling and safeReadJson/ApiResponseError are exercised.
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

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

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? "application/json" : null) },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

const REPORT = {
  documentTitle: "Affidavit of Society Worker",
  documentType: "Affidavit",
  metadata: {},
  disclaimer: "This document is generated for informational/educational purposes only.",
  completenessScore: 40,
  evidenceStrengthIndex: { score: 35, components: {} },
  fileSummary: "The affidavit relies on secondhand reports.",
  redFlags: [
    {
      id: "rf1",
      severity: "Affects Evidentiary Weight",
      category: "Hearsay",
      phraseDetected: "a neighbour told me",
      explanation: "Secondhand statement.",
      verifyRequirement: "Ask who the source is.",
      legalReference: "⚠️ Statute citation unverified — confirm exact section with counsel before relying on this.",
      locationInDocument: "Page 2, Paragraph 4",
      parentActionStep: "Ask your lawyer about the source.",
    },
  ],
  timing: { mode: "fast", durationMs: 1200 },
};

function analyzeCalls() {
  return mockApiFetch.mock.calls.filter(([url]) => url === "/api/analyze");
}

async function uploadTextFile(container: HTMLElement, name = "affidavit.txt") {
  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  expect(input).toBeTruthy();
  const file = new File(["A neighbour told me the child was unsafe."], name, { type: "text/plain" });
  fireEvent.change(input, { target: { files: [file] } });
}

beforeEach(() => {
  localStorage.clear();
  mockAuth.currentUser = null;
  mockApiFetch.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

it("automatically files every batch upload and report in the initially selected case in this browser only", async () => {
  mockAuth.currentUser = { uid: "synthetic-bulk-owner" };
  setQueueOwnerProvider(() => mockAuth.currentUser?.uid ?? null);
  writeLocalSelectedCase("synthetic-bulk-owner", "selected-synthetic-case");
  try {
    mockApiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/analyze") {
        const { textContent } = JSON.parse(String(init?.body));
        // A change of selection while the first request is in flight must not move this upload.
        writeLocalSelectedCase("synthetic-bulk-owner", "later-selection");
        return jsonResponse(200, { ...REPORT, documentTitle: textContent });
      }
      return jsonResponse(200, {});
    });
    const { container } = render(<DocumentAnalyzerTab />);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [
      new File(["Synthetic note dated March 11."], "first-synthetic.txt", { type: "text/plain" }),
      new File(["Synthetic note dated April 4."], "second-synthetic.txt", { type: "text/plain" }),
    ] } });
    const saved = await waitFor(async () => {
      const rows = await listBrowserWorkspaceDocuments("synthetic-bulk-owner", "selected-synthetic-case");
      expect(rows.filter(r => r.reports.basic)).toHaveLength(2);
      return rows;
    });
    expect(analyzeCalls()).toHaveLength(2);
    expect(saved.map(r => r.filename).sort()).toEqual(["first-synthetic.txt", "second-synthetic.txt"]);
    expect(saved.every(r => r.originalContent && r.reports.basic)).toBe(true);
    expect(mockApiFetch.mock.calls.some(([url]) => String(url).startsWith("/api/workspace/cases"))).toBe(false);
  } finally {
    setQueueOwnerProvider(() => null);
  }
});

it("serializes rapid separate picker selections without duplicate requests and preserves each selected case", async () => {
  const uid = "synthetic-queued-owner";
  mockAuth.currentUser = { uid };
  setQueueOwnerProvider(() => mockAuth.currentUser?.uid ?? null);
  writeLocalSelectedCase(uid, "first-case");
  let finishFirst!: (value: ReturnType<typeof jsonResponse>) => void;
  const first = new Promise<ReturnType<typeof jsonResponse>>(resolve => { finishFirst = resolve; });
  mockApiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === "/api/analyze") {
      const payload = JSON.parse(String(init?.body));
      if (payload.textContent.includes("first")) return first;
      return jsonResponse(200, { ...REPORT, documentTitle: "Queued second" });
    }
    return jsonResponse(200, {});
  });
  try {
    const { container } = render(<DocumentAnalyzerTab />);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const pick = (name: string) => fireEvent.change(input, { target: { files: [new File([`Synthetic ${name} material.`], `${name}.txt`, { type: "text/plain" })] } });
    pick("first");
    await waitFor(() => expect(analyzeCalls()).toHaveLength(1));
    writeLocalSelectedCase(uid, "second-case");
    pick("second");
    expect(analyzeCalls()).toHaveLength(1);
    await act(async () => finishFirst(jsonResponse(200, { ...REPORT, documentTitle: "Queued first" })));
    await waitFor(async () => {
      expect((await listBrowserWorkspaceDocuments(uid, "first-case")).map(d => d.reports.basic?.documentTitle)).toEqual(["Queued first"]);
      expect((await listBrowserWorkspaceDocuments(uid, "second-case")).map(d => d.reports.basic?.documentTitle)).toEqual(["Queued second"]);
    });
    expect(analyzeCalls()).toHaveLength(2);
    const requestIds = analyzeCalls().map(([, init]) => new Headers(init?.headers).get("X-Analysis-Id"));
    expect(new Set(requestIds).size).toBe(2);
    expect(mockApiFetch.mock.calls.some(([url]) => String(url).startsWith("/api/workspace/cases"))).toBe(false);
  } finally { setQueueOwnerProvider(() => null); }
});

it("discards a waiting picker selection when the signed-in owner changes", async () => {
  mockAuth.currentUser = { uid: "old-queued-owner" };
  setQueueOwnerProvider(() => mockAuth.currentUser?.uid ?? null);
  let finishFirst!: (value: ReturnType<typeof jsonResponse>) => void;
  const first = new Promise<ReturnType<typeof jsonResponse>>(resolve => { finishFirst = resolve; });
  mockApiFetch.mockImplementation(async (url: string) => url === "/api/analyze" ? first : jsonResponse(200, {}));
  try {
    const view = render(<DocumentAnalyzerTab />);
    await uploadTextFile(view.container, "first-active.txt");
    await waitFor(() => expect(analyzeCalls()).toHaveLength(1));
    await uploadTextFile(view.container, "second-pending.txt");
    mockAuth.currentUser = { uid: "new-queued-owner" };
    await act(async () => finishFirst(jsonResponse(200, REPORT)));
    expect(analyzeCalls()).toHaveLength(1);
    expect(await listBrowserWorkspaceDocuments("new-queued-owner", null)).toEqual([]);
  } finally { setQueueOwnerProvider(() => null); }
});

describe("Document Analyzer Deep Scan recovery", () => {
  const fileId = "synthetic-file";
  const file = {
    id: fileId, name: "synthetic.txt", uploadedAt: "Today", mimeType: "text/plain",
    category: "Court Filings", content: "Synthetic evidence", analysisStatus: "completed", analysisReport: REPORT,
  };
  const deepReport = { ...REPORT, documentTitle: "Recovered Forensic Report", modelMetadata: { mode: "full" } };
  const deepScanPosts = () => mockApiFetch.mock.calls.filter(([url]) => url === "/api/deep-scan");
  const button = (name: string) => screen.getAllByRole("button", { name })[0] as HTMLButtonElement;
  const jobKey = `OPA_DEEP_SCAN_JOB_test-account:${fileId}`;

  beforeEach(() => {
    mockAuth.currentUser = { uid: "test-account" };
    localStorage.setItem("OPA_DOC_ANALYZER_PROGRESS_test-account", JSON.stringify({
      organizedFiles: [file], selectedFileId: fileId, selectedReport: REPORT,
    }));
  });

  it("submits once and recovers the same ID after a page remount before the accepted scan was shown", async () => {
    let jobId = "";
    let abortFirstPoll!: (reason: Error) => void;
    const interruptedPoll = new Promise<ReturnType<typeof jsonResponse>>((_, reject) => { abortFirstPoll = reject; });
    const pollCalls = () => mockApiFetch.mock.calls.filter(([url]) => url === `/api/analyze/job/${jobId}`);
    mockApiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/deep-scan") {
        jobId = JSON.parse(init?.body as string).analysisId;
        expect(localStorage.getItem(jobKey)).toBe(jobId);
        return jsonResponse(202, { jobId });
      }
      if (url === `/api/analyze/job/${jobId}`) {
        return pollCalls().length === 1 ? interruptedPoll : jsonResponse(200, { status: "completed", report: deepReport });
      }
      if (url === "/api/analyzer-usage") return jsonResponse(504, {});
      return jsonResponse(200, {});
    });

    const first = render(<DocumentAnalyzerTab />);
    const submit = button("Run Deep Scan");
    act(() => {
      submit.click();
      submit.click();
    });
    expect(deepScanPosts()).toHaveLength(1);
    await waitFor(() => expect(pollCalls()).toHaveLength(1));
    first.unmount();
    await act(async () => abortFirstPoll(new DOMException("Page unloaded", "AbortError")));

    const second = render(<DocumentAnalyzerTab />);
    fireEvent.click(button("Check existing scan"));
    expect(await screen.findAllByText(deepReport.documentTitle)).not.toHaveLength(0);
    expect(screen.queryByText("Scanning File...")).toBeNull();
    expect(screen.queryAllByRole("button", { name: "Run Deep Scan" })).toHaveLength(0);
    expect(localStorage.getItem(jobKey)).toBeNull();
    expect(deepScanPosts()).toHaveLength(1);
    expect(pollCalls()).toHaveLength(2);
    expect(pollCalls().every(([, init]) => !init?.method || init.method === "GET")).toBe(true);

    second.unmount();
    render(<DocumentAnalyzerTab />);
    fireEvent.click(button("🔬 Forensic Deep Scan"));
    expect(screen.getAllByText(deepReport.documentTitle)).not.toHaveLength(0);
    expect(screen.queryAllByRole("button", { name: "Run Deep Scan" })).toHaveLength(0);
    expect(deepScanPosts()).toHaveLength(1);
  });

  it("keeps the saved scan when a status read is inconclusive and allows retry only after a failed snapshot", async () => {
    const existingId = "req_1791000000000_abcdef";
    localStorage.setItem(jobKey, existingId);
    let statusReadable = false;
    mockApiFetch.mockImplementation(async (url: string) => {
      if (url === `/api/analyze/job/${existingId}`) {
        return statusReadable
          ? jsonResponse(200, { status: "failed", error: { message: "The existing scan failed." } })
          : jsonResponse(401, { code: "SIGN_IN_REQUIRED" });
      }
      return jsonResponse(200, {});
    });
    render(<DocumentAnalyzerTab />);

    fireEvent.click(button("Check existing scan"));
    await screen.findByText(/couldn't confirm whether the Deep Scan finished/i);
    expect(localStorage.getItem(jobKey)).toBe(existingId);
    expect(deepScanPosts()).toHaveLength(0);

    statusReadable = true;
    fireEvent.click(button("Check existing scan"));
    await screen.findByText("The existing scan failed.");
    expect(localStorage.getItem(jobKey)).toBeNull();
    expect(button("Run Deep Scan").disabled).toBe(false);
    expect(deepScanPosts()).toHaveLength(0);
  });

  it("reuses a report saved by another tab after this tab rendered Check existing scan", async () => {
    localStorage.setItem(jobKey, "req_1791000000000_abcdef");
    mockApiFetch.mockResolvedValue(jsonResponse(200, {}));
    render(<DocumentAnalyzerTab />);
    const check = button("Check existing scan");

    localStorage.setItem("OPA_DEEPSCAN_REPORTS_test-account", JSON.stringify({ [fileId]: deepReport }));
    localStorage.removeItem(jobKey);
    fireEvent.click(check);

    expect(await screen.findAllByText(deepReport.documentTitle)).not.toHaveLength(0);
    expect(button("⚡ Quick Review")).toBeTruthy();
    expect(mockApiFetch.mock.calls.filter(([url]) => String(url).startsWith("/api/analyze/job/"))).toHaveLength(0);
    expect(deepScanPosts()).toHaveLength(0);
  });

  it("does not submit from a stale Check existing scan button even if the job ID is gone", async () => {
    localStorage.setItem(jobKey, "req_1791000000000_abcdef");
    mockApiFetch.mockResolvedValue(jsonResponse(200, {}));
    render(<DocumentAnalyzerTab />);
    const check = button("Check existing scan");

    localStorage.removeItem(jobKey);
    fireEvent.click(check);

    await screen.findByText("There is no longer a saved scan to check.");
    expect(deepScanPosts()).toHaveLength(0);
  });

  it("keeps newer uploads when opening another tab's saved Deep Scan report", async () => {
    localStorage.setItem(jobKey, "req_1791000000000_abcdef");
    mockApiFetch.mockResolvedValue(jsonResponse(200, {}));
    render(<DocumentAnalyzerTab />);
    const check = button("Check existing scan");

    const progressKey = "OPA_DOC_ANALYZER_PROGRESS_test-account";
    const newerFile = { ...file, id: "newer-file", name: "newer-upload.txt", content: "New synthetic evidence" };
    const newerProgress = JSON.parse(localStorage.getItem(progressKey)!);
    localStorage.setItem(progressKey, JSON.stringify({ ...newerProgress, organizedFiles: [file, newerFile] }));
    localStorage.setItem("OPA_DEEPSCAN_REPORTS_test-account", JSON.stringify({ [fileId]: deepReport }));
    localStorage.removeItem(jobKey);
    fireEvent.click(check);

    expect(await screen.findAllByText(deepReport.documentTitle)).not.toHaveLength(0);
    expect(JSON.parse(localStorage.getItem(progressKey)!).organizedFiles).toEqual([
      { ...file, analysisReport: deepReport },
      newerFile,
    ]);
  });

  it.each([
    [401, "SIGN_IN_REQUIRED", "Authentication required to run document analysis."],
    [429, "RATE_LIMITED", "Too many requests. Please wait a moment and try again. Nothing was charged."],
  ])("clears the job ID after an explicit POST rejection (%s %s)", async (status, code, message) => {
    mockApiFetch.mockImplementation(async (url: string) =>
      url === "/api/deep-scan" ? jsonResponse(status, { code, error: message }) : jsonResponse(200, {})
    );
    render(<DocumentAnalyzerTab />);

    fireEvent.click(button("Run Deep Scan"));

    await screen.findByText(message);
    expect(localStorage.getItem(jobKey)).toBeNull();
    expect(button("Run Deep Scan").disabled).toBe(false);
    expect(deepScanPosts()).toHaveLength(1);
  });

  it("retains the job ID after an ambiguous POST timeout", async () => {
    mockApiFetch.mockImplementation(async (url: string) =>
      url === "/api/deep-scan" ? jsonResponse(504, {}) : jsonResponse(200, {})
    );
    render(<DocumentAnalyzerTab />);

    fireEvent.click(button("Run Deep Scan"));

    await screen.findByText(/couldn't confirm whether the Deep Scan finished/i);
    expect(localStorage.getItem(jobKey)).toBeTruthy();
    expect(button("Check existing scan").disabled).toBe(false);
    expect(deepScanPosts()).toHaveLength(1);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Document Analyzer completion", () => {

  it("does not show a processing spinner on a completed document while a saved job is recovering", async () => {
    localStorage.setItem("OPA_DOC_ANALYZER_PROGRESS", JSON.stringify({
      organizedFiles: [{
        id: "completed-file", name: "completed.txt", uploadedAt: "Today", mimeType: "text/plain",
        category: "Court Filings", content: "Synthetic evidence", analysisStatus: "completed", analysisReport: REPORT,
      }],
      selectedFileId: "completed-file", selectedReport: REPORT,
    }));
    localStorage.setItem("OPA_ACTIVE_ANALYZER_JOB_ID", "req_1791000000000_abcdef");
    let finish!: (value: ReturnType<typeof jsonResponse>) => void;
    const pending = new Promise<ReturnType<typeof jsonResponse>>(resolve => { finish = resolve; });
    mockApiFetch.mockImplementation(async (url: string) =>
      url.startsWith("/api/analyze/job/") ? pending : jsonResponse(200, {})
    );
    const view = render(<DocumentAnalyzerTab />);
    try {
      await waitFor(() => expect(mockApiFetch.mock.calls.some(([url]) => String(url).startsWith("/api/analyze/job/"))).toBe(true));
      expect(screen.getAllByText("Fast Analysis Complete").length).toBeGreaterThan(0);
      expect(screen.queryByText(/Reconnecting to your analysis on the server|Analyzing key issues/)).toBeNull();
      expect(analyzeCalls()).toHaveLength(0);
    } finally {
      view.unmount();
      finish(jsonResponse(200, { status: "completed", report: REPORT }));
    }
  });

  it("renders the analysis result after upload without a refresh", async () => {
    mockApiFetch.mockImplementation(async (url: string) =>
      url === "/api/analyze" ? jsonResponse(200, REPORT) : jsonResponse(200, { events: [], conflicts: [], openItems: [] })
    );
    const { container } = render(<DocumentAnalyzerTab />);
    await uploadTextFile(container);

    await waitFor(() => expect(analyzeCalls()).toHaveLength(1));
    const body = JSON.parse(analyzeCalls()[0][1].body);
    expect(body.textContent).toContain("A neighbour told me");
    expect(body.mode).toBe("fast");

    expect(await screen.findAllByText(/Affidavit of Society Worker/, {}, { timeout: 5000 })).not.toHaveLength(0);
    expect(screen.getAllByText(/Fast Analysis Complete|Audited & Verified/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Analyzing key issues/)).toBeNull();
  });

  it("shows a non-retryable server reason once instead of retrying and failing silently", async () => {
    mockApiFetch.mockImplementation(async (url: string) =>
      url === "/api/analyze"
        ? jsonResponse(402, {
            code: "FREE_LIMIT_REACHED",
            error: "You've used your free analysis. Upgrade to Pro or Premium for unlimited document analysis.",
          })
        : jsonResponse(200, {})
    );
    const { container } = render(<DocumentAnalyzerTab />);
    await uploadTextFile(container);

    expect(await screen.findAllByText(/You've used your free analysis/, {}, { timeout: 10000 })).not.toHaveLength(0);
    expect(analyzeCalls()).toHaveLength(1); // not retried
    expect(screen.getByRole("alert").textContent).toMatch(/Audit failed/);
  });

  it("retries a retryable access-service outage, then reports the real reason", async () => {
    mockApiFetch.mockImplementation(async (url: string) =>
      url === "/api/analyze"
        ? jsonResponse(503, {
            code: "USAGE_SERVICE_TEMPORARILY_UNAVAILABLE",
            error: "We couldn't verify your analysis access right now. Your document is safe. Please retry in a moment.",
            retryable: true,
          })
        : jsonResponse(200, {})
    );
    const { container } = render(<DocumentAnalyzerTab />);
    await uploadTextFile(container);

    expect(await screen.findAllByText(/couldn't verify your analysis access/, {}, { timeout: 12000 })).not.toHaveLength(0);
    expect(analyzeCalls()).toHaveLength(3);
  }, 15000);

  it("follows the server job when the live stream drops, without sending the analysis again", async () => {
    const enc = new TextEncoder();
    const droppedStream = {
      ok: true,
      status: 200,
      headers: { get: (n: string) => (n.toLowerCase() === "content-type" ? "text/event-stream" : null) },
      body: new ReadableStream({
        start(c) {
          c.enqueue(enc.encode(`data: ${JSON.stringify({ type: "stage", stage: "reviewing_evidence", percent: 45, message: "Reviewing" })}\n\n`));
          c.close(); // connection lost before the "complete" event
        },
      }),
    };
    mockApiFetch.mockImplementation(async (url: string) => {
      if (url === "/api/analyze") return droppedStream;
      if (url.startsWith("/api/analyze/job/")) return jsonResponse(200, { status: "completed", report: REPORT });
      return jsonResponse(200, { events: [], conflicts: [], openItems: [] });
    });
    const { container } = render(<DocumentAnalyzerTab />);
    await uploadTextFile(container);

    expect(await screen.findAllByText(/Affidavit of Society Worker/, {}, { timeout: 8000 })).not.toHaveLength(0);
    expect(analyzeCalls()).toHaveLength(1); // recovered, not re-run
  }, 12000);

  it("polls instead of starting a second run when the server says the analysis is already running", async () => {
    mockApiFetch.mockImplementation(async (url: string) => {
      if (url === "/api/analyze") return jsonResponse(409, { code: "ANALYSIS_IN_PROGRESS", error: "still running" });
      if (url.startsWith("/api/analyze/job/")) return jsonResponse(200, { status: "completed", report: REPORT });
      return jsonResponse(200, { events: [], conflicts: [], openItems: [] });
    });
    const { container } = render(<DocumentAnalyzerTab />);
    await uploadTextFile(container);
    expect(await screen.findAllByText(/Affidavit of Society Worker/, {}, { timeout: 8000 })).not.toHaveLength(0);
    expect(analyzeCalls()).toHaveLength(1);
  }, 12000);

  it("after a reload, recovers a failed job's real reason without starting a new analysis", async () => {
    localStorage.setItem("OPA_ACTIVE_ANALYZER_JOB_ID", "req_1791000000000_abcdef");
    mockApiFetch.mockImplementation(async (url: string) =>
      url.startsWith("/api/analyze/job/")
        ? jsonResponse(200, {
            status: "failed",
            error: { code: "AI_PROVIDER_TEMPORARILY_UNAVAILABLE", message: "The AI analysis engine is temporarily busy.", statusCode: 503, retryable: true },
          })
        : jsonResponse(200, {})
    );
    render(<DocumentAnalyzerTab />);
    await waitFor(() =>
      expect(mockApiFetch.mock.calls.some(([url]) => String(url).startsWith("/api/analyze/job/req_1791000000000_abcdef"))).toBe(true)
    );
    await waitFor(() => expect(localStorage.getItem("OPA_ACTIVE_ANALYZER_JOB_ID")).toBeNull(), { timeout: 5000 });
    expect(analyzeCalls()).toHaveLength(0);
  }, 12000);
});
