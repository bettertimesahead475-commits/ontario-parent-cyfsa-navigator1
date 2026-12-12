// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://cyfsanavigator.com/"}
import React, { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, act } from "@testing-library/react";
import AnalyticsConsentBanner from "./AnalyticsConsentBanner";
import { setAnalyticsConsent, setInternalAnalyticsExcluded } from "../lib/analytics";

const send = vi.fn(() => true);
const mount = () => render(<StrictMode><AnalyticsConsentBanner /></StrictMode>);
const visit = (path: string) => act(() => { history.pushState({}, "", path); });
beforeEach(() => {
  vi.stubEnv("VITE_ANALYTICS_ENABLED", "true");
  Object.defineProperty(navigator, "sendBeacon", { value: send, configurable: true });
  history.replaceState({}, "", "/?utm_source=poster&secret=private");
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllEnvs();
  send.mockClear();
});
it("counts acceptance and public navigation once, retaining only safe attribution", async () => {
  mount();
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Accept"));
  expect(send).toHaveBeenCalledTimes(1);
  visit("/pricing");
  visit("/pricing?secret=x");
  visit("/admin");
  visit("/case-workspace/secret");
  visit("/pricing");
  expect(send).toHaveBeenCalledTimes(3);
  const calls = send.mock.calls as unknown as [string, Blob][];
  for (const [i,[url,blob]] of calls.entries()) {
    expect(url).toBe("/api/analytics-event");
    expect(JSON.parse(await blob.text())).toEqual({ event:"page_view", path:i ? "/pricing" : "/", attribution:{utm_source:"poster"} });
  }
});
it("handles returning visitors and withdrawal", () => {
  setAnalyticsConsent(true);
  mount();
  expect(send).toHaveBeenCalledTimes(1);
  setAnalyticsConsent(false);
  visit("/pricing");
  expect(send).toHaveBeenCalledTimes(1);
});
it("respects decline", () => {
  mount();
  fireEvent.click(screen.getByText("Decline"));
  visit("/pricing");
  expect(send).not.toHaveBeenCalled();
});
it("excludes internal browsers", () => {
  setInternalAnalyticsExcluded(true);
  setAnalyticsConsent(true);
  mount();
  expect(send).not.toHaveBeenCalled();
});
