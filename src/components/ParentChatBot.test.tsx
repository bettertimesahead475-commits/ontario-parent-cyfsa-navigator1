// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("../utils/firebase", () => ({
  auth: {
    currentUser: { uid: "u1" },
    onAuthStateChanged: (cb: (u: any) => void) => { cb({ uid: "u1" }); return () => {}; },
  },
}));
vi.mock("firebase/auth", () => ({
  onAuthStateChanged: (_auth: unknown, cb: (u: any) => void) => { cb({ uid: "u1" }); return () => {}; },
}));
vi.mock("../utils/api", async () => {
  const actual = await vi.importActual<any>("../utils/api");
  return { ...actual, apiFetch: vi.fn() };
});

import ParentChatBot from "./ParentChatBot";
import * as api from "../utils/api";
import { ASSISTANT_DISCLAIMER } from "../../shared/caseAssistant";

const CASE_ID = "11111111-1111-4111-8111-111111111111";
const affidavit = "[Page 3]\n6. No warrant was produced to the Respondent.";

function respond(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

describe("Case Assistant chat window", () => {
  let calls: { url: string; body: any }[];

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("OPA_DOC_ANALYZER_PROGRESS_u1", JSON.stringify({ organizedFiles: [{ name: "Affidavit (synthetic).pdf", content: affidavit }] }));
    localStorage.setItem("OPA_KEEP_ME", "still here");
    Element.prototype.scrollIntoView = vi.fn();
    calls = [];
    (api.apiFetch as any).mockImplementation(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url === "/api/review-matters") return respond({ items: [{ id: CASE_ID, title: "My CAS case" }], next: null });
      if (url === "/api/case-assistant") {
        return respond({
          answer: `The affidavit says no warrant was produced [S1].\n\n${ASSISTANT_DISCLAIMER}`,
          sources: [{ id: "S1", type: "passage", documentKey: "doc-0000abcd", documentName: "Affidavit (synthetic).pdf", page: 3, text: "6. No warrant was produced to the Respondent." }],
          suggestions: [{ kind: "QUESTION_FOR_LAWYER", label: "Question for your lawyer", title: "Ask about the removal without a warrant", details: "The worker says no warrant was produced.", quote: "No warrant was produced to the Respondent.", date: "", sourceIds: ["S1"], documentKey: "doc-0000abcd", documentName: "Affidavit (synthetic).pdf", page: 3 }],
          grounded: true, documentCount: 1, findingCount: 0,
        });
      }
      if (url === `/api/workspace/cases/${CASE_ID}/items`) return respond({ item: { id: "item-1" }, duplicate: false }, 201);
      return respond({}, 404);
    });
  });

  afterEach(() => cleanup());

  it("answers from the parent's documents with sources, and saves a suggestion only after confirmation", async () => {
    render(<ParentChatBot />);
    fireEvent.click(screen.getByLabelText("Open the Case Assistant"));
    await screen.findByRole("option", { name: "My CAS case" });

    fireEvent.change(screen.getByLabelText("Your question"), { target: { value: "Was there a warrant?" } });
    fireEvent.click(screen.getByLabelText("Send"));

    await screen.findByText("Ask about the removal without a warrant");
    const ask = calls.find(c => c.url === "/api/case-assistant")!;
    expect(ask.body).toMatchObject({ query: "Was there a warrant?", caseId: CASE_ID });
    expect(ask.body.documents[0]).toMatchObject({ name: "Affidavit (synthetic).pdf", text: affidavit });

    fireEvent.click(screen.getByText("S1"));
    expect(await screen.findByText(/document text/)).toBeTruthy();

    fireEvent.click(screen.getByText("Save to case"));
    expect(calls.some(c => c.url.includes("/items"))).toBe(false);
    expect(screen.getByText(/Save this to/)).toBeTruthy();
    fireEvent.click(screen.getByText("Yes, save"));
    await screen.findByText("Saved to My CAS case.");
    const saved = calls.find(c => c.url === `/api/workspace/cases/${CASE_ID}/items`)!;
    expect(saved.body).toMatchObject({ kind: "QUESTION_FOR_LAWYER", title: "Ask about the removal without a warrant", page: 3, documentKey: "doc-0000abcd" });
  });

  it("reports a save against the case it went to, even after switching cases", async () => {
    const OTHER = "22222222-2222-4222-8222-222222222222";
    const base = (api.apiFetch as any).getMockImplementation();
    (api.apiFetch as any).mockImplementation(async (url: string, init?: RequestInit) =>
      url === "/api/review-matters"
        ? respond({ items: [{ id: CASE_ID, title: "My CAS case" }, { id: OTHER, title: "Second case" }], next: null })
        : base(url, init));
    render(<ParentChatBot />);
    fireEvent.click(screen.getByLabelText("Open the Case Assistant"));
    await screen.findByRole("option", { name: "Second case" });
    fireEvent.change(screen.getByLabelText("Case"), { target: { value: CASE_ID } });
    fireEvent.change(screen.getByLabelText("Your question"), { target: { value: "Was there a warrant?" } });
    fireEvent.click(screen.getByLabelText("Send"));
    await screen.findByText("Ask about the removal without a warrant");
    fireEvent.click(screen.getByText("Save to case"));
    fireEvent.click(screen.getByText("Yes, save"));
    await screen.findByText("Saved to My CAS case.");

    fireEvent.change(screen.getByLabelText("Case"), { target: { value: OTHER } });
    await waitFor(() => expect(screen.queryByText("Saved to My CAS case.")).toBeNull());
    expect(screen.queryByText("Saved to Second case.")).toBeNull();
    // Each case keeps its own conversation, so the first case's question and answer stay with it.
    expect(screen.queryByText("Was there a warrant?")).toBeNull();
    expect(screen.queryByText("Ask about the removal without a warrant")).toBeNull();

    fireEvent.change(screen.getByLabelText("Case"), { target: { value: CASE_ID } });
    expect(await screen.findByText("Saved to My CAS case.")).toBeTruthy();
    expect(screen.getByText("Was there a warrant?")).toBeTruthy();
  });

  it("clearing the chat clears only the conversation", async () => {
    render(<ParentChatBot />);
    fireEvent.click(screen.getByLabelText("Open the Case Assistant"));
    fireEvent.change(screen.getByLabelText("Your question"), { target: { value: "Was there a warrant?" } });
    fireEvent.click(screen.getByLabelText("Send"));
    await screen.findByText("Ask about the removal without a warrant");

    fireEvent.click(screen.getByLabelText("Clear this conversation"));
    fireEvent.click(screen.getByLabelText("Clear this conversation"));
    await waitFor(() => expect(screen.queryByText("Ask about the removal without a warrant")).toBeNull());
    expect(localStorage.getItem("OPA_KEEP_ME")).toBe("still here");
    expect(localStorage.getItem("OPA_DOC_ANALYZER_PROGRESS_u1")).not.toBeNull();
  });

  it("shows a plain message when the assistant cannot answer", async () => {
    (api.apiFetch as any).mockImplementation(async (url: string) =>
      url === "/api/review-matters" ? respond({ items: [] }) : respond({ error: "GEMINI_API_KEY missing" }, 500));
    render(<ParentChatBot />);
    fireEvent.click(screen.getByLabelText("Open the Case Assistant"));
    fireEvent.change(screen.getByLabelText("Your question"), { target: { value: "hello" } });
    fireEvent.click(screen.getByLabelText("Send"));
    await screen.findByText("The assistant could not answer just now. Please try again in a moment.");
    expect(screen.queryByText(/API_KEY/)).toBeNull();
  });
});

