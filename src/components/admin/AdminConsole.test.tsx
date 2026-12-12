// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

// Unmount after every test in this file, so one test's console never leaks into the next (duplicate buttons).
afterEach(() => { cleanup(); });

const apiFetch = vi.fn();
vi.mock("../../utils/api", () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));

import AdminConsole from "./AdminConsole";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("AdminConsole", () => {
  beforeEach(() => { apiFetch.mockReset(); sessionStorage.clear(); localStorage.clear(); });

  it("shows a sign-in message for a signed-out visitor and asks for no secret", async () => {
    apiFetch.mockResolvedValue(json(401, { code: "AUTH_REQUIRED" }));
    render(<AdminConsole />);
    expect(await screen.findByText(/Sign in with your administrator Google account/)).toBeTruthy();
    expect(document.querySelector('input[type="password"]')).toBeNull();
    expect(apiFetch).toHaveBeenCalledWith("/api/admin/session");
  });

  it("refuses a signed-in customer who is not an administrator", async () => {
    apiFetch.mockResolvedValue(json(403, { code: "ADMIN_REQUIRED" }));
    render(<AdminConsole />);
    expect(await screen.findByText("This account is not an administrator.")).toBeTruthy();
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it("loads the overview for an administrator and never stores anything in browser storage", async () => {
    apiFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/session")) return json(200, { admin: true, email: "owner@example.com" });
      if (url.endsWith("/monitoring/status")) return json(200, { healthy: true, checkedAt: "2026-11-25T00:00:00Z", status: { liveAnalysisReady: true, forensicQueueReady: true }, database: { reachable: true, latencyMs: 40 }, stuckJobs: [], recentFailures: [] });
      if (url.endsWith("/usage")) return json(200, { jobsLast24h: 2, byMode: {}, failuresByCode: {} });
      if (url.endsWith("/revenue")) return json(200, { totals: { approvedAmount: 0, refundedAmount: 0, netAmount: 0, bankConfirmedAmount: 0, disputedAmount: 0, pendingAmount: 0 }, byMonth: [], byPlan: [] });
      return json(404, {});
    });
    render(<AdminConsole />);
    await waitFor(() => expect(screen.getByText("Healthy")).toBeTruthy());
    expect(screen.getByText(/Signed in as owner@example.com/)).toBeTruthy();
    expect(sessionStorage.length).toBe(0);
    // Option A (owner-approved 2026-12-05): exactly the non-sensitive analytics opt-out boolean may be stored, with the value "true".
    // Every other key, token or credential remains forbidden.
    const storedKeys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) as string);
    expect(storedKeys.every((k) => k === "cyfsa_analytics_internal")).toBe(true);
    for (const k of storedKeys) expect(localStorage.getItem(k)).toBe("true");
    for (const [, init] of apiFetch.mock.calls) expect(JSON.stringify(init ?? {})).not.toMatch(/admin-secret/i);
  });

  it("with analytics enabled, stores only the non-secret internal-traffic opt-out flag (no credential, no session)", async () => {
    vi.stubEnv("VITE_ANALYTICS_ENABLED", "true");
    try {
      apiFetch.mockImplementation(async (url: string) => {
        if (url.endsWith("/session")) return json(200, { admin: true, email: "owner@example.com" });
        if (url.endsWith("/monitoring/status")) return json(200, { healthy: true, checkedAt: "2026-11-25T00:00:00Z", status: { liveAnalysisReady: true, forensicQueueReady: true }, database: { reachable: true, latencyMs: 40 }, stuckJobs: [], recentFailures: [] });
        if (url.endsWith("/usage")) return json(200, { jobsLast24h: 2, byMode: {}, failuresByCode: {} });
        if (url.endsWith("/revenue")) return json(200, { totals: { approvedAmount: 0, refundedAmount: 0, netAmount: 0, bankConfirmedAmount: 0, disputedAmount: 0, pendingAmount: 0 }, byMonth: [], byPlan: [] });
        return json(404, {});
      });
      render(<AdminConsole />);
      await waitFor(() => expect(screen.getByText("Healthy")).toBeTruthy());
      expect(sessionStorage.length).toBe(0);
      expect(Object.keys(localStorage)).toEqual(["cyfsa_analytics_internal"]);
      expect(localStorage.getItem("cyfsa_analytics_internal")).toBe("true");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("submits the displayed credits used with a manual credit restore", async () => {
    apiFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/session")) return json(200, { admin: true, email: "owner@example.com" });
      if (url.endsWith("/payments/overview")) return json(200, { payments: [{
        referenceNumber: "PS-RESTORE", sessionId: "session-1", creditsGranted: 5, creditsConsumed: 3, accessStatus: "active",
      }] });
      if (url.endsWith("/credits/restore")) return json(409, { error: "Credits used have changed." });
      return json(404, {});
    });
    const prompt = vi.spyOn(window, "prompt").mockReturnValueOnce("1").mockReturnValueOnce("Failed analysis");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    try {
      render(<AdminConsole />);
      fireEvent.click(await screen.findByRole("button", { name: "Payments" }));
      fireEvent.click(await screen.findByRole("button", { name: "Restore credit" }));
      expect(await screen.findByText("Credits used have changed.")).toBeTruthy();
      const request = apiFetch.mock.calls.find(([url]) => url === "/api/admin/credits/restore");
      expect(JSON.parse(request?.[1].body)).toEqual({
        sessionId: "session-1", credits: 1, expectedUsed: 3, reason: "Failed analysis",
      });
    } finally {
      prompt.mockRestore();
      confirm.mockRestore();
    }
  });
});

