// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import CaseItemsPanel from "./CaseItemsPanel";
import * as apiModule from "../utils/api";

vi.mock("../utils/api", async () => {
  const actual = await vi.importActual<typeof import("../utils/api")>("../utils/api");
  return { ...actual, apiFetch: vi.fn() };
});

const MATTER = "11111111-1111-4111-8111-111111111111";
const ITEM_ID = "22222222-2222-4222-8222-222222222222";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const items = [
  {
    id: ITEM_ID, kind: "PROCEDURAL_CONCERN", title: "Procedural Defect", description: "The affidavit does not state the legal authority.",
    quote: "No warrant was produced to the Respondent.", verification: "VERBATIM_IN_DOCUMENT", date: null,
    location: { page: 3, paragraph: 6 }, suggestedAction: "Ask your lawyer.", analysisMode: "basic", conflictOf: null, parentNote: null,
  },
  {
    id: "33333333-3333-4333-8333-333333333333", kind: "EVENT", title: "5 March 2026", description: "Child A was taken to a place of safety.",
    quote: null, verification: "ANALYZER_ASSERTION", date: "5 March 2026", location: { page: 3, paragraph: null },
    suggestedAction: null, analysisMode: "deep", conflictOf: null, parentNote: null,
  },
];

describe("CaseItemsPanel", () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(() => cleanup());

  it("groups points under plain headings, with the exact wording and its place in the document", async () => {
    (apiModule.apiFetch as any).mockResolvedValue(json({ items }));
    render(<CaseItemsPanel matterId={MATTER} />);
    expect(await screen.findByText("Possible procedural problems")).toBeDefined();
    expect(screen.getByText("“No warrant was produced to the Respondent.”")).toBeDefined();
    expect(screen.getByText("From page 3, paragraph 6")).toBeDefined();
    expect(screen.getByText("The exact words appear in the document.")).toBeDefined();
    expect(screen.getByText("Key dates and events")).toBeDefined();
    expect(screen.getByText("This is the analyzer's summary. Check it against the document.")).toBeDefined();
  });

  it("never shows internal identifiers to the parent", async () => {
    (apiModule.apiFetch as any).mockResolvedValue(json({ items }));
    render(<CaseItemsPanel matterId={MATTER} />);
    await screen.findByText("Possible procedural problems");
    const text = document.body.textContent ?? "";
    expect(text).not.toContain(MATTER);
    expect(text).not.toContain(ITEM_ID);
    expect(text).not.toMatch(/\brf\d+\b/);
  });

  it("saves the parent's own note through the owner-scoped route and shows it", async () => {
    (apiModule.apiFetch as any).mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === "PATCH") return json({ item: {} });
      return json({ items });
    });
    render(<CaseItemsPanel matterId={MATTER} />);
    fireEvent.click((await screen.findAllByText("Add a note"))[0]);
    fireEvent.change(screen.getByLabelText("Your note"), { target: { value: "Ask about the warrant on the call." } });
    fireEvent.click(screen.getByRole("button", { name: "Save note" }));
    await waitFor(() => expect(screen.getByText("Ask about the warrant on the call.")).toBeDefined());
    const patch = (apiModule.apiFetch as any).mock.calls.find((c: any[]) => c[1]?.method === "PATCH");
    expect(patch[0]).toBe(`/api/workspace/cases/${MATTER}/items/${ITEM_ID}`);
    expect(JSON.parse(patch[1].body)).toEqual({ parentNote: "Ask about the warrant on the call." });
  });

  it("explains when no analysis has reached the case yet", async () => {
    (apiModule.apiFetch as any).mockResolvedValue(json({ items: [] }));
    render(<CaseItemsPanel matterId={MATTER} />);
    expect(await screen.findByText(/will appear here after you run a Basic Review or Deep Scan/)).toBeDefined();
  });

  it("reports a plain error when the points cannot be loaded", async () => {
    (apiModule.apiFetch as any).mockResolvedValue(json({ code: "X" }, 503));
    render(<CaseItemsPanel matterId={MATTER} />);
    expect((await screen.findByRole("alert")).textContent).toContain("could not be loaded");
  });

  it("lists saved originals and removes one only after a second confirmation, then reloads the points", async () => {
    const DOC_ID = "44444444-4444-4444-8444-444444444444";
    const docs = [{ id: DOC_ID, filename: "synthetic-affidavit.pdf", mimeType: "application/pdf", sizeBytes: 100, createdAt: "2026-12-04T00:00:00Z" }];
    let deleted = false;
    (apiModule.apiFetch as any).mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") { deleted = true; return json({ deleted: true }); }
      if (url.endsWith("/documents")) return json({ items: deleted ? [] : docs });
      return json({ items: deleted ? [] : items });
    });
    render(<CaseItemsPanel matterId={MATTER} />);
    expect(await screen.findByText("synthetic-affidavit.pdf")).toBeDefined();
    fireEvent.click(screen.getByText("Delete"));
    expect(screen.queryByText("Yes, delete")).not.toBeNull();
    expect((apiModule.apiFetch as any).mock.calls.some(([, init]: any[]) => init?.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getByText("Yes, delete"));
    await waitFor(() => expect(screen.queryByText("synthetic-affidavit.pdf")).toBeNull());
    const deleteCall = (apiModule.apiFetch as any).mock.calls.find(([, init]: any[]) => init?.method === "DELETE");
    expect(deleteCall[0]).toBe(`/api/workspace/cases/${MATTER}/documents/${DOC_ID}`);
    expect(await screen.findByText(/were removed from this case/)).toBeDefined();
  });
});
