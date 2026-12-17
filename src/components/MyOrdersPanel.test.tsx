// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import MyOrdersPanel, { ORDER_REFRESH_MS } from "./MyOrdersPanel";
import * as api from "../utils/api";

const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); });

describe("MyOrdersPanel", () => {
  it("renders nothing and makes no request when signed out", () => {
    const spy = vi.spyOn(api, "apiFetch");
    const { container } = render(<MyOrdersPanel signedIn={false} onActivated={() => {}} />);
    expect(container.innerHTML).toBe("");
    expect(spy).not.toHaveBeenCalled();
  });

  it("shows order states, pending instructions and a renewal reminder", async () => {
    vi.spyOn(api, "apiFetch").mockResolvedValue(ok({
      orders: [
        { referenceNumber: "PS-PEND2345", plan: "Premium", amount: 49.99, state: "awaiting_verification", submittedAt: null, instructions: "Send an Interac e-transfer for $49.99 CAD" },
        { referenceNumber: "PS-USED2345", plan: "Pro", amount: 149, state: "activated", submittedAt: null },
      ],
      entitlements: [{ tier: "Pro", expiresAt: "2026-12-01T00:00:00Z", daysLeft: 3, renewalDue: true }],
    }));
    render(<MyOrdersPanel signedIn onActivated={() => {}} />);
    expect(await screen.findByText("Awaiting payment verification")).toBeTruthy();
    expect(screen.getByText(/\$49\.99 CAD/)).toBeTruthy();
    expect(screen.getByText("Activated")).toBeTruthy();
    expect(screen.getByText(/ends in 3 days/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Activate now" })).toBeNull();
  });

  it("activates a verified order and stores the session for this account", async () => {
    const onActivated = vi.fn();
    const spy = vi.spyOn(api, "apiFetch").mockImplementation(async (url: any) => url === "/api/claim-purchase"
      ? ok({ success: true, tier: "Premium", token: "tok", email: "parent@example.com" })
      : ok({ orders: [{ referenceNumber: "PS-READY234", plan: "Premium", amount: 49.99, state: "ready_to_activate", submittedAt: null }], entitlements: [] }));
    render(<MyOrdersPanel signedIn onActivated={onActivated} />);
    fireEvent.click(await screen.findByRole("button", { name: "Activate now" }));
    await waitFor(() => expect(onActivated).toHaveBeenCalledWith("Premium"));
    const claim = spy.mock.calls.find(([u]) => u === "/api/claim-purchase");
    expect(JSON.parse(String(claim?.[1]?.body))).toEqual({ referenceNumber: "PS-READY234" });
    expect(Object.values({ ...localStorage })).toContain("tok");
    expect(await screen.findByRole("status")).toBeTruthy();
  });

  it("announces a refused activation", async () => {
    vi.spyOn(api, "apiFetch").mockImplementation(async (url: any) => url === "/api/claim-purchase"
      ? ok({ error: "Your payment has not been verified yet.", code: "PAYMENT_NOT_VERIFIED" }, 409)
      : ok({ orders: [{ referenceNumber: "PS-READY234", plan: "Premium", amount: 49.99, state: "ready_to_activate", submittedAt: null }], entitlements: [] }));
    render(<MyOrdersPanel signedIn onActivated={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Activate now" }));
    expect((await screen.findByRole("alert")).textContent).toContain("not been verified");
  });
  it("drops the previous account's orders on sign-out and reports renewal-due plans", async () => {
    const onRenewalDue = vi.fn();
    vi.spyOn(api, "apiFetch").mockResolvedValue(ok({
      orders: [{ referenceNumber: "PS-PEND2345", plan: "Pro", amount: 149, state: "activated", submittedAt: null }],
      entitlements: [{ tier: "Pro", expiresAt: "2026-12-01T00:00:00Z", daysLeft: 2, renewalDue: true }],
    }));
    const { rerender, container } = render(<MyOrdersPanel signedIn onActivated={() => {}} onRenewalDue={onRenewalDue} />);
    expect(await screen.findByText("PS-PEND2345")).toBeTruthy();
    expect(onRenewalDue).toHaveBeenLastCalledWith(["Pro", "Premium"]);
    rerender(<MyOrdersPanel signedIn={false} onActivated={() => {}} onRenewalDue={onRenewalDue} />);
    expect(container.innerHTML).toBe("");
    expect(onRenewalDue).toHaveBeenLastCalledWith([]);
  });

  it("warns instead of giving instructions for an order at an outdated price", async () => {
    vi.spyOn(api, "apiFetch").mockResolvedValue(ok({ orders: [{ referenceNumber: "PS-OLD23456", plan: "Premium", amount: 89, state: "awaiting_verification", submittedAt: null, priceOutdated: true }], entitlements: [] }));
    render(<MyOrdersPanel signedIn onActivated={() => {}} />);
    expect(await screen.findByText(/outdated price/)).toBeTruthy();
  });

  it("restores an activated plan on this browser while its access is active", async () => {
    const onActivated = vi.fn();
    vi.spyOn(api, "apiFetch").mockImplementation(async (url: any) => url === "/api/claim-purchase"
      ? ok({ success: true, restored: true, tier: "Pro", token: "tok-restored", email: "parent@example.com" })
      : ok({ orders: [{ referenceNumber: "PS-USED2345", plan: "Pro", amount: 149, state: "activated", submittedAt: null, accessActive: true }],
        entitlements: [{ tier: "Pro", expiresAt: "2026-12-20T00:00:00Z", daysLeft: 20, renewalDue: false }] }));
    render(<MyOrdersPanel signedIn onActivated={onActivated} />);
    fireEvent.click(await screen.findByRole("button", { name: "Use on this browser" }));
    await waitFor(() => expect(onActivated).toHaveBeenCalledWith("Pro"));
    expect(Object.values({ ...localStorage })).toContain("tok-restored");
    expect((await screen.findByRole("status")).textContent).toContain("on this browser");
  });

  it("offers restore only on the order whose own access is still active", async () => {
    vi.spyOn(api, "apiFetch").mockResolvedValue(ok({ orders: [
      { referenceNumber: "PS-USED2345", plan: "Pro", amount: 149, state: "activated", submittedAt: null },
      { referenceNumber: "PS-NEWR2345", plan: "Pro", amount: 149, state: "activated", submittedAt: null, accessActive: true },
    ], entitlements: [{ tier: "Pro", expiresAt: "2026-12-20T00:00:00Z", daysLeft: 20, renewalDue: false }] }));
    render(<MyOrdersPanel signedIn onActivated={() => {}} />);
    await screen.findByText("PS-USED2345");
    expect(screen.getAllByRole("button", { name: "Use on this browser" })).toHaveLength(1);
  });

  it("does not offer early renewal of a Premium pack, which would start a new pack", async () => {
    const onRenewalDue = vi.fn();
    vi.spyOn(api, "apiFetch").mockResolvedValue(ok({ orders: [], entitlements: [{ tier: "Premium", expiresAt: "2026-12-01T00:00:00Z", daysLeft: 3, renewalDue: true }] }));
    render(<MyOrdersPanel signedIn onActivated={() => {}} onRenewalDue={onRenewalDue} />);
    expect(await screen.findByText(/buy a new pack once it ends/)).toBeTruthy();
    expect(onRenewalDue).toHaveBeenLastCalledWith(["Pro"]);
  });

  it("re-opens checkout for a plan whose access has ended", async () => {
    const onRenewalDue = vi.fn();
    vi.spyOn(api, "apiFetch").mockResolvedValue(ok({ orders: [{ referenceNumber: "PS-USED2345", plan: "Premium", amount: 49.99, state: "activated", submittedAt: null }], entitlements: [] }));
    render(<MyOrdersPanel signedIn onActivated={() => {}} onRenewalDue={onRenewalDue} />);
    await screen.findByText("PS-USED2345");
    expect(onRenewalDue).toHaveBeenLastCalledWith(["Premium", "Pro"]);
  });

  it("refreshes itself while an order waits for payment, so Activate now appears without a manual refresh", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let call = 0;
      const spy = vi.spyOn(api, "apiFetch").mockImplementation(async () => {
        call++;
        const state = call === 1 ? "awaiting_verification" : "ready_to_activate";
        return ok({ orders: [{ referenceNumber: "PS-WAIT2345", plan: "Basic", amount: 19.99, state, submittedAt: null }], entitlements: [] });
      });
      render(<MyOrdersPanel signedIn onActivated={() => {}} />);
      expect(await screen.findByText("Awaiting payment verification")).toBeTruthy();
      vi.advanceTimersByTime(ORDER_REFRESH_MS);
      expect(await screen.findByRole("button", { name: "Activate now" })).toBeTruthy();
      const before = spy.mock.calls.length;
      vi.advanceTimersByTime(ORDER_REFRESH_MS * 3);
      // Nothing is waiting any more, so polling stopped.
      expect(spy.mock.calls.length).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });
});
