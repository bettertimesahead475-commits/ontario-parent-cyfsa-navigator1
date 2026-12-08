/**
 * @vitest-environment jsdom
 */
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockApiFetch, mockList, mockAuth, authListeners } = vi.hoisted(() => ({
  mockApiFetch: vi.fn(),
  mockList: vi.fn(),
  mockAuth: { currentUser: { uid: "owner-a" } as { uid: string } | null },
  authListeners: new Set<() => void>(),
}));

vi.mock("../utils/api", () => ({ apiFetch: mockApiFetch }));
vi.mock("../utils/firebase", () => ({ auth: mockAuth }));
vi.mock("firebase/auth", () => ({
  onAuthStateChanged: (_auth: unknown, cb: () => void) => {
    authListeners.add(cb);
    return () => authListeners.delete(cb);
  },
}));
vi.mock("../utils/caseWorkspace/localWorkspace", () => ({
  listBrowserWorkspaceDocuments: mockList,
  LOCAL_WORKSPACE_EVENT: "cyfsa-local-workspace-changed",
}));

import WorkspaceLegalReviewPanel from "./WorkspaceLegalReviewPanel";

const CASE = "case-a";
const CONSENT = /I agree to send the selected files’ extracted text/i;
const SEND = "Review selected documents";
const documentRow = (key: string, filename: string, extractedText: string, caseId: string | null = CASE, owner = "owner-a") =>
  ({ key, filename, extractedText, caseId, owner, originalContent: "ORIGINAL_BYTES_DO_NOT_SEND" });
const response = {
  answer: "Check when the notice was actually delivered. <img src=x onerror=alert(1)>",
  points: [{ label: "Timing", text: "The notice date and delivery date may differ.", document: "affidavit.txt", location: "Page 2", quote: "The notice was delivered on Tuesday." }],
  legalSources: [
    { section: "CYFSA s. 90", url: "https://www.ontario.ca/laws/statute/17c14#BK90" },
    { section: "Bad script link", url: "javascript:alert(1)" },
    { section: "Bad host link", url: "https://ontario.ca.evil.example/laws/statute/17c14" },
  ],
  nextStep: { action: "Find the filed service record.", why: "It shows what date the worker recorded." },
  ahead: { question: "Which date appears in the service record?", answer: "The selected file does not show it." },
  disclaimer: "Legal information, not legal advice.",
};
const json = (value = response, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "Content-Type": "application/json" },
});
const choose = (label: RegExp) => fireEvent.click(screen.getByRole("checkbox", { name: label }));
const question = (value: string) => fireEvent.change(screen.getByRole("textbox", { name: "Your question" }), { target: { value } });
const send = () => fireEvent.click(screen.getByRole("button", { name: SEND }));
const requestBody = (i: number) => JSON.parse(mockApiFetch.mock.calls[i][1].body);

beforeEach(() => {
  vi.stubEnv("VITE_LEGAL_CHAT_CASE_REVIEW_ENABLED", "true");
  mockAuth.currentUser = { uid: "owner-a" };
  mockApiFetch.mockReset().mockImplementation(async () => json());
  mockList.mockReset().mockResolvedValue([
    documentRow("a", "affidavit.txt", "\nExact affidavit text.\n"),
    documentRow("b", "not selected.txt", "UNSELECTED_TEXT_DO_NOT_SEND"),
    documentRow("c", "other case.txt", "Other case text", "case-b"),
    documentRow("d", "unassigned.txt", "Unassigned text", null),
    documentRow("e", "other owner.txt", "Other owner text", CASE, "owner-b"),
    documentRow("f", "no OCR.pdf", "    "),
    documentRow("g", "raw bytes.pdf", "JVBERAAAAABBBBBB"),
  ]);
});