describe("AdminConsole financial reporting (DEVIN-FIN-01)", () => {
  beforeEach(() => { apiFetch.mockReset(); });
  it("shows a warning and 'unavailable' (never $0.00) when refunds cannot be established", async () => {
    apiFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/session")) return json(200, { admin: true, email: "owner@example.com" });
      if (url.endsWith("/monitoring/status")) return json(200, { healthy: true, checkedAt: "2026-11-25T00:00:00Z", status: {}, database: { reachable: true, latencyMs: 1 }, stuckJobs: [], recentFailures: [] });
      if (url.endsWith("/usage")) return json(200, { jobsLast24h: 0, byMode: {}, failuresByCode: {} });
      if (url.endsWith("/revenue")) return json(200, {
        reporting: { complete: false, warnings: ["Refund and bank-settlement records could not be read."] },
        totals: { approvedAmount: 49, refundedAmount: null, netAmount: null, bankConfirmedAmount: null, disputedAmount: null, pendingAmount: 0 },
        byMonth: [{ month: "2026-11", approved: 1, approvedAmount: 49, refundedAmount: null }], byPlan: [],
      });
      return json(404, {});
    });
    const { container, findAllByText } = render(<AdminConsole />);
    expect((await findAllByText("Figures incomplete.")).length).toBeGreaterThan(0);
    const text = container.textContent || "";
    expect(text).toMatch(/records could not be read/);
    expect(text).toContain("Refunded: unavailable");
    expect(text).toContain("Net: unavailable");
    expect(text).not.toMatch(/Refunded: \$0\.00|Net: \$0\.00|Bank confirmed: \$0\.00/);
    expect(text).toContain("Approved: $49.00"); // authoritative payment total still shown
  });

  it("flags the Packages totals as incomplete and never renders a missing figure as $0.00", async () => {
    apiFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/session")) return json(200, { admin: true, email: "owner@example.com" });
      if (url.endsWith("/monitoring/status")) return json(200, { healthy: true, checkedAt: "2026-11-25T00:00:00Z", status: {}, database: { reachable: true, latencyMs: 1 }, stuckJobs: [], recentFailures: [] });
      if (url.endsWith("/usage")) return json(200, { jobsLast24h: 0, byMode: {}, failuresByCode: {} });
      if (url.endsWith("/revenue")) return json(200, {
        reporting: { complete: false, warnings: ["Bank-settlement records could not be read."] },
        totals: { approvedAmount: 49, refundedAmount: 0, netAmount: 49, bankConfirmedAmount: null, disputedAmount: null, pendingAmount: 0 },
        byMonth: [], byPlan: [{ plan: "guide", approved: 1, approvedAmount: null, pending: 0 }],
      });
      return json(404, {});
    });
    const { container } = render(<AdminConsole />);
    // Revenue card and Packages card each carry the warning.
    await waitFor(() => expect(container.textContent).toContain("Packages"));
    await waitFor(() => expect(container.querySelectorAll("strong").length).toBeGreaterThan(0));
    await waitFor(() => expect((container.textContent || "").match(/Figures incomplete\./g)?.length).toBe(2));
    const text = container.textContent || "";
    expect(text).toContain("Bank confirmed: unavailable");
    expect(text).not.toMatch(/Bank confirmed: \$0\.00/);
  });
});

