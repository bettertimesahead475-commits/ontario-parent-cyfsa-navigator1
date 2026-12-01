// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import CaseAssessmentPanel from "./CaseAssessmentPanel";
import * as apiModule from "../utils/api";

vi.mock("../utils/api", async () => {
  const actual = await vi.importActual<typeof import("../utils/api")>("../utils/api");
  return { ...actual, apiFetch: vi.fn() };
});

const MATTER = "11111111-1111-4111-8111-111111111111";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const VIEW = {
  createdAt: "2026-12-01T10:00:00.000Z",
  sourceCount: 2,
  documentsWithoutText: [],
  unpaginated: [],
  parent: {
    pointCount: 1,
    sections: [{
      category: "rights_concerns",
      entries: [{ text: "No warrant is shown in the record.", basis: "Possible legal concern to check (not a conclusion)", references: ["Synthetic affidavit.txt, page 1, paragraph 2"], category: "rights_concerns" }],
    }],
  },
  professional: [{
    category: "verified_facts",
    entries: [{
      text: "The affidavit says no warrant was produced.",
      basis: "Stated in the document (exact words)",
      quote: "No warrant was produced",
      sources: [{ id: "S2", reference: "Synthetic affidavit.txt, page 1, paragraph 2", text: "No warrant was produced to the respondent." }],
    }],
  }],
};

describe("CaseAssessmentPanel", () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(() => { cleanup(); });

  function open() {
    fireEvent.click(screen.getByRole("button", { name: /case assessment from your documents/i }));
  }

  it("makes no request until the user opens it, then shows that nothing is saved yet", async () => {
    vi.mocked(apiModule.apiFetch).mockResolvedValueOnce(json({ report: null }));
    render(<CaseAssessmentPanel matterId={MATTER} />);
    expect(apiModule.apiFetch).not.toHaveBeenCalled();
    open();
    await waitFor(() => expect(screen.getByText("No saved assessment for this case yet.")).toBeTruthy());
    expect(vi.mocked(apiModule.apiFetch).mock.calls[0][0]).toBe(`/api/workspace/cases/${MATTER}/assessment`);
  });

  it("asks for confirmation before the paid request, then shows the parent view with its references", async () => {
    vi.mocked(apiModule.apiFetch).mockResolvedValueOnce(json({ report: null }));
    render(<CaseAssessmentPanel matterId={MATTER} />);
    open();
    await waitFor(() => screen.getByText("No saved assessment for this case yet."));
    vi.mocked(apiModule.apiFetch).mockResolvedValueOnce(json({ reused: false, ...VIEW }));

    fireEvent.click(screen.getByRole("button", { name: "Generate assessment" }));
    expect(apiModule.apiFetch).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/uses one assessment credit/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Confirm and use one credit" }));
    await waitFor(() => screen.getByText("No warrant is shown in the record."));
    const [, init] = vi.mocked(apiModule.apiFetch).mock.calls[1];
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body)).requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(screen.getByText("Synthetic affidavit.txt, page 1, paragraph 2")).toBeTruthy();
    expect(screen.getByText("Rights concerns")).toBeTruthy();
  });

  it("shows the server's plain message when the paid request is refused, and does not show a result", async () => {
    vi.mocked(apiModule.apiFetch).mockResolvedValueOnce(json({ report: null }));
    render(<CaseAssessmentPanel matterId={MATTER} />);
    open();
    await waitFor(() => screen.getByText("No saved assessment for this case yet."));
    vi.mocked(apiModule.apiFetch).mockResolvedValueOnce(json({ code: "ALLOWANCE_USED", error: "You have used this month's assessments. Nothing was charged." }, 402));

    fireEvent.click(screen.getByRole("button", { name: "Generate assessment" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm and use one credit" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Nothing was charged"));
    expect(screen.queryByText("No warrant is shown in the record.")).toBeNull();
  });

  it("switches to the professional brief, which keeps the quotation and the full source text", async () => {
    vi.mocked(apiModule.apiFetch).mockResolvedValueOnce(json(VIEW));
    render(<CaseAssessmentPanel matterId={MATTER} />);
    open();
    await waitFor(() => screen.getByText("No warrant is shown in the record."));
    fireEvent.click(screen.getByRole("button", { name: "Professional brief" }));
    expect(screen.getByText("No warrant was produced")).toBeTruthy();
    expect(screen.getByText("No warrant was produced to the respondent.")).toBeTruthy();
  });

  it("downloads the chosen view as a PDF, using the bundled Unicode fonts", async () => {
    vi.mocked(apiModule.apiFetch).mockResolvedValueOnce(json(VIEW));
    const fontFiles = new Map([
      ["/fonts/LiberationSans-Regular.ttf", "LiberationSans-Regular.ttf"],
      ["/fonts/LiberationSans-Bold.ttf", "LiberationSans-Bold.ttf"],
    ]);
    const fetched: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const file = fontFiles.get(String(url));
      if (!file) return new Response("not found", { status: 404 });
      fetched.push(String(url));
      return new Response(readFileSync(resolve(process.cwd(), "public/fonts", file)));
    }));
    const created: Blob[] = [];
    const createObjectURL = vi.fn((blob: Blob) => { created.push(blob); return "blob:synthetic"; });
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

    render(<CaseAssessmentPanel matterId={MATTER} />);
    open();
    await waitFor(() => screen.getByText("No warrant is shown in the record."));
    fireEvent.click(screen.getByRole("button", { name: /download pdf \(parent view\)/i }));

    await waitFor(() => expect(created).toHaveLength(1));
    expect(fetched).toEqual(["/fonts/LiberationSans-Regular.ttf", "/fonts/LiberationSans-Bold.ttf"]);
    expect(click).toHaveBeenCalled();
    expect(created[0].type).toBe("application/pdf");
    expect(created[0].size).toBeGreaterThan(500);
    click.mockRestore();
    vi.unstubAllGlobals();
  });

  it("offers the HTML copy as well, for a parent who wants to open it in a browser", async () => {
    vi.mocked(apiModule.apiFetch).mockResolvedValueOnce(json(VIEW));
    const created: Blob[] = [];
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: vi.fn((blob: Blob) => { created.push(blob); return "blob:synthetic"; }) });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

    render(<CaseAssessmentPanel matterId={MATTER} />);
    open();
    await waitFor(() => screen.getByText("No warrant is shown in the record."));
    fireEvent.click(screen.getByRole("button", { name: "Download HTML copy" }));

    expect(created).toHaveLength(1);
    expect(created[0].type).toBe("text/html;charset=utf-8");
    expect(await created[0].text()).toContain("No warrant is shown in the record.");
    click.mockRestore();
  });
});
