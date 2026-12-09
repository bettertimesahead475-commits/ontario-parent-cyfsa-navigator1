// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import LegalChatPanel, { CHAT_MODES } from "./LegalChatPanel";
import * as apiModule from "../utils/api";
import { MODE_LABELS, OperatingMode } from "../../shared/legal-intelligence/engine";

vi.mock("../utils/api", async () => {
  const actual = await vi.importActual<typeof import("../utils/api")>("../utils/api");
  return { ...actual, apiFetch: vi.fn() };
});

const SESSION = "11111111-1111-4111-8111-111111111111";

const answer = (over: Record<string, unknown> = {}) => ({
  session_id: SESSION,
  analysis: {
    active_mode_label: "Mode 1 — Ask a Legal Question",
    parent_friendly_view: {
      what_this_means_for_you: "Here is how the rule works.",
      key_points: ["An allegation is not a proven fact."],
      practical_next_steps: ["Write down the dates."],
    },
    citations: [{ section_number: "s. 74(2)", authority_name: "CYFSA", title: "Child in need of protection", source_url: "https://www.ontario.ca/laws/statute/17c14" }],
    unverified_authorities: ["Old regulation draft"],
    missing_information: ["The date of the visit"],
    disclaimer: "Analytical perspective, not legal advice.",
  },
  narrative: { status: "ok", text: "Detailed written answer.", verified_citations: ["s. 74(2)"] },
  disclaimer: "Analytical perspective, not legal advice.",
  ...over,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Answers history requests with an empty list and chat requests with the given response. */
function routeApi(chat: unknown, chatStatus = 200) {
  vi.mocked(apiModule.apiFetch).mockImplementation(async (url: string) => {
    if (url.startsWith("/api/v2/legal-chat-history")) return json({ sessions: [] });
    return json(chat, chatStatus);
  });
}
const chatCalls = () => vi.mocked(apiModule.apiFetch).mock.calls.filter((c) => c[0] === "/api/v2/legal-chat");

function ask(text: string) {
  fireEvent.change(screen.getByLabelText(/your question/i), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: /^ask$/i }));
}

