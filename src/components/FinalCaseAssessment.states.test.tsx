/**
 * @vitest-environment jsdom
 */
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const MATTER = { id: "11111111-1111-4111-8111-111111111111", title: "Synthetic matter" };
type Reply = { ok: boolean; body: unknown };
let matterReply: Reply = { ok: true, body: { report: null } };
const apiFetch = vi.fn(async (url: string) => {
  const reply = !url.includes("matterId=") ? { ok: true, body: { matters: [MATTER] } } : matterReply;
  return { ok: reply.ok, json: async () => reply.body };
});
vi.mock("../utils/api", () => ({ apiFetch: (url: string) => apiFetch(url) }));
const { default: FinalCaseAssessment } = await import("./FinalCaseAssessment");

afterEach(() => cleanup());

async function openMatter() {
  render(<FinalCaseAssessment />);
  fireEvent.click(screen.getByRole("button", { name: "Final Case Assessment" }));
  await screen.findByRole("option", { name: MATTER.title });
  fireEvent.change(await screen.findByLabelText("Assessment matter"), { target: { value: MATTER.id } });
}

describe("Earlier Final Case Assessment: empty and error states (read-only)", () => {
  it("says when a matter has no earlier report, instead of showing nothing", async () => {
    matterReply = { ok: true, body: { report: null } };
    await openMatter();
    expect((await screen.findByRole("status")).textContent).toContain("No earlier assessment is saved for this matter.");
  });

  it("explains a known API error code in plain words, with no doubled full stop", async () => {
    matterReply = { ok: false, body: { code: "INDIVIDUAL_CASE_ACCESS_REQUIRED", error: "INDIVIDUAL CASE ACCESS REQUIRED", retryable: false } };
    await openMatter();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Your saved reports need active Individual Case Access.");
  });

  it("falls back to the server's wording for an unknown code", async () => {
    matterReply = { ok: false, body: { code: "SOMETHING_NEW", error: "Assessment could not be completed. Retry safely." } };
    await openMatter();
    expect((await screen.findByRole("alert")).textContent).toBe("Assessment could not be completed. Retry safely.");
  });

  it("points to the Case Workspace for new assessments, and offers no generate or upload control", async () => {
    matterReply = { ok: true, body: { report: null } };
    await openMatter();
    await screen.findByRole("status");
    expect(screen.queryByRole("button", { name: /generate/i })).toBeNull();
    expect(screen.queryByLabelText("Add a text document to this matter")).toBeNull();
    expect(screen.getByRole("link", { name: "Case Workspace" }).getAttribute("href")).toBe("/case-workspace");
  });

  it("does not print an invalid date or a blank source when saved values are missing", async () => {
    matterReply = {
      ok: true,
      body: {
        report: {
          reportId: "r1", matterId: MATTER.id, title: MATTER.title, allowance: "",
          sources: [{ id: "s-a", document: "affidavit.txt", version: "v1", page: 1, text: "Synthetic source text." }],
          sections: { overview: [{ text: "Synthetic point.", sources: ["s-a", "s-missing"] }], chronology: [], conflicts: [], gaps: [], questions: [] },
        },
      },
    };
    await openMatter();
    expect(await screen.findByText("Saved Not recorded")).toBeTruthy();
    expect(screen.queryByText(/Invalid Date/)).toBeNull();
    expect(screen.getByText("affidavit.txt, p. 1")).toBeTruthy();
    expect(screen.getByText("Source s-missing (not in the saved source list)")).toBeTruthy();
  });
});