afterEach(() => {
  cleanup();
  authListeners.clear();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("browser case Legal Assistant", () => {
  it("is not mounted, does not read files or send anything when the flag is off or no case is active", () => {
    vi.stubEnv("VITE_LEGAL_CHAT_CASE_REVIEW_ENABLED", "false");
    const view = render(<WorkspaceLegalReviewPanel caseId={CASE} />);
    expect(screen.queryByRole("region")).toBeNull();
    vi.stubEnv("VITE_LEGAL_CHAT_CASE_REVIEW_ENABLED", "true");
    view.rerender(<WorkspaceLegalReviewPanel caseId="" />);
    expect(screen.queryByRole("region")).toBeNull();
    expect(mockList).not.toHaveBeenCalled();
    expect(mockApiFetch).not.toHaveBeenCalled();
  });

  it("keeps dictation local and reconfirms selected-document consent after the draft changes", async () => {
    let current: { onresult?: (event: unknown) => void } = {};
    const start = vi.fn();
    class FakeSpeechRecognition {
      constructor() { current = this; }
      onresult?: (event: unknown) => void;
      onstart?: () => void;
      onend?: () => void;
      start() { start(); this.onstart?.(); }
      stop() { this.onend?.(); }
      abort() {}
    }
    vi.stubGlobal("webkitSpeechRecognition", FakeSpeechRecognition);
    render(<WorkspaceLegalReviewPanel caseId={CASE} />);
    await screen.findByRole("checkbox", { name: /^affidavit\.txt/ });
    choose(/^affidavit\.txt/);
    question("Which dates");
    choose(CONSENT);
    expect(start).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Start dictation" }));
    act(() => current.onresult?.({ resultIndex: 0, results: [{ 0: { transcript: "should I verify?" }, isFinal: true }] }));
    fireEvent.click(screen.getByRole("button", { name: "Stop dictation" }));
    const textbox = screen.getByRole("textbox", { name: "Your question" }) as HTMLTextAreaElement;
    expect(textbox.value).toBe("Which dates should I verify?");
    expect((screen.getByRole("checkbox", { name: CONSENT }) as HTMLInputElement).checked).toBe(false);
    fireEvent.keyDown(textbox, { key: "Enter" });
    send();
    expect(mockApiFetch).not.toHaveBeenCalled();
    choose(CONSENT);
    fireEvent.keyDown(textbox, { key: "Enter" });
    expect(mockApiFetch).not.toHaveBeenCalled();
    send();
    expect(requestBody(0)).toEqual({ question: "Which dates should I verify?", documents: [{ name: "affidavit.txt", text: "\nExact affidavit text.\n" }] });
    await screen.findByText(/Check when the notice was actually delivered/);
  });

  it("sends only deliberately selected exact-case extracted text after consent and renders safe sources and quotes", async () => {
    const view = render(<WorkspaceLegalReviewPanel caseId={CASE} />);
    await screen.findByRole("checkbox", { name: /^affidavit\.txt/ });
    expect(mockList).toHaveBeenCalledWith("owner-a", CASE);
    expect(screen.getByText(/provider may keep that information under its own rules/i)).toBeTruthy();
    expect(screen.getByText(/Do not assume what you send is privileged/i)).toBeTruthy();
    for (const name of [/other case\.txt/, /unassigned\.txt/, /other owner\.txt/, /no OCR\.pdf/, /raw bytes\.pdf/]) {
      expect(screen.queryByRole("checkbox", { name })).toBeNull();
    }
    choose(/^affidavit\.txt/);
    question("Which dates should I confirm?");
    send();
    expect(mockApiFetch).not.toHaveBeenCalled();
    choose(CONSENT);
    send();
    expect(mockApiFetch).toHaveBeenCalledTimes(1);
    expect(mockApiFetch).toHaveBeenCalledWith("/api/v2/legal-chat-document-review", expect.objectContaining({ method: "POST" }));
    expect(requestBody(0)).toEqual({ question: "Which dates should I confirm?", documents: [{ name: "affidavit.txt", text: "\nExact affidavit text.\n" }] });
    const escapedAnswer = await screen.findByText(/Check when the notice was actually delivered/);
    expect(escapedAnswer.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(view.container.querySelector("img")).toBeNull();
    expect(screen.getByText("affidavit.txt · Page 2")).toBeTruthy();
    expect(view.container.querySelector("blockquote")?.textContent).toBe("The notice was delivered on Tuesday.");
    expect(screen.getByRole("link", { name: "CYFSA s. 90" }).getAttribute("href")).toBe("https://www.ontario.ca/laws/statute/17c14#BK90");
    expect(screen.queryByRole("link", { name: /Bad/ })).toBeNull();
    expect(screen.getByText("Which date appears in the service record?")).toBeTruthy();
    expect(screen.getByText("Legal information, not legal advice.")).toBeTruthy();
    expect((screen.getByRole("checkbox", { name: CONSENT }) as HTMLInputElement).checked).toBe(false);
  });

  it("sends at most two previous turns with renewed consent, and resets history when the selection changes", async () => {
    render(<WorkspaceLegalReviewPanel caseId={CASE} />);
    await screen.findByRole("checkbox", { name: /^affidavit\.txt/ });
    choose(/^affidavit\.txt/);
    const ask = async (text: string) => {
      question(text);
      expect((screen.getByRole("button", { name: SEND }) as HTMLButtonElement).disabled).toBe(true);
      choose(CONSENT);
      send();
      await screen.findByText("Your question: " + text);
    };
    await ask("First question?");
    await ask("Second question?");
    await ask("Third question?");
    await ask("Fourth question?");
    expect(requestBody(3).history).toEqual([
      { question: "Second question?", answer: response.answer },
      { question: "Third question?", answer: response.answer },
    ]);
    choose(/^not selected\.txt/);
    expect(screen.queryByText("Your question: Fourth question?")).toBeNull();
    await ask("Question with a new selection?");
    expect(requestBody(4).history).toBeUndefined();
    expect(requestBody(4).documents.map((doc: { name: string }) => doc.name)).toEqual(["affidavit.txt", "not selected.txt"]);
  });

  it("shows a browser-local case brief and sends only chosen analysis notes with consent", async () => {
    mockList.mockResolvedValue([
      { ...documentRow("a", "first.txt", ""), reports: { basic: { fileSummary: "QA earlier analysis one" } } },
      { ...documentRow("b", "second.txt", "Source text."), reports: { deep: { fileSummary: "DO_NOT_SEND report" } } },
      { ...documentRow("c", "other matter.txt", "", "case-b"), reports: { deep: { fileSummary: "DO_NOT_SHOW other matter" } } },
    ]);
    render(<WorkspaceLegalReviewPanel caseId={CASE} />);
    await screen.findByRole("checkbox", { name: /^first\.txt/ });
    expect(screen.queryByRole("checkbox", { name: /^other matter\.txt/ })).toBeNull();
    choose(/^first\.txt/);
    expect(screen.getByRole("region", { name: "Selected case brief" }).textContent).toContain("QA earlier analysis one");
    question("What did my case brief flag?");
    send();
    expect(mockApiFetch).not.toHaveBeenCalled();
    choose(CONSENT);
    send();
    expect(requestBody(0)).toEqual({ question: "What did my case brief flag?", documents: [
      { name: "first.txt", text: "", analysisNotes: ["QA earlier analysis one"] },
    ] });
    await screen.findByText("Your question: What did my case brief flag?");
  });

  it("does not silently shorten oversized selections or questions, and caps the number of files", async () => {
    mockList.mockResolvedValue(Array.from({ length: 7 }, (_, i) =>
      documentRow(String(i + 1), "file " + (i + 1) + ".txt", "text ".repeat(i < 2 ? 10_000 : 2))));
    render(<WorkspaceLegalReviewPanel caseId={CASE} />);
    await screen.findByRole("checkbox", { name: /^file 1/ });
    for (let i = 1; i < 7; i++) choose(new RegExp("^file " + i));
    expect((screen.getByRole("checkbox", { name: /^file 7/ }) as HTMLInputElement).disabled).toBe(true);
    question("What happened?");
    choose(CONSENT);
    send();
    expect(screen.getByRole("alert").textContent).toContain("exceed 90,000 characters");
    expect(mockApiFetch).not.toHaveBeenCalled();
    choose(/^file 2/);
    question("x".repeat(4_001));
    choose(CONSENT);
    send();
    expect((screen.getByRole("textbox", { name: "Your question" }) as HTMLTextAreaElement).value.length).toBe(4_001);
    expect(screen.getByRole("alert").textContent).toContain("4,000 characters");
    expect(mockApiFetch).not.toHaveBeenCalled();
  });

  it("explains missing readable OCR without a transfer", async () => {
    mockList.mockResolvedValue([documentRow("empty", "no OCR.pdf", ""), documentRow("bytes", "raw.pdf", "JVBERAAAA")]);
    render(<WorkspaceLegalReviewPanel caseId={CASE} />);
    expect(await screen.findByText(/No files in this case have readable text/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: SEND })).toBeNull();
    expect(mockApiFetch).not.toHaveBeenCalled();
    question("What should I bring to a first hearing?");
    const ask = () => fireEvent.click(screen.getByRole("button", { name: "Ask without sending files" }));
    ask();
    expect(mockApiFetch).not.toHaveBeenCalled();
    choose(/No files will be sent/);
    ask();
    await screen.findByText("Your question: What should I bring to a first hearing?");
    expect(requestBody(0)).toEqual({ question: "What should I bring to a first hearing?", documents: [] });
  });

  it("clears in-flight UI and aborts when the signed-in account changes, even if the response arrives late", async () => {
    mockList.mockImplementation(async (owner: string, caseId: string) => owner === "owner-a"
      ? [documentRow("a", "old account.txt", "Previous owner evidence.", caseId)]
      : [documentRow("b", "new account.txt", "New owner evidence.", caseId, owner)]);
    let finishRequest!: (value: Response) => void;
    mockApiFetch.mockImplementation(() => new Promise<Response>(resolve => { finishRequest = resolve; }));
    render(<WorkspaceLegalReviewPanel caseId={CASE} />);
    await screen.findByRole("checkbox", { name: /^old account\.txt/ });
    choose(/^old account\.txt/);
    question("Review the previous owner's private record.");
    choose(CONSENT);
    send();
    const signal: AbortSignal = mockApiFetch.mock.calls[0][1].signal;
    act(() => {
      mockAuth.currentUser = { uid: "owner-b" };
      authListeners.forEach(listener => listener());
    });
    expect(signal.aborted).toBe(true);
    expect(screen.queryByRole("checkbox", { name: /^old account\.txt/ })).toBeNull();
    await screen.findByRole("checkbox", { name: /^new account\.txt/ });
    await act(async () => finishRequest(json()));
    expect(screen.queryByText(/Check when the notice was actually delivered/)).toBeNull();
    expect((screen.getByRole("textbox", { name: "Your question" }) as HTMLTextAreaElement).value).toBe("");
    expect((screen.getByRole("checkbox", { name: /No files will be sent/ }) as HTMLInputElement).checked).toBe(false);
  });

  it("rejects stale case data and shows a safe server error without an echoed message", async () => {
    let resolveFirst!: (rows: unknown[]) => void;
    mockList.mockImplementation(async (_owner, caseId) => caseId === "case-a"
      ? new Promise<unknown[]>(resolve => { resolveFirst = resolve; })
      : [documentRow("new", "second case.txt", "Second case text.", "case-b")]);
    const view = render(<WorkspaceLegalReviewPanel caseId="case-a" />);
    await waitFor(() => expect(mockList).toHaveBeenCalledWith("owner-a", "case-a"));
    view.rerender(<WorkspaceLegalReviewPanel caseId="case-b" />);
    await screen.findByRole("checkbox", { name: /^second case\.txt/ });
    await act(async () => resolveFirst([documentRow("stale", "first case.txt", "First case text.")]));
    expect(screen.queryByRole("checkbox", { name: /^first case\.txt/ })).toBeNull();
    mockApiFetch.mockResolvedValue(new Response(JSON.stringify({ message: "DO_NOT_ECHO private server information" }), { status: 429 }));
    choose(/^second case\.txt/);
    question("What is missing?");
    choose(CONSENT);
    send();
    expect((await screen.findByRole("alert")).textContent).toContain("daily review limit");
    expect(screen.queryByText(/DO_NOT_ECHO/)).toBeNull();
  });

  it("offers a no-case channel without sharing the selected document or draft", async () => {
    render(<WorkspaceLegalReviewPanel caseId={CASE} />);
    await screen.findByRole("checkbox", { name: /^affidavit\.txt/ });
    choose(/^affidavit\.txt/);
    question("Fictional case detail stays here.");
    const link = screen.getByRole("link", { name: "Ask a general question without sharing your case" });
    expect(link.getAttribute("href")).toBe("/legal-chat?scope=general");
    expect(mockApiFetch).not.toHaveBeenCalled();
  });
});
