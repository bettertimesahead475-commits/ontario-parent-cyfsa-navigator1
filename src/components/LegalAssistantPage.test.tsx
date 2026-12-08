/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  current: { currentUser: { uid: "qa-owner" } },
  initialCase: vi.fn(),
}));
vi.mock("../utils/api", () => ({ apiFetch: mocks.fetch }));
vi.mock("../utils/firebase", () => ({ auth: mocks.current }));
vi.mock("firebase/auth", () => ({ onAuthStateChanged: () => () => {} }));
vi.mock("../utils/caseWorkspace/localWorkspace", () => ({ readLocalSelectedCase: mocks.initialCase }));
vi.mock("./LegalChatPanel", () => ({ default: () => <p>General legal chat</p> }));
vi.mock("./WorkspaceLegalReviewPanel", () => ({ default: ({ caseId }: { caseId: string }) => <p>Document chat for {caseId}</p> }));

import LegalAssistantPage from "./LegalAssistantPage";

beforeEach(() => {
  window.history.replaceState(null, "", "/legal-chat");
  vi.stubEnv("VITE_LEGAL_CHAT_CASE_REVIEW_ENABLED", "true");
  mocks.fetch.mockReset().mockResolvedValue(Response.json({ items: [
    { id: "case-1", title: "First fictional case" }, { id: "case-2", title: "Second fictional case" },
  ] }));
  mocks.initialCase.mockReset().mockReturnValue("case-2");
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

describe("Legal Assistant case entry", () => {
  it("opens the parent's current owned case and switches without mixing the general chat", async () => {
    render(<LegalAssistantPage />);
    expect(await screen.findByText("Document chat for case-2")).toBeTruthy();
    expect(mocks.fetch).toHaveBeenCalledWith("/api/workspace/cases", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    const select = screen.getByRole("combobox", { name: "Case to discuss" });
    fireEvent.change(select, { target: { value: "case-1" } });
    expect(screen.getByText("Document chat for case-1")).toBeTruthy();
    expect(screen.queryByText("Document chat for case-2")).toBeNull();
    fireEvent.change(select, { target: { value: "" } });
    expect(screen.getByText("General legal chat")).toBeTruthy();
    expect(screen.queryByText(/Document chat for/)).toBeNull();
  });

  it("does not mount a document chat for a stale case that is not in the owner's live list", async () => {
    mocks.initialCase.mockReturnValue("unknown-case");
    render(<LegalAssistantPage />);
    await screen.findByText("General legal chat");
    expect(screen.queryByText(/Document chat for/)).toBeNull();
    expect(screen.queryByRole("option", { name: "unknown-case" })).toBeNull();
  });

  it("opens the explicit no-case path without loading the Binder list or a prior case", () => {
    window.history.replaceState(null, "", "/legal-chat?scope=general");
    render(<LegalAssistantPage />);
    expect(screen.getByText("General legal chat")).toBeTruthy();
    expect(screen.queryByText(/Document chat for/)).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Case to discuss" })).toBeNull();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.initialCase).not.toHaveBeenCalled();
  });
});