describe("AdminConsole approval message with transactional email", () => {
  beforeEach(() => { apiFetch.mockReset(); vi.restoreAllMocks(); });

  const payment = { referenceNumber: "PS-AAAA1111", customerEmail: "parent@example.test", package: "Basic", amount: 19.99, submittedAt: "2026-11-25T00:00:00Z", status: "pending", bankSettlementStatus: "pending_settlement", accessStatus: "pending" };
  const setup = (approval: Record<string, unknown>) => {
    vi.spyOn(window, "prompt").mockReturnValue("19.99");
    vi.spyOn(window, "confirm").mockReturnValue(true);
    apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/session")) return json(200, { admin: true, email: "owner@example.com" });
      if (url.endsWith("/payments/overview")) return json(200, { payments: [payment], reporting: { warnings: [] } });
      if (url.endsWith("/payments/approve") && init?.method === "POST") return json(200, { success: true, customerEmail: "parent@example.test", accessCode: "ABCD-EFGH-JKMN", expiresAt: "2026-12-09T00:00:00Z", ...approval });
      return json(404, {});
    });
    render(<AdminConsole initialSection="payments" />);
  };

  it("tells the administrator not to send the code again when it was queued for email", async () => {
    setup({ emailsQueued: { confirmation: true, receipt: true, accessCode: true } });
    (await screen.findByRole("button", { name: "Approve" })).click();
    expect(await screen.findByText(/queued for email to the customer: do not send it yourself/)).toBeTruthy();
    expect(screen.queryByText(/Send it now/)).toBeNull();
  });

  it("still asks for manual delivery when the code was not queued", async () => {
    setup({ emailsQueued: { confirmation: false, receipt: false, accessCode: false } });
    (await screen.findByRole("button", { name: "Approve" })).click();
    expect(await screen.findByText(/Send it now: it is shown only once/)).toBeTruthy();
  });
});
describe("AdminConsole trust e-Transfer section", () => {
  beforeEach(() => { apiFetch.mockReset(); sessionStorage.clear(); localStorage.clear(); });

  const trustPayload = {
    summary: {
      verifiedRevenueCad: 19.99, verifiedOrderCount: 1, pendingVerificationCad: 49.99, pendingVerificationOrderCount: 1,
      unconfirmedPendingOrderCount: 2, suspendedOrderCount: 0, refundedOrderCount: 0, refundedCad: 0,
      accessCodesIssued: 2, accessCodesRedeemed: 1,
    },
    openConfirmations: [{ referenceNumber: "PS-BBBB2", plan: "Pro", amountCad: 49.99, confirmedAt: "2026-12-04T10:00:00Z" }],
  };

  function trustSetup(trustResult: unknown = trustPayload) {
    const posts: Array<{ url: string; body: any }> = [];
    apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/session")) return json(200, { admin: true, email: "owner@example.com" });
      if (url.endsWith("/trust-interac") && (!init || !init.method || init.method === "GET")) return json(200, trustResult);
      if (url.endsWith("/trust-interac") && init?.method === "POST") {
        posts.push({ url, body: JSON.parse(String(init.body)) });
        return json(200, { success: true });
      }
      if (url.endsWith("/monitoring/status")) return json(200, { healthy: true, checkedAt: "2026-12-04T00:00:00Z", status: {}, database: { reachable: true, latencyMs: 1 }, stuckJobs: [], recentFailures: [] });
      if (url.endsWith("/usage")) return json(200, { jobsLast24h: 0, byMode: {}, failuresByCode: {} });
      if (url.endsWith("/revenue")) return json(200, { totals: {}, byMonth: [], byPlan: [] });
      return json(404, {});
    });
    return posts;
  }

  it("renders verified revenue and pending verification as separate figures", async () => {
    trustSetup();
    render(<AdminConsole />);
    fireEvent.click((await screen.findAllByRole("button", { name: "Trust e-Transfer" }))[0]);
    expect(await screen.findByText("Verified revenue (CAD)")).toBeTruthy();
    expect(screen.getAllByText("$19.99").length).toBeGreaterThan(0);
    expect(screen.getByText("Pending verification (CAD, not revenue)")).toBeTruthy();
    expect(screen.getAllByText("$49.99").length).toBeGreaterThan(0);
    expect(screen.getByText("PS-BBBB2")).toBeTruthy();
    expect(screen.getByText(/Pending money is not revenue/)).toBeTruthy();
  });

  it("suspends an order only after confirmation and a reason, and sends them to the server", async () => {
    const posts = trustSetup();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const prompt = vi.spyOn(window, "prompt").mockReturnValueOnce("suspected duplicate");
    try {
      render(<AdminConsole />);
      fireEvent.click((await screen.findAllByRole("button", { name: "Trust e-Transfer" }))[0]);
      fireEvent.click(await screen.findByRole("button", { name: "Suspend" }));
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Suspend PS-BBBB2?"));
      await waitFor(() => expect(posts).toHaveLength(1));
      expect(posts[0].body).toEqual({ action: "suspend", referenceNumber: "PS-BBBB2", reason: "suspected duplicate" });
    } finally {
      confirm.mockRestore();
      prompt.mockRestore();
    }
  });

  it("sends nothing when the owner cancels the confirmation", async () => {
    const posts = trustSetup();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const prompt = vi.spyOn(window, "prompt");
    try {
      render(<AdminConsole />);
      fireEvent.click((await screen.findAllByRole("button", { name: "Trust e-Transfer" }))[0]);
      fireEvent.click(await screen.findByRole("button", { name: "Suspend" }));
      expect(confirm).toHaveBeenCalled();
      expect(prompt).not.toHaveBeenCalled();
      expect(posts).toHaveLength(0);
    } finally {
      confirm.mockRestore();
      prompt.mockRestore();
    }
  });

  it("refuses to send an action without a reason of at least 3 characters", async () => {
    const posts = trustSetup();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const prompt = vi.spyOn(window, "prompt").mockReturnValueOnce("no");
    try {
      render(<AdminConsole />);
      fireEvent.click((await screen.findAllByRole("button", { name: "Trust e-Transfer" }))[0]);
      fireEvent.click(await screen.findByRole("button", { name: "Suspend" }));
      expect(await screen.findByText("A reason of at least 3 characters is required.")).toBeTruthy();
      expect(posts).toHaveLength(0);
    } finally {
      confirm.mockRestore();
      prompt.mockRestore();
    }
  });

  it("unsuspends by reference, with confirmation and a reason", async () => {
    const posts = trustSetup();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const prompt = vi.spyOn(window, "prompt").mockReturnValueOnce("ps-cccc3").mockReturnValueOnce("reconciled deposit");
    try {
      render(<AdminConsole />);
      fireEvent.click((await screen.findAllByRole("button", { name: "Trust e-Transfer" }))[0]);
      fireEvent.click(await screen.findByRole("button", { name: "Unsuspend an order…" }));
      await waitFor(() => expect(posts).toHaveLength(1));
      expect(posts[0].body).toEqual({ action: "unsuspend", referenceNumber: "PS-CCCC3", reason: "reconciled deposit" });
    } finally {
      confirm.mockRestore();
      prompt.mockRestore();
    }
  });
});

