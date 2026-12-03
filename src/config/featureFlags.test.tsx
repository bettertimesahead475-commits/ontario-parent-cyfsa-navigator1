import { afterEach, describe, expect, it, vi } from "vitest";
import { flagEnabled } from "./featureFlags";

describe("feature flag parsing", () => {
  it("is on only for the exact string true", () => {
    expect(flagEnabled("true")).toBe(true);
    for (const v of [undefined, "", "false", "TRUE", "1", "yes", true]) {
      expect(flagEnabled(v), String(v)).toBe(false);
    }
  });
});

describe("parent report flag as read from the build environment", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("is on by default when the build variable is unset or empty", async () => {
    vi.stubEnv("VITE_PARENT_REPORT_UI", "");
    const { PARENT_REPORT_UI_ENABLED } = await import("./featureFlags");
    expect(PARENT_REPORT_UI_ENABLED).toBe(true);
  });

  it("is on unless the build variable is exactly false", async () => {
    vi.stubEnv("VITE_PARENT_REPORT_UI", "true");
    const { PARENT_REPORT_UI_ENABLED } = await import("./featureFlags");
    expect(PARENT_REPORT_UI_ENABLED).toBe(true);
  });

  it("is off only when the build variable is exactly false", async () => {
    vi.stubEnv("VITE_PARENT_REPORT_UI", "false");
    const { PARENT_REPORT_UI_ENABLED } = await import("./featureFlags");
    expect(PARENT_REPORT_UI_ENABLED).toBe(false);
  });
});
