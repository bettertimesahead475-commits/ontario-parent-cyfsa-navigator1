// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import CaseReviewSections from "./CaseReviewSections";
import * as apiModule from "../utils/api";
import type { ReviewItem } from "../utils/caseWorkspace/caseReview";

vi.mock("../utils/api", async () => {
  const actual = await vi.importActual<typeof import("../utils/api")>("../utils/api");
  return { ...actual, apiFetch: vi.fn() };
});

const MATTER = "11111111-1111-4111-8111-111111111111";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const names = new Map([["doc-a", "Synthetic affidavit.txt"], ["doc-b", "Synthetic letter.txt"]]);

const items: ReviewItem[] = [
  { id: "e1", kind: "EVENT", title: "Child A taken to place of safety", description: "Child A was taken to a place of safety", quote: "taken to a place of safety on March 5", verification: "VERBATIM_IN_DOCUMENT", date: "2026-03-05", location: { page: 3, paragraph: 2 }, documentId: "doc-a" },
  { id: "e2", kind: "EVENT", title: "Child A taken to place of safety", description: "Child A was taken to a place of safety", quote: "taken to a place of safety on March 7", verification: "VERBATIM_IN_DOCUMENT", date: "2026-03-07", location: { page: 1, paragraph: 4 }, documentId: "doc-b" },
  { id: "q1", kind: "QUESTION_FOR_LAWYER", title: "Question", description: "Can the temporary order be varied?", quote: null, verification: "ANALYZER_ASSERTION", date: null, location: { page: null, paragraph: null }, documentId: "doc-a" },
];

describe("CaseReviewSections", () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(() => cleanup());

  it("shows the two dates side by side, labelled for review and never as proven", async () => {
    render(<CaseReviewSections matterId={MATTER} items={items} documentNames={names} today="2026-12-01" />);
    expect(await screen.findByText("The documents give different dates for the same event. Needs review.")).toBeDefined();
    expect(screen.getByText(/Synthetic affidavit\.txt, page 3, paragraph 2/)).toBeDefined();
    expect(screen.getByText(/Synthetic letter\.txt, page 1, paragraph 4/)).toBeDefined();
    // The page's own disclaimer says these are not proven contradictions; no label may assert one.
    expect(screen.queryByText(/^proven contradiction/i)).toBeNull();
    expect(screen.queryByText(/^contradiction/i)).toBeNull();
  });

  it("lists an open item with no status until the parent marks it", () => {
    render(<CaseReviewSections matterId={MATTER} items={items} documentNames={names} today="2026-12-01" />);
    expect(screen.getByText("Open items")).toBeDefined();
    expect(screen.getByText("Your status: Not yet marked")).toBeDefined();
  });

  it("saves the parent's status through the owner-scoped route and shows it", async () => {
    (apiModule.apiFetch as any).mockResolvedValue(json({ item: {} }));
    render(<CaseReviewSections matterId={MATTER} items={items} documentNames={names} today="2026-12-01" />);
    fireEvent.click(screen.getByRole("button", { name: "Disputed by me" }));
    await waitFor(() => expect(screen.getByText("Your status: Disputed by me")).toBeDefined());
    const [url, init] = (apiModule.apiFetch as any).mock.calls[0];
    expect(url).toBe(`/api/workspace/cases/${MATTER}/items/q1`);
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body)).toEqual({ parentStatus: "disputed" });
  });

  it("keeps the status and reports a plain error when saving fails", async () => {
    (apiModule.apiFetch as any).mockResolvedValue(json({ code: "X" }, 503));
    render(<CaseReviewSections matterId={MATTER} items={items} documentNames={names} today="2026-12-01" />);
    fireEvent.click(screen.getByRole("button", { name: "Completed" }));
    expect((await screen.findByRole("alert")).textContent).toContain("could not be saved");
    expect(screen.getByText("Your status: Not yet marked")).toBeDefined();
  });

  it("renders nothing when there is nothing to review", () => {
    const { container } = render(<CaseReviewSections matterId={MATTER} items={[]} documentNames={names} today="2026-12-01" />);
    expect(container.textContent).toBe("");
  });
});
