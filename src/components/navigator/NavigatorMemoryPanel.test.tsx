// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import NavigatorMemoryPanel, { type MemoryNote } from "./NavigatorMemoryPanel";
import * as apiModule from "../../utils/api";

vi.mock("../../utils/api", async () => {
  const actual = await vi.importActual<typeof import("../../utils/api")>("../../utils/api");
  return { ...actual, apiFetch: vi.fn() };
});

const CASE = "22222222-2222-4222-8222-222222222222";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const retracted: MemoryNote = {
  id: "66666666-6666-4666-8666-666666666666", caseId: CASE, category: "fact", content: "Synthetic retracted note", assertion: "stated",
  attributedTo: null, confidence: 0.9, verification: "user_reported", status: "retracted", source: "user_stated", sourceQuote: "synthetic words",
  sourceSessionId: null, supportingDocumentIds: [], supersedes: null, supersededBy: null, conflictsWith: [], version: 2, createdAt: "t", updatedAt: "t",
};

afterEach(() => { cleanup(); vi.clearAllMocks(); vi.restoreAllMocks(); });

function serve(list: () => Response, del: () => Response) {
  const calls: Array<[string, string]> = [];
  vi.mocked(apiModule.apiFetch).mockImplementation(async (url: string, init?: RequestInit) => {
    calls.push([init?.method ?? "GET", url]);
    return init?.method === "DELETE" ? del() : list();
  });
  return calls;
}

describe("NavigatorMemoryPanel forget-all", () => {
  it("is offered with zero active notes and deletes the remaining history for the case", async () => {
    let items: MemoryNote[] = [retracted];
    const calls = serve(() => json({ items }), () => { const deleted = items.length; items = []; return json({ deleted }); });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<NavigatorMemoryPanel caseId={CASE} refreshKey={0} onClose={() => {}} />);
    await screen.findByText("Nothing saved yet.");
    fireEvent.click(screen.getByRole("button", { name: "Forget everything for this case" }));
    await screen.findByText("Everything was forgotten.");
    expect(calls).toContainEqual(["DELETE", `/api/v2/navigator-memory?all=true&case_id=${CASE}`]);
    expect(window.confirm).toHaveBeenCalledWith(expect.stringMatching(/earlier versions and your quoted words/));
  });

  it("stays available when loading failed, and says so when there was nothing to forget", async () => {
    serve(() => json({ error: "CASE_NOT_FOUND", message: "That case was not found in your account." }, 404), () => json({ deleted: 0 }));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<NavigatorMemoryPanel caseId={null} refreshKey={0} onClose={() => {}} />);
    await screen.findByText("That case was not found in your account.");
    fireEvent.click(screen.getByRole("button", { name: "Forget everything in your general notes" }));
    await screen.findByText("Nothing was saved, so there was nothing to forget.");
  });

  it("shows the server's reason when a delete is refused", async () => {
    serve(() => json({ items: [] }), () => json({ error: "MEMORY_UNAVAILABLE", message: "Memory could not be reached. Try again shortly." }, 503));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<NavigatorMemoryPanel caseId={CASE} refreshKey={0} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Forget everything for this case" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Memory could not be reached. Try again shortly."));
  });
});
