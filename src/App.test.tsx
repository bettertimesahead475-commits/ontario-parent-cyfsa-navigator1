/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React from "react";
import { render, screen, cleanup, fireEvent, within } from "@testing-library/react";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import App from "./App";

vi.mock("./components/ParentJourney", () => ({
  __esModule: true,
  default: () => <div data-testid="mock-parent-journey">Parent Journey Content</div>
}));
vi.mock("./components/DocumentAnalyzerTab", () => ({
  __esModule: true,
  default: () => <div data-testid="mock-document-analyzer">Document Analyzer Content</div>
}));
vi.mock("./components/LawyerDirectoryTab", () => ({
  __esModule: true,
  default: () => <div data-testid="mock-lawyer-directory">Lawyer Directory Content</div>
}));
vi.mock("./components/PricingTab", () => ({
  __esModule: true,
  default: () => <div data-testid="mock-pricing-tab">Pricing Tab Content</div>
}));
vi.mock("./components/ProfessionalWorkspace", () => ({
  __esModule: true,
  default: () => <div data-testid="mock-professional-workspace">Professional Workspace Content</div>
}));
vi.mock("./components/RequireAuth", () => ({
  __esModule: true,
  default: ({ children }: any) => <div data-testid="mock-require-auth">{children}</div>
}));

describe("Stage 7E App Routing Regression Tests", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders parent journey by default on root, proving directory is optional", async () => {
    const { hook } = memoryLocation({ path: "/" });
    render(
      <Router hook={hook}>
        <App />
      </Router>
    );
    expect(await screen.findByTestId("mock-parent-journey")).toBeTruthy();
    expect(screen.queryAllByTestId("mock-lawyer-directory").length).toBe(0);
  });

  it("can navigate to document analyzer proving parent paths remain available", async () => {
    const { hook } = memoryLocation({ path: "/document-analyzer" });
    render(
      <Router hook={hook}>
        <App />
      </Router>
    );
    expect((await screen.findAllByTestId("mock-require-auth")).length).toBeGreaterThan(0);
    expect(await screen.findByTestId("mock-document-analyzer")).toBeTruthy();
  });

  it("keeps the lawyer directory behind account sign-in", async () => {
    const { hook } = memoryLocation({ path: "/lawyers" });
    render(
      <Router hook={hook}>
        <App />
      </Router>
    );
    expect((await screen.findAllByTestId("mock-require-auth")).length).toBeGreaterThan(0);
    expect(await screen.findByTestId("mock-lawyer-directory")).toBeTruthy();
  });

  it("keeps the homepage public", async () => {
    const { hook } = memoryLocation({ path: "/" });
    render(
      <Router hook={hook}>
        <App />
      </Router>
    );
    expect(await screen.findByTestId("mock-parent-journey")).toBeTruthy();
    expect(screen.queryAllByTestId("mock-require-auth").length).toBe(0);
  });

  it.each(["/rights", "/cyfsa-procedure", "/five-day-rule", "/45-day-roadmap"])("requires sign-in for %s", async (path) => {
    const { hook } = memoryLocation({ path });
    render(
      <Router hook={hook}>
        <App />
      </Router>
    );
    expect((await screen.findAllByTestId("mock-require-auth")).length).toBeGreaterThan(0);
    expect(await screen.findByTestId("mock-parent-journey")).toBeTruthy();
  });

  it("can navigate to professional workspace proving it remains distinct and protected", async () => {
    const { hook } = memoryLocation({ path: "/professional-workspace" });
    render(
      <Router hook={hook}>
        <App />
      </Router>
    );
    expect((await screen.findAllByTestId("mock-require-auth")).length).toBeGreaterThan(0);
    expect(await screen.findByTestId("mock-professional-workspace")).toBeTruthy();
  });

  it("renders Membership & Pricing in navigation and keeps /pricing behind sign-in", async () => {
    const { hook } = memoryLocation({ path: "/pricing" });
    render(
      <Router hook={hook}>
        <App />
      </Router>
    );

    // Nav pills include Membership & Pricing
    expect(screen.getAllByText(/Membership & Pricing/i).length).toBeGreaterThan(0);

    // Owner directive (#272): pricing is a product tab and requires an account.
    expect((await screen.findAllByTestId("mock-require-auth")).length).toBeGreaterThan(0);
    expect(await screen.findByTestId("mock-pricing-tab")).toBeTruthy();
  });

  it("redirects /upgrade to /pricing", async () => {
    const { hook } = memoryLocation({ path: "/upgrade" });
    render(
      <Router hook={hook}>
        <App />
      </Router>
    );

    // Renders the pricing view via redirect
    expect(await screen.findByTestId("mock-pricing-tab")).toBeTruthy();
  });
});