describe("LegalChatPanel", () => {
  beforeEach(() => {
    vi.mocked(apiModule.apiFetch).mockReset();
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it("keeps the composer after the transcript and supports explicit keyboard send", async () => {
    routeApi(answer());
    render(<LegalChatPanel />);
    const transcript = screen.getByRole("region", { name: "Conversation" });
    const composer = screen.getByRole("form", { name: "Ask a question" });
    expect(transcript.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const input = screen.getByRole("textbox", { name: "Your question" });
    fireEvent.change(input, { target: { value: "A question" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(chatCalls()).toHaveLength(0);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText("Detailed written answer.")).toBeTruthy();
    expect(chatCalls()).toHaveLength(1);
  });

  it("dictates only on opt-in, appends final speech to an editable draft, and requests no answer until sent", async () => {
    let current: { onresult?: (event: unknown) => void; onerror?: (event: { error: string }) => void } = {};
    const start = vi.fn();
    const stop = vi.fn();
    const abort = vi.fn();
    class FakeSpeechRecognition {
      constructor() { current = this; }
      onresult?: (event: unknown) => void;
      onerror?: (event: { error: string }) => void;
      onstart?: () => void;
      onend?: () => void;
      start() { start(); this.onstart?.(); }
      stop() { stop(); this.onend?.(); }
      abort() { abort(); }
    }
    vi.stubGlobal("SpeechRecognition", FakeSpeechRecognition);
    routeApi(answer());
    const { unmount } = render(<LegalChatPanel />);
    const input = screen.getByRole("textbox", { name: "Your question" }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Existing draft" } });
    expect(start).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Start dictation" }));
    expect(start).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Listening…")).toBeTruthy();
    act(() => current.onresult?.({ resultIndex: 0, results: [
      { 0: { transcript: "interim noise" }, isFinal: false },
      { 0: { transcript: "spoken question?" }, isFinal: true },
    ] }));
    expect(input.value).toBe("Existing draft spoken question?");
    expect(chatCalls()).toHaveLength(0);
    expect((screen.getByRole("button", { name: /^ask$/i }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Stop dictation" }));
    expect(stop).toHaveBeenCalledOnce();
    fireEvent.change(input, { target: { value: "Edited question?" } });
    fireEvent.click(screen.getByRole("button", { name: /^ask$/i }));
    await screen.findByText("Detailed written answer.");
    expect(JSON.parse(String(chatCalls()[0][1]?.body)).query).toBe("Edited question?");
    fireEvent.click(screen.getByRole("button", { name: "Start dictation" }));
    act(() => current.onerror?.({ error: "not-allowed" }));
    expect(screen.getByText(/microphone permission wasn’t granted/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Start dictation" }));
    unmount();
    expect(abort).toHaveBeenCalledTimes(2);
  });

  it("keeps the typed composer available when browser dictation is unsupported", () => {
    vi.stubGlobal("SpeechRecognition", undefined);
    vi.stubGlobal("webkitSpeechRecognition", undefined);
    routeApi(answer());
    render(<LegalChatPanel />);
    expect(screen.getByText("Dictation unavailable in this browser.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Start dictation" })).toBeNull();
    expect((screen.getByRole("textbox", { name: "Your question" }) as HTMLTextAreaElement).disabled).toBe(false);
  });

  it("uses the same mode values and labels as the server engine", () => {
    expect(CHAT_MODES.map((m) => m.value)).toEqual(Object.values(OperatingMode));
    for (const mode of CHAT_MODES) {
      expect(MODE_LABELS[mode.value as OperatingMode]).toBeTruthy();
    }
  });

  it("posts the question and mode to the v2 route and shows the verified answer", async () => {
    routeApi(answer());
    render(<LegalChatPanel />);
    ask("What must CAS prove?");
    expect(await screen.findByText("Detailed written answer.")).toBeTruthy();
    const [url, init] = chatCalls()[0];
    expect(url).toBe("/api/v2/legal-chat");
    expect(JSON.parse(String(init?.body))).toEqual({ query: "What must CAS prove?", mode: CHAT_MODES[0].value });
    expect(screen.getByText("Not verified, do not rely on these yet")).toBeTruthy();
    expect(screen.getByText("Old regulation draft")).toBeTruthy();
    expect(screen.getByText("The date of the visit")).toBeTruthy();
    expect(screen.getByRole("link", { name: /official text/i }).getAttribute("href")).toBe("https://www.ontario.ca/laws/statute/17c14");
  });

  it("continues the same conversation with the session id, and a new conversation drops it", async () => {
    routeApi(answer());
    render(<LegalChatPanel />);
    ask("First question");
    await screen.findByText("Detailed written answer.");
    ask("Follow-up");
    await waitFor(() => expect(chatCalls().length).toBe(2));
    expect(screen.getByText("First question")).toBeTruthy();
    expect(screen.getByText("Follow-up")).toBeTruthy();
    expect(JSON.parse(String(chatCalls()[1][1]?.body)).session_id).toBe(SESSION);
    fireEvent.click(screen.getByRole("button", { name: /new conversation/i }));
    ask("Fresh start");
    await waitFor(() => expect(chatCalls().length).toBe(3));
    expect(JSON.parse(String(chatCalls()[2][1]?.body)).session_id).toBeUndefined();
  });

  it("says when the detailed answer was withheld, and still shows the verified rules", async () => {
    routeApi(answer({ narrative: { status: "withheld_unverified_citations", unverified_citations: ["x"] } }));
    render(<LegalChatPanel />);
    ask("Question");
    expect(await screen.findByText(/withheld because some of its citations/i)).toBeTruthy();
    expect(screen.getByText("Verified legal sources")).toBeTruthy();
  });

  it("maps a known error code to its message, and retries the same question", async () => {
    let chatAttempts = 0;
    vi.mocked(apiModule.apiFetch).mockImplementation(async (url: string) => {
      if (url.startsWith("/api/v2/legal-chat-history")) return json({ sessions: [] });
      if (url === "/api/workspace/cases") return json({ items: [] });
      chatAttempts += 1;
      return chatAttempts === 1 ? json({ error: "ENGINE_ERROR" }, 500) : json(answer());
    });
    render(<LegalChatPanel />);
    ask("Question");
    expect(await screen.findByText(/could not answer this question/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(await screen.findByText("Detailed written answer.")).toBeTruthy();
    expect(JSON.parse(String(chatCalls()[1][1]?.body)).query).toBe("Question");
  });

  it("shows a generic message for an unknown error, never the raw code", async () => {
    vi.mocked(apiModule.apiFetch).mockResolvedValue(json({ error: "SOMETHING_RAW" }, 500));
    render(<LegalChatPanel />);
    ask("Question");
    expect(await screen.findByText(/something went wrong/i)).toBeTruthy();
    expect(screen.queryByText(/SOMETHING_RAW/)).toBeNull();
  });

  it("cancels an in-flight question without showing an error", async () => {
    vi.mocked(apiModule.apiFetch).mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    }));
    render(<LegalChatPanel />);
    ask("Question");
    fireEvent.click(await screen.findByRole("button", { name: /cancel/i }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("lists previous conversations and reopens one with its saved transcript", async () => {
    vi.mocked(apiModule.apiFetch).mockImplementation(async (url: string) => {
      if (url === "/api/v2/legal-chat-history") return json({ sessions: [{ id: SESSION, title: "CAS visit", caseId: null, updatedAt: "2026-12-05T00:00:00Z" }] });
      if (url.startsWith("/api/v2/legal-chat-history?session=")) return json({
        session: { id: SESSION, title: "CAS visit", caseId: null, updatedAt: "2026-12-05T00:00:00Z" },
        messages: [
          { id: "m1", role: "user", mode: null, content: "What must CAS prove?", createdAt: "t1", promptInjectionDetected: false },
          { id: "m2", role: "assistant", mode: "mode_1_ask_legal_question", content: "A stored answer.", createdAt: "t2", promptInjectionDetected: false },
        ],
      });
      return json({});
    });
    render(<LegalChatPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "CAS visit" }));
    expect(await screen.findByText("A stored answer.")).toBeTruthy();
    expect(screen.getByText(/saved transcript/i)).toBeTruthy();
    ask("A new question on the same saved conversation");
    await waitFor(() => expect(chatCalls()).toHaveLength(1));
    expect(JSON.parse(String(chatCalls()[0][1]?.body))).toMatchObject({ session_id: SESSION, query: "A new question on the same saved conversation" });
    expect(screen.getByText("A stored answer.")).toBeTruthy();
  });

  it("renames a conversation through the owner route and reloads the list", async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    vi.mocked(apiModule.apiFetch).mockImplementation(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method });
      if (url === "/api/v2/legal-chat-history" && init?.method === "PATCH") return json({ renamed: true });
      if (url === "/api/v2/legal-chat-history") return json({ sessions: [{ id: SESSION, title: "Old", caseId: null, updatedAt: "t" }] });
      return json({});
    });
    render(<LegalChatPanel />);
    fireEvent.click(await screen.findByRole("button", { name: /^rename$/i }));
    fireEvent.change(screen.getByLabelText(/new name/i), { target: { value: "New name" } });
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
  });

  it("deletes only after a second press, and says so when deletion fails", async () => {
    vi.mocked(apiModule.apiFetch).mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") return json({ error: "NOT_FOUND" }, 404);
      return json({ sessions: [{ id: SESSION, title: "Keep me", caseId: null, updatedAt: "t" }] });
    });
    render(<LegalChatPanel />);
    fireEvent.click(await screen.findByRole("button", { name: /^delete$/i }));
    expect(vi.mocked(apiModule.apiFetch).mock.calls.some((c) => (c[1] as RequestInit | undefined)?.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /confirm delete/i }));
    expect(await screen.findByText(/could not be deleted/i)).toBeTruthy();
  });

  it("sends the selected case and starts a new conversation when the case changes", async () => {
    const CASE = "33333333-3333-4333-8333-333333333333";
    vi.mocked(apiModule.apiFetch).mockImplementation(async (url: string) => {
      if (url === "/api/workspace/cases") return json({ items: [{ id: CASE, title: "My case" }], next: null });
      if (url.startsWith("/api/v2/legal-chat-history")) return json({ sessions: [] });
      return json(answer());
    });
    render(<LegalChatPanel />);
    const select = await screen.findByLabelText(/^case$/i);
    await screen.findByRole("option", { name: "My case" });
    fireEvent.change(select, { target: { value: CASE } });
    ask("About this case");
    await screen.findByText("Detailed written answer.");
    expect(JSON.parse(String(chatCalls()[0][1]?.body)).case_id).toBe(CASE);
    ask("Follow-up");
    await waitFor(() => expect(chatCalls().length).toBe(2));
    expect(JSON.parse(String(chatCalls()[1][1]?.body)).session_id).toBe(SESSION);
    fireEvent.change(select, { target: { value: "" } });
    ask("General again");
    await waitFor(() => expect(chatCalls().length).toBe(3));
    const general = JSON.parse(String(chatCalls()[2][1]?.body));
    expect(general.case_id).toBeUndefined();
    expect(general.session_id).toBeUndefined();
  });

  it("keeps the professional toggle off and disabled until a case is selected", async () => {
    const CASE = "33333333-3333-4333-8333-333333333333";
    routeApi(answer());
    vi.mocked(apiModule.apiFetch).mockImplementation(async (url: string) => {
      if (url === "/api/workspace/cases") return json({ items: [{ id: CASE, title: "My case" }], next: null });
      if (url.startsWith("/api/v2/legal-chat-history")) return json({ sessions: [] });
      return json(answer());
    });
    render(<LegalChatPanel />);
    const toggle = (await screen.findByLabelText(/professional view/i)) as HTMLInputElement;
    expect(toggle.disabled).toBe(true);
    expect(toggle.checked).toBe(false);
    await screen.findByRole("option", { name: "My case" });
    fireEvent.change(screen.getByLabelText(/^case$/i), { target: { value: CASE } });
    expect(toggle.disabled).toBe(false);
  });

  it("sends audience professional only when a case is selected and the toggle is on", async () => {
    const CASE = "33333333-3333-4333-8333-333333333333";
    vi.mocked(apiModule.apiFetch).mockImplementation(async (url: string) => {
      if (url === "/api/workspace/cases") return json({ items: [{ id: CASE, title: "My case" }], next: null });
      if (url.startsWith("/api/v2/legal-chat-history")) return json({ sessions: [] });
      return json(answer());
    });
    render(<LegalChatPanel />);
    await screen.findByRole("option", { name: "My case" });
    fireEvent.change(screen.getByLabelText(/^case$/i), { target: { value: CASE } });
    fireEvent.click(screen.getByLabelText(/professional view/i));
    ask("Professional question");
    await screen.findByText("Detailed written answer.");
    const body = JSON.parse(String(chatCalls()[0][1]?.body));
    expect(body).toMatchObject({ case_id: CASE, audience: "professional" });
  });

  it("turns the professional toggle off when the case is cleared", async () => {
    const CASE = "33333333-3333-4333-8333-333333333333";
    vi.mocked(apiModule.apiFetch).mockImplementation(async (url: string) => {
      if (url === "/api/workspace/cases") return json({ items: [{ id: CASE, title: "My case" }], next: null });
      if (url.startsWith("/api/v2/legal-chat-history")) return json({ sessions: [] });
      return json(answer());
    });
    render(<LegalChatPanel />);
    await screen.findByRole("option", { name: "My case" });
    const select = screen.getByLabelText(/^case$/i);
    fireEvent.change(select, { target: { value: CASE } });
    const toggle = screen.getByLabelText(/professional view/i) as HTMLInputElement;
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    fireEvent.change(select, { target: { value: "" } });
    expect(toggle.checked).toBe(false);
    ask("General");
    await waitFor(() => expect(chatCalls().length).toBe(1));
    expect(JSON.parse(String(chatCalls()[0][1]?.body)).audience).toBeUndefined();
  });

  it("explains a refusal for professional view without showing the raw code", async () => {
    const CASE = "33333333-3333-4333-8333-333333333333";
    vi.mocked(apiModule.apiFetch).mockImplementation(async (url: string) => {
      if (url === "/api/workspace/cases") return json({ items: [{ id: CASE, title: "My case" }], next: null });
      if (url.startsWith("/api/v2/legal-chat-history")) return json({ sessions: [] });
      return json({ error: "PROFESSIONAL_MODE_REQUIRES_REVIEWER" }, 403);
    });
    render(<LegalChatPanel />);
    await screen.findByRole("option", { name: "My case" });
    fireEvent.change(screen.getByLabelText(/^case$/i), { target: { value: CASE } });
    fireEvent.click(screen.getByLabelText(/professional view/i));
    ask("Question");
    expect(await screen.findByText(/available only to lawyers invited/i)).toBeTruthy();
    expect(screen.queryByText(/PROFESSIONAL_MODE_REQUIRES_REVIEWER/)).toBeNull();
  });

  it("renders the professional view as escaped text, never as markup", async () => {
    const hostile = "<img src=x onerror=alert(1)>";
    vi.mocked(apiModule.apiFetch).mockImplementation(async (url: string) => {
      if (url.startsWith("/api/v2/legal-chat-history")) return json({ sessions: [] });
      return json(answer({
        analysis: {
          ...answer().analysis,
          professional_legal_view: { procedural_risks: [hostile], nested_note: { summary_text: "Bounded view" } },
        },
      }));
    });
    const { container } = render(<LegalChatPanel />);
    ask("Question");
    expect(await screen.findByText("Professional view")).toBeTruthy();
    expect(screen.getByText(hostile)).toBeTruthy();
    expect(screen.getByText("Bounded view")).toBeTruthy();
    expect(screen.getByText("Procedural risks")).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
  });
});
