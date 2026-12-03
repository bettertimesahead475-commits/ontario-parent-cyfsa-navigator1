// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import CaseSaveStatus from "./CaseSaveStatus";
import { LEGACY_SYNC_QUEUE_KEY } from "../utils/caseWorkspace/syncClient";

const flushQueue = vi.fn();
vi.mock("../utils/caseWorkspace/durableQueue", async () => {
  const actual = await vi.importActual<typeof import("../utils/caseWorkspace/durableQueue")>("../utils/caseWorkspace/durableQueue");
  return {
    ...actual,
    defaultJobStore: async () => ({ persistence: "memory", list: async () => [], put: async () => undefined, remove: async () => undefined }),
    flushQueue: (...args: unknown[]) => flushQueue(...args),
    retryFailedJobs: async () => undefined,
  };
});

beforeEach(() => {
  localStorage.clear();
  flushQueue.mockReset();
});
afterEach(() => cleanup());

describe("CaseSaveStatus", () => {
  it("warns that pending documents are lost on refresh when the queue is memory-only, and offers another save", async () => {
    flushQueue.mockResolvedValue({ saved: 0, waiting: 2, failed: 0, persistence: "memory" });
    render(<CaseSaveStatus />);
    const warning = await screen.findByTestId("memory-only-warning");
    expect(warning.textContent).toContain("will be lost");
    expect(warning.textContent).toContain("2 items");
    fireEvent.click(screen.getByRole("button", { name: "Try saving again" }));
    await waitFor(() => expect(flushQueue).toHaveBeenCalledTimes(2));
  });

  it("does not show the memory warning when storage is durable", async () => {
    flushQueue.mockResolvedValue({ saved: 0, waiting: 1, failed: 0, persistence: "durable" });
    render(<CaseSaveStatus />);
    await screen.findByText(/Saving 1 item/);
    expect(screen.queryByTestId("memory-only-warning")).toBeNull();
  });

  it("does not show the memory warning when nothing is waiting", async () => {
    flushQueue.mockResolvedValue({ saved: 3, waiting: 0, failed: 0, persistence: "memory" });
    render(<CaseSaveStatus />);
    await screen.findByText(/saved to your case/);
    expect(screen.queryByTestId("memory-only-warning")).toBeNull();
  });

  it("finds an old unowned queue, says it was not sent, and deletes it only when asked", async () => {
    flushQueue.mockResolvedValue({ saved: 0, waiting: 0, failed: 0, persistence: "durable" });
    localStorage.setItem(LEGACY_SYNC_QUEUE_KEY, JSON.stringify([{ analysisId: "old" }]));
    render(<CaseSaveStatus />);
    const notice = await screen.findByTestId("legacy-queue-notice");
    expect(notice.textContent).toContain("not linked to any account");
    expect(localStorage.getItem(LEGACY_SYNC_QUEUE_KEY)).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Delete them from this browser" }));
    await waitFor(() => expect(screen.queryByTestId("legacy-queue-notice")).toBeNull());
    expect(localStorage.getItem(LEGACY_SYNC_QUEUE_KEY)).toBeNull();
  });
});
