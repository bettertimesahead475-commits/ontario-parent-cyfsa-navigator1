// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import NavigatorChat from "./NavigatorChat";
import * as apiModule from "../../utils/api";

vi.mock("../../utils/api", async () => {
  const actual = await vi.importActual<typeof import("../../utils/api")>("../../utils/api");
  return { ...actual, apiFetch: vi.fn() };
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const sse = (events: unknown[]) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "Content-Type": "text/event-stream" } });
const META = { type: "meta", session_id: null, persistence: "ephemeral", route: { domain: "legal", tier: "standard", provider: "anthropic", model: "m", reasons: [] } };
const GENERAL = { ...META, route: { ...META.route, domain: "general" } };
const DONE = { type: "done", usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0 }, latency_ms: 1, first_token_ms: 1, incomplete: false, stopped: false, saved: false };

let chatBodies: Array<Record<string, unknown>> = [];
function routeApi(replies: Array<() => Response | Promise<Response>>) {
  let i = 0;
  vi.mocked(apiModule.apiFetch).mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/workspace/cases")) return json({ items: [] });
    if (url.startsWith("/api/v2/navigator-history")) return json({ error: "HISTORY_NOT_CONFIGURED" }, 503);
    chatBodies.push(JSON.parse(String(init?.body)));
    return replies[Math.min(i++, replies.length - 1)]();
  });
}