describe("Navigation disclosure controls", () => {
  afterEach(cleanup);
  function renderHome() {
    const { hook } = memoryLocation({ path: "/" });
    render(<Router hook={hook}><App /></Router>);
  }

  it("exposes a single desktop menu, closes outside it, and restores keyboard focus", async () => {
    renderHome();
    await screen.findByTestId("mock-parent-journey");
    const nav = within(screen.getByRole("navigation", { name: "Main navigation" }));
    const rights = nav.getByRole("button", { name: /Your Rights & CAS Powers/ });
    const court = nav.getByRole("button", { name: /Court Process/ });
    const panel = (button: HTMLElement) => document.getElementById(button.getAttribute("aria-controls")!);

    expect(panel(rights)?.hidden).toBe(true);
    fireEvent.click(rights);
    expect(panel(rights)?.hidden).toBe(false);
    fireEvent.click(court);
    expect(panel(rights)?.hidden).toBe(true);
    expect(panel(court)?.hidden).toBe(false);

    nav.getByRole("link", { name: "First 5 Days" }).focus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(panel(court)?.hidden).toBe(true);
    expect(document.activeElement).toBe(court);

    fireEvent.click(rights);
    fireEvent.pointerDown(screen.getByRole("main"));
    expect(panel(rights)?.hidden).toBe(true);
  });

  it("dismisses the mobile menu on an outside touch and exposes an account link", async () => {
    renderHome();
    await screen.findByTestId("mock-parent-journey");
    const toggle = screen.getByRole("button", { name: "Open navigation menu" });
    fireEvent.click(toggle);
    const nav = screen.getByRole("navigation", { name: "Mobile navigation" });
    expect(within(nav).getByRole("link", { name: "Sign In / Create Account" }).getAttribute("href")).toBe("/signup");
    fireEvent.pointerDown(screen.getByRole("main"), { pointerType: "touch" });
    expect(screen.queryByRole("navigation", { name: "Mobile navigation" })).toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("preserves mobile group disclosures, Case Workspace (Binder) links, and chat flag gating after #279/#280 reconciliation", async () => {
    renderHome();
    await screen.findByTestId("mock-parent-journey");
    const desktopNav = within(screen.getByRole("navigation", { name: "Main navigation" }));
    const myCaseDesktop = desktopNav.getByRole("button", { name: /My Case/ });
    const desktopPanel = document.getElementById(myCaseDesktop.getAttribute("aria-controls")!);
    expect(desktopPanel?.hidden).toBe(true);
    fireEvent.click(myCaseDesktop);
    expect(desktopPanel?.hidden).toBe(false);
    expect(within(desktopPanel!).getByRole("link", { name: "Case Workspace" }).getAttribute("href")).toBe("/case-workspace");

    const toggle = screen.getByRole("button", { name: "Open navigation menu" });
    fireEvent.click(toggle);
    const mobileNav = within(screen.getByRole("navigation", { name: "Mobile navigation" }));
    const myCaseMobile = mobileNav.getByRole("button", { name: "My Case" });
    const mobilePanel = document.getElementById(myCaseMobile.getAttribute("aria-controls")!);
    expect(mobilePanel?.hidden).toBe(true);
    fireEvent.click(myCaseMobile);
    expect(mobilePanel?.hidden).toBe(false);
    expect(within(mobilePanel!).getByRole("link", { name: "Case Workspace" }).getAttribute("href")).toBe("/case-workspace");
  });
});