describe("Legal Assistant page", () => {
  beforeEach(() => {
    localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
    (api.apiFetch as any).mockImplementation(async (url: string) => {
      if (url === "/api/review-matters") return respond({ items: [], next: null });
      if (url === "/api/case-assistant") {
        return respond({ answer: `Here is an easy dinner idea.\n\n${ASSISTANT_DISCLAIMER}`, sources: [], suggestions: [], grounded: false, documentCount: 0, findingCount: 0 });
      }
      return respond({}, 404);
    });
  });
  afterEach(() => cleanup());

  it("opens the assistant in the page, with the not-legal-advice notice and no floating button", async () => {
    const { default: LegalAssistantPage } = await import("./LegalAssistantPage");
    render(<LegalAssistantPage />);
    expect(screen.getByRole("heading", { level: 1, name: "Legal Assistant" })).toBeTruthy();
    expect(screen.getAllByText(/not legal advice/i).length).toBeGreaterThan(0);
    expect(screen.getByRole("region", { name: /Case Assistant/i })).toBeTruthy();
    expect(screen.queryByLabelText("Open the Case Assistant")).toBeNull();
    expect(screen.queryByRole("button", { name: /close/i })).toBeNull();
  });

  it("holds a general conversation with no documents, without a no-documents warning", async () => {
    const { default: LegalAssistantPage } = await import("./LegalAssistantPage");
    render(<LegalAssistantPage />);
    fireEvent.change(screen.getByPlaceholderText("Ask me anything..."), { target: { value: "Can you suggest an easy dinner?" } });
    fireEvent.submit(screen.getByPlaceholderText("Ask me anything...").closest("form")!);
    await waitFor(() => expect(screen.getByText(/easy dinner idea/)).toBeTruthy());
    expect(screen.queryByText(/nothing in your documents matched/i)).toBeNull();
  });
});