beforeEach(() => { chatBodies = []; Element.prototype.scrollIntoView = vi.fn(); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const ask = (text: string) => {
  fireEvent.change(screen.getByLabelText("Message Navigator"), { target: { value: text } });
  fireEvent.click(screen.getByLabelText("Send message"));
};

describe("NavigatorChat", () => {
  it("shows the verified answer with clickable sources", async () => {
    routeApi([() => sse([META, { type: "delta", text: "A child may need protection " }, { type: "delta", text: "[S1]." },
      { type: "verification", status: "verified", unverified: [], text: "A child may need protection [S1]." },
      { type: "sources", sources: [{ label: "S1", citation: "CYFSA s. 74(2)", title: "Child in need of protection", sourceUrl: "https://www.ontario.ca/laws/statute/17c14", effectiveDate: "2021-06-03", used: true }] }, DONE])]);
    render(<NavigatorChat />);
    ask("When is a child in need of protection?");
    await screen.findByText(/A child may need protection/);
    fireEvent.click(await screen.findByLabelText("Show source 1"));
    expect(await screen.findByText("Read the official text")).toHaveProperty("href", "https://www.ontario.ca/laws/statute/17c14");
    expect(chatBodies[0]).toMatchObject({ message: "When is a child in need of protection?", history: [] });
  });

  it("sends earlier turns as history in ephemeral mode and supports regenerate", async () => {
    routeApi([() => sse([GENERAL, { type: "delta", text: "First answer." }, DONE]), () => sse([GENERAL, { type: "delta", text: "Second answer." }, DONE]), () => sse([GENERAL, { type: "delta", text: "Again." }, DONE])]);
    render(<NavigatorChat />);
    ask("one");
    await screen.findByText("First answer.");
    ask("two");
    await screen.findByText("Second answer.");
    expect(chatBodies[1].history).toEqual([{ role: "user", content: "one" }, { role: "assistant", content: "First answer." }]);
    fireEvent.click(screen.getByLabelText("Regenerate answer"));
    await screen.findByText("Again.");
    expect(screen.queryByText("Second answer.")).toBeNull();
    expect(chatBodies[2]).toMatchObject({ message: "two", history: [{ role: "user", content: "one" }, { role: "assistant", content: "First answer." }] });
  });

  it("edit replaces the last question", async () => {
    routeApi([() => sse([GENERAL, { type: "delta", text: "Old." }, DONE]), () => sse([GENERAL, { type: "delta", text: "New." }, DONE])]);
    render(<NavigatorChat />);
    ask("typo question");
    await screen.findByText("Old.");
    fireEvent.click(screen.getByLabelText("Edit message"));
    expect(screen.getByLabelText("Message Navigator")).toHaveProperty("value", "typo question");
    ask("fixed question");
    await screen.findByText("New.");
    expect(screen.queryByText("typo question")).toBeNull();
    expect(screen.queryByText("Old.")).toBeNull();
  });

  it("shows the server's message when the assistant is off", async () => {
    routeApi([() => json({ error: "NOT_FOUND" }, 404)]);
    render(<NavigatorChat />);
    ask("hello");
    expect((await screen.findByRole("alert")).textContent).toContain("The assistant is not turned on yet.");
  });

  it("discards unchecked drafts and explains that the answer was withheld", async () => {
    routeApi([() => sse([META, { type: "delta", text: "Wrong start" }, { type: "reset", reason: "provider_failed" }, { type: "delta", text: "See s. 999." },
      { type: "verification", status: "references_removed", unverified: ["s. 999"], text: "I could not verify the sources for this answer." }, DONE])]);
    render(<NavigatorChat />);
    ask("What does s. 999 say?");
    await screen.findByText(/I could not verify the sources/);
    expect(screen.queryByText(/Wrong start/)).toBeNull();
    expect(screen.getByText(/draft was withheld/)).toBeTruthy();
  });

  it("stop aborts the stream", async () => {
    let aborted = false;
    vi.mocked(apiModule.apiFetch).mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/workspace/cases")) return json({ items: [] });
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => { aborted = true; reject(new DOMException("aborted", "AbortError")); }));
    });
    render(<NavigatorChat />);
    ask("long question");
    fireEvent.click(await screen.findByLabelText("Stop generating"));
    await waitFor(() => expect(aborted).toBe(true));
    expect(await screen.findByText("Stopped.")).toBeTruthy();
  });

  it("neither shows nor lets the user copy an unchecked legal answer, even after stopping", async () => {
    vi.mocked(apiModule.apiFetch).mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/workspace/cases")) return json({ items: [] });
      const enc = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode(`data: ${JSON.stringify(META)}\n\n`));
          c.enqueue(enc.encode(`data: ${JSON.stringify({ type: "delta", text: "Under CYFSA s. 74(2) the court decides." })}\n\n`));
          init?.signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
        },
      });
      return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    });
    render(<NavigatorChat />);
    ask("What does the law say?");
    expect(await screen.findByText("Checking references…")).toBeTruthy();
    expect(screen.queryByText(/the court decides/)).toBeNull();
    fireEvent.click(screen.getByLabelText("Stop generating"));
    expect(await screen.findByText("Stopped.")).toBeTruthy();
    expect(screen.queryByLabelText("Copy answer")).toBeNull();
    expect(screen.queryByText(/74\(2\)/)).toBeNull();
  });
});

