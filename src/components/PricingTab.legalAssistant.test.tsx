// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import PricingTab from "./PricingTab";
import { LEGAL_ASSISTANT_PRICING_LINE } from "../utils/legalAssistantAvailability";

vi.mock("wouter", () => ({ useLocation: () => ["/pricing", vi.fn()], Link: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock("../utils/firebase", () => ({ auth: { currentUser: null }, signInMinimal: vi.fn(async () => ({ email: "t@example.com" })) }));

afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

function renderPricing() {
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ prices: { Pro: 149 } }) })));
  render(<PricingTab currentTier={"Free" as never} onChangeTier={vi.fn()} />);
}

describe("PricingTab Legal Assistant line (synthetic)", () => {
  it("does not claim the Legal Assistant while the feature is off", () => {
    vi.stubEnv("VITE_LEGAL_CHAT_ENABLED", "false");
    renderPricing();
    expect(screen.queryByText(LEGAL_ASSISTANT_PRICING_LINE)).toBeNull();
  });

  it("lists the Legal Assistant only when the same gate is on", () => {
    vi.stubEnv("VITE_LEGAL_CHAT_ENABLED", "true");
    renderPricing();
    expect(screen.getByText(LEGAL_ASSISTANT_PRICING_LINE)).toBeTruthy();
  });
});
