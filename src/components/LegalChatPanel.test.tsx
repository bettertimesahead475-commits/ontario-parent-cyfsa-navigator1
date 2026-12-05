// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

function ask(text: string) {
  fireEvent.change(screen.getByLabelText(/your question/i), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: /^ask$/i }));
}

describe("LegalChatPanel", () => {
  beforeEach(() => {
    vi.mocked(apiModule.apiFetch).mockReset();
  });
  afterEach(() => cleanup());

  it("uses the same mode values and labels as the server engine", () => {
    expect(CHAT_MODES.map((m) => m.value)).toEqual(Object.values(OperatingMode));
    for (const mode of CHAT_MODES) {
      expect(MODE_LABELS[mode.value as OperatingMode]).toBeTruthy();
    }
  });

  it("posts the question and mode to the v2 route and shows the verified answer", async () => {
    vi.mocked(apiModule.apiFetch).mockResolvedValue(json(answer()));
    render(<LegalChatPanel />);
    ask("What must CAS prove?");
    expect(await screen.findByText("Detailed written answer.")).toBeTruthy();
    const [url, init] = vi.mocked(apiModule.apiFetch).mock.calls[0];
    expect(url).toBe("/api/v2/legal-chat");
    expect(JSON.parse(String(init?.body))).toEqual({ query: "What must CAS prove?", mode: CHAT_MODES[0].value });
    expect(screen.getByText("Not verified, do not rely on these yet")).toBeTruthy();
    expect(screen.getByText("Old regulation draft")).toBeTruthy();
    expect(screen.getByText("The date of the visit")).toBeTruthy();
    expect(screen.getByRole("link", { name: /official text/i }).getAttribute("href")).toBe("https://www.ontario.ca/laws/statute/17c14");
  });

  it("continues the same conversation with the session id, and a new conversation drops it", async () => {
    vi.mocked(apiModule.apiFetch).mockResolvedValue(json(answer()));
    render(<LegalChatPanel />);
    ask("First question");
    await screen.findByText("Detailed written answer.");
    ask("Follow-up");
    await waitFor(() => expect(vi.mocked(apiModule.apiFetch).mock.calls.length).toBe(2));
    expect(JSON.parse(String(vi.mocked(apiModule.apiFetch).mock.calls[1][1]?.body)).session_id).toBe(SESSION);
    fireEvent.click(screen.getByRole("button", { name: /new conversation/i }));
    ask("Fresh start");
    await waitFor(() => expect(vi.mocked(apiModule.apiFetch).mock.calls.length).toBe(3));
    expect(JSON.parse(String(vi.mocked(apiModule.apiFetch).mock.calls[2][1]?.body)).session_id).toBeUndefined();
  });

  it("says when the detailed answer was withheld, and still shows the verified rules", async () => {
    vi.mocked(apiModule.apiFetch).mockResolvedValue(json(answer({ narrative: { status: "withheld_unverified_citations", unverified_citations: ["x"] } })));
    render(<LegalChatPanel />);
    ask("Question");
    expect(await screen.findByText(/withheld because some of its citations/i)).toBeTruthy();
    expect(screen.getByText("Verified legal sources")).toBeTruthy();
  });

  it("maps a known error code to its message, and retries the same question", async () => {
    vi.mocked(apiModule.apiFetch)
      .mockResolvedValueOnce(json({ error: "ENGINE_ERROR" }, 500))
      .mockResolvedValueOnce(json(answer()));
    render(<LegalChatPanel />);
    ask("Question");
    expect(await screen.findByText(/could not answer this question/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(await screen.findByText("Detailed written answer.")).toBeTruthy();
    expect(JSON.parse(String(vi.mocked(apiModule.apiFetch).mock.calls[1][1]?.body)).query).toBe("Question");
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
});
