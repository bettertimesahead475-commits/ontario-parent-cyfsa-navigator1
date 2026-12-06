// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import LegalAssistantUnavailable from "./LegalAssistantUnavailable";

vi.mock("wouter", () => ({ Link: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
afterEach(() => cleanup());

describe("LegalAssistantUnavailable (synthetic)", () => {
  it("says the feature is off, names the unaffected tools, and offers the case workspace link", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    render(<LegalAssistantUnavailable />);
    expect(screen.getByRole("heading", { name: "Legal Assistant is not available yet" })).toBeTruthy();
    expect(screen.getByText(/case workspace and document analyzer are not affected/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to your case workspace" }).getAttribute("href")).toBe("/case-workspace");
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