describe("NavigatorChat conversation history", () => {
  const S1 = "11111111-1111-4111-8111-111111111111";
  const S2 = "22222222-2222-4222-8222-222222222222";
  const today = new Date().toISOString();
  const lastMonth = new Date(Date.now() - 20 * 86_400_000).toISOString();
  type Call = { url: string; method: string; body?: unknown };
  let calls: Call[];
  let sessions: Array<{ id: string; title: string | null; caseId: string | null; updatedAt: string }>;

  function historyApi(chat: () => Response = () => sse([{ ...GENERAL, session_id: S1, persistence: "server" }, { type: "delta", text: "Continued." }, { ...DONE, saved: true }])) {
    vi.mocked(apiModule.apiFetch).mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.startsWith("/api/workspace/cases")) return json({ items: [{ id: "case-1", title: "Smith family file" }] });
      if (url.startsWith("/api/v2/navigator-chat")) return chat();
      const u = new URL(url, "https://x.test");
      const id = u.searchParams.get("session");
      if (method === "PATCH") { const b = JSON.parse(String(init!.body)); sessions = sessions.map((s) => (s.id === b.session_id ? { ...s, title: b.title } : s)); return json({ renamed: true }); }
      if (method === "DELETE") { sessions = sessions.filter((s) => s.id !== id); return json({ deleted: true }); }
      if (id === S1) return json({ session: sessions.find((s) => s.id === S1), messages: [
        { id: "a", role: "user", text: "When is my next court date?", sources: [] },
        { id: "b", role: "assistant", text: "Your notice lists it [S1].", sources: [{ label: "S1", citation: "CYFSA s. 90", title: "Hearings", sourceUrl: "https://www.ontario.ca/laws/statute/17c14", effectiveDate: null }] },
      ] });
      if (id === S2) return json({ session: sessions.find((s) => s.id === S2), messages: [
        { id: "c", role: "user", text: "What is a plan of care?" }, { id: "d", role: "assistant", text: "A plan of care is a written agreement.", legacy: true },
      ] });
      if (id) return json({ error: "NOT_FOUND" }, 404);
      const q = (u.searchParams.get("q") ?? "").toLowerCase();
      return json({ sessions: sessions.filter((s) => !q || (s.title ?? "").toLowerCase().includes(q)) });
    });
  }

  beforeEach(() => {
    calls = [];
    localStorage.clear();
    sessions = [
      { id: S1, title: "Court date questions", caseId: "case-1", updatedAt: today },
      { id: S2, title: "Plan of care", caseId: null, updatedAt: lastMonth },
    ];
  });

  it("lists saved conversations by date and reopens one with its case and sources", async () => {
    historyApi();
    render(<NavigatorChat />);
    const sidebar = await screen.findByTestId("history-sidebar");
    expect(sidebar.textContent).toMatch(/Today.*Court date questions.*Smith family file.*Previous 30 days.*Plan of care/);
    fireEvent.click(screen.getAllByText("Court date questions")[0]);
    await screen.findByText(/Your notice lists it/);
    expect((screen.getByLabelText("Case to discuss") as HTMLSelectElement).value).toBe("case-1");
    fireEvent.click(await screen.findByLabelText("Show source 1"));
    expect(await screen.findByText("Read the official text")).toHaveProperty("href", "https://www.ontario.ca/laws/statute/17c14");
    expect(localStorage.getItem("navigator:last-session")).toBe(S1);
  });

  it("continues a reopened conversation on the server without resending history", async () => {
    historyApi();
    render(<NavigatorChat />);
    fireEvent.click((await screen.findAllByText("Court date questions"))[0]);
    await screen.findByText(/Your notice lists it/);
    fireEvent.click(screen.getByLabelText("Share this case with Navigator"));
    ask("And what should I bring?");
    await screen.findByText("Continued.");
    const sent = calls.find((c) => c.url === "/api/v2/navigator-chat")!.body as Record<string, unknown>;
    expect(sent).toMatchObject({ message: "And what should I bring?", session_id: S1, case_id: "case-1", case_consent: true });
    expect(sent.history).toBeUndefined();
    await waitFor(() => expect(calls.filter((c) => c.url === "/api/v2/navigator-history").length).toBeGreaterThanOrEqual(2));
  });

  it("reopens conversations saved by the earlier legal chat", async () => {
    historyApi();
    render(<NavigatorChat />);
    fireEvent.click((await screen.findAllByText("Plan of care"))[0]);
    expect(await screen.findByText(/A plan of care is a written agreement/)).toBeTruthy();
    expect((screen.getByLabelText("Case to discuss") as HTMLSelectElement).value).toBe("");
  });

  it("restores the last conversation used on this device", async () => {
    localStorage.setItem("navigator:last-session", S1);
    historyApi();
    render(<NavigatorChat />);
    expect(await screen.findByText(/Your notice lists it/)).toBeTruthy();
  });

  it("forgets a last conversation that no longer exists", async () => {
    localStorage.setItem("navigator:last-session", "99999999-9999-4999-8999-999999999999");
    historyApi();
    render(<NavigatorChat />);
    await screen.findByTestId("history-sidebar");
    await waitFor(() => expect(localStorage.getItem("navigator:last-session")).toBeNull());
    expect(screen.getByText("Ask anything.")).toBeTruthy();
  });

  it("searches conversations on the server", async () => {
    historyApi();
    render(<NavigatorChat />);
    await screen.findByTestId("history-sidebar");
    fireEvent.change(screen.getAllByLabelText("Search conversations")[0], { target: { value: "plan" } });
    await waitFor(() => expect(calls.some((c) => c.url === "/api/v2/navigator-history?q=plan")).toBe(true));
    await waitFor(() => expect(screen.queryByText("Court date questions")).toBeNull());
    fireEvent.change(screen.getAllByLabelText("Search conversations")[0], { target: { value: "zzz" } });
    expect(await screen.findByText("No conversations match.")).toBeTruthy();
  });

  it("renames a conversation", async () => {
    historyApi();
    render(<NavigatorChat />);
    fireEvent.click((await screen.findAllByLabelText("Rename Court date questions"))[0]);
    const input = screen.getByLabelText("Conversation title");
    fireEvent.change(input, { target: { value: "Hearing prep" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText("Hearing prep")).toBeTruthy();
    expect(calls.find((c) => c.method === "PATCH")!.body).toEqual({ session_id: S1, title: "Hearing prep" });
  });

  it("deletes only after confirmation and clears the open conversation", async () => {
    historyApi();
    render(<NavigatorChat />);
    fireEvent.click((await screen.findAllByText("Court date questions"))[0]);
    await screen.findByText(/Your notice lists it/);
    fireEvent.click(screen.getAllByLabelText("Delete Court date questions")[0]);
    fireEvent.click(screen.getByText("Keep"));
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getAllByLabelText("Delete Court date questions")[0]);
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByText(/Your notice lists it/)).toBeNull());
    expect(calls.find((c) => c.method === "DELETE")!.url).toBe(`/api/v2/navigator-history?session=${S1}`);
    expect(screen.queryByText("Court date questions")).toBeNull();
    expect(localStorage.getItem("navigator:last-session")).toBeNull();
  });

  it("opens history in a drawer on phones and closes it after choosing a conversation", async () => {
    historyApi();
    render(<NavigatorChat />);
    fireEvent.click(await screen.findByLabelText("Show conversations"));
    const drawer = screen.getByRole("dialog", { name: "Conversations" });
    expect(drawer.className).toContain("md:hidden");
    expect(screen.getByTestId("history-sidebar").className).toContain("hidden");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByLabelText("Show conversations"));
    fireEvent.click(within(screen.getByRole("dialog")).getByText("Plan of care"));
    await screen.findByText(/A plan of care is a written agreement/);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("starts a new conversation without losing saved ones", async () => {
    historyApi();
    render(<NavigatorChat />);
    fireEvent.click((await screen.findAllByText("Court date questions"))[0]);
    await screen.findByText(/Your notice lists it/);
    fireEvent.click(screen.getAllByText("New conversation")[0]);
    expect(screen.getByText("Ask anything.")).toBeTruthy();
    expect(screen.getAllByText("Court date questions").length).toBeGreaterThan(0);
    ask("Something new");
    await screen.findByText("Continued.");
    expect(calls.find((c) => c.url === "/api/v2/navigator-chat")!.body).toMatchObject({ session_id: null });
  });

  it("hides history when conversations are not saved", async () => {
    routeApi([() => sse([META, DONE])]);
    render(<NavigatorChat />);
    await waitFor(() => expect(vi.mocked(apiModule.apiFetch)).toHaveBeenCalledWith("/api/v2/navigator-history"));
    expect(screen.queryByTestId("history-sidebar")).toBeNull();
    expect(screen.queryByLabelText("Show conversations")).toBeNull();
  });
});