describe("AdminConsole partial refund (Migration H)", () => {
  beforeEach(() => { apiFetch.mockReset(); vi.restoreAllMocks(); });
  const payment = { referenceNumber: "PS-BBBB2222", customerEmail: "parent@example.test", package: "Premium", amount: 49.99, submittedAt: "2026-11-25T00:00:00Z", status: "approved", bankSettlementStatus: "pending_settlement", accessStatus: "active" };
  const preview = { full: false, amount: 20, amountCents: 2000, paidAmount: 49.99, priorRefunds: 5, refundedTotal: 25, remainingRefundable: 24.99,
    analyses: { purchased: 5, consumed: 3, reserved: 1, unused: 1 }, analysesRemoved: 1, analysesNotRemovable: 1, daysRemoved: 0,
    warnings: ["This refund is worth 1 more analysis(es) than remain unused."] };

  it("previews purchased, consumed, reserved and unused analyses, prior refunds and warnings, and a retry reuses the same key", async () => {
    const prompts = ["20.00", "goodwill", "20", "goodwill"];
    vi.spyOn(window, "prompt").mockImplementation(() => prompts.shift() ?? null);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const refunds: Record<string, unknown>[] = [];
    let previews = 0;
    apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/session")) return json(200, { admin: true, email: "owner@example.com" });
      if (url.endsWith("/payments/overview")) return json(200, { payments: [payment], reporting: { warnings: [] } });
      // Once the first attempt may be recorded, a fresh preview of the same amount would exceed what is left.
      if (url.endsWith("/payments/refund-preview")) { previews++; return previews === 1 ? json(200, preview) : json(409, { code: "REFUND_EXCEEDS_REMAINING", error: "More than is still refundable." }); }
      if (url.endsWith("/payments/refund")) {
        refunds.push(JSON.parse(String(init?.body)));
        return refunds.length === 1 ? json(503, { code: "ADMIN_STORE_UNAVAILABLE", error: "The database did not respond." })
          : json(200, { ...preview, success: true, partial: true, note: "Recorded only." });
      }
      return json(404, {});
    });
    render(<AdminConsole initialSection="payments" />);
    (await screen.findByRole("button", { name: "Record partial refund" })).click();
    expect(await screen.findByText(/The database did not respond/)).toBeTruthy();
    const text = confirm.mock.calls[0][0];
    expect(text).toContain("PARTIAL refund of $20.00");
    expect(text).toContain("refunded before $5.00");
    expect(text).toContain("still refundable after this $24.99");
    expect(text).toContain("5 purchased, 3 consumed, 1 reserved (in progress), 1 unused");
    expect(text).toContain("WARNING: This refund is worth 1 more");
    screen.getByRole("button", { name: "Record partial refund" }).click();
    expect(await screen.findByText(/Partial refund of \$20.00 recorded/)).toBeTruthy();
    expect(refunds).toHaveLength(2);
    expect(previews).toBe(1); // the retry resends the saved key without a fresh preview
    expect(confirm.mock.calls[1][0]).toContain("Retry the earlier PARTIAL refund of $20.00");
    expect(refunds[0]).toMatchObject({ referenceNumber: "PS-BBBB2222", amount: "20.00", reason: "goodwill" });
    expect(String(refunds[0].idempotencyKey)).toMatch(/^[0-9a-f]{32}$/);
    expect(refunds[1].idempotencyKey).toBe(refunds[0].idempotencyKey); // "20" is the same amount: same refund, not a second one
    expect(screen.getAllByRole("button", { name: "Record full refund" }).length).toBeGreaterThan(0);
  });

  it("a cancelled dialog is not a retry: the next attempt previews again; a second click while one is open is ignored", async () => {
    const prompts = ["20.00", "20.00", "goodwill"];
    vi.spyOn(window, "prompt").mockImplementation(() => prompts.shift() ?? null);
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    let previews = 0; let release: () => void = () => undefined;
    const refunds: Record<string, unknown>[] = [];
    apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/session")) return json(200, { admin: true, email: "owner@example.com" });
      if (url.endsWith("/payments/overview")) return json(200, { payments: [payment], reporting: { warnings: [] } });
      if (url.endsWith("/payments/refund-preview")) { previews++; if (previews === 1) await new Promise<void>((r) => { release = r; }); return json(200, preview); }
      if (url.endsWith("/payments/refund")) { refunds.push(JSON.parse(String(init?.body))); return json(200, { ...preview, success: true, partial: true, note: "Recorded only." }); }
      return json(404, {});
    });
    const view = within(render(<AdminConsole initialSection="payments" />).container);
    const button = await view.findByRole("button", { name: "Record partial refund" });
    button.click();
    await waitFor(() => expect(previews).toBe(1));
    button.click(); // while the first preview is still loading
    release();
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1)); // cancelled
    expect(previews).toBe(1);
    expect(refunds).toHaveLength(0);
    view.getByRole("button", { name: "Record partial refund" }).click();
    expect(await view.findByText(/Partial refund of \$20.00 recorded/)).toBeTruthy();
    expect(previews).toBe(2);
    expect(confirm.mock.calls[1][0]).toContain("Record a PARTIAL refund of $20.00");
    expect(refunds).toHaveLength(1);
  });
});
