// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import StartLandingPage, { START_PAGE_PRICE } from "./StartLandingPage";

describe("StartLandingPage (/start ad landing page)", () => {
  afterEach(cleanup);
  it("leads with one headline and sends the free-review buttons to the analyzer", () => {
    render(<StartLandingPage />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toMatch(/Understand your CAS documents in plain language/);
    const buttons = screen.getAllByText("Start my free review");
    expect(buttons.length).toBe(2);
    for (const b of buttons) expect(b.closest("a")?.getAttribute("href")).toBe("/document-analyzer");
  });

  it("states the price shown at checkout and the not-legal-advice limits", () => {
    render(<StartLandingPage />);
    expect(START_PAGE_PRICE).toBe("$19.99 CAD");
    expect(screen.getByText(/review packs start at \$19\.99 CAD/)).toBeTruthy();
    expect(screen.getByText(/Information, not legal advice/)).toBeTruthy();
    expect(screen.getByText(/does not predict your case/)).toBeTruthy();
  });

  it("makes no outcome, scoring or win claims", () => {
    const { container } = render(<StartLandingPage />);
    const text = container.textContent || "";
    expect(text).not.toMatch(/\b(win|guarantee|get your (child|kids) back|forensic|score)\b/i);
  });
});
