// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import NavigatorChat from "./NavigatorChat";
import * as apiModule from "../../utils/api";

vi.mock("../../utils/api", async () => {
  const actual = await vi.importActual<typeof import("../../utils/api")>("../../utils/api");
  return { ...actual, apiFetch: vi.fn() };
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const sse = (events: unknown[]) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "Content-Type": "text/event-stream" } });
const META = { type: "meta", session_id: null, persistence: "ephemeral", route: { domain: "legal", tier: "standard", provider: "anthropic", model: "m", reasons: [] } };
const DONE = { type: "done", usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0 }, latency_ms: 1, first_token_ms: 1, incomplete: false, stopped: false, saved: false };

let chatBodies: Array<Record<string, unknown>> = [];
function routeApi(replies: Array<() => Response | Promise<Response>>) {
  let i = 0;
  vi.mocked(apiModule.apiFetch).mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/workspace/cases")) return json({ items: [] });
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
  it("streams an answer with clickable verified sources", async () => {
    routeApi([() => sse([META, { type: "delta", text: "A child may need protection " }, { type: "delta", text: "[S1]." },
      { type: "verification", status: "verified", unverified: [] },
      { type: "sources", sources: [{ label: "S1", citation: "CYFSA s. 74(2)", title: "Child in need of protection", sourceUrl: "https://www.ontario.ca/laws/statute/17c14", effectiveDate: "2021-06-03", used: true }] }, DONE])]);
    render(<NavigatorChat />);
    ask("When is a child in need of protection?");
    await screen.findByText(/A child may need protection/);
    fireEvent.click(await screen.findByLabelText("Show source 1"));
    expect(await screen.findByText("Read the official text")).toHaveProperty("href", "https://www.ontario.ca/laws/statute/17c14");
    expect(chatBodies[0]).toMatchObject({ message: "When is a child in need of protection?", history: [] });
  });

  it("sends earlier turns as history in ephemeral mode and supports regenerate", async () => {
    routeApi([() => sse([META, { type: "delta", text: "First answer." }, DONE]), () => sse([META, { type: "delta", text: "Second answer." }, DONE]), () => sse([META, { type: "delta", text: "Again." }, DONE])]);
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
    routeApi([() => sse([META, { type: "delta", text: "Old." }, DONE]), () => sse([META, { type: "delta", text: "New." }, DONE])]);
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

  it("clears text on reset and shows a removed-reference note", async () => {
    routeApi([() => sse([META, { type: "delta", text: "Wrong start" }, { type: "reset", reason: "provider_failed" }, { type: "delta", text: "See s. 999." },
      { type: "verification", status: "references_removed", unverified: ["s. 999"], text: "See [reference removed: not in the verified sources]." }, DONE])]);
    render(<NavigatorChat />);
    ask("What does s. 999 say?");
    await screen.findByText(/reference removed/);
    expect(screen.queryByText(/Wrong start/)).toBeNull();
    expect(screen.getByText(/could not be verified was removed/)).toBeTruthy();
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

  it("stopping a legal answer before it is checked removes its references", async () => {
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
    await screen.findByText(/the court decides/);
    expect(screen.getByText("Checking references…")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Stop generating"));
    expect(await screen.findByText(/ended before its references were checked/)).toBeTruthy();
    expect(screen.queryByText(/74\(2\)/)).toBeNull();
  });
});
