import { afterEach, describe, expect, it, vi } from "vitest";
import { isLegalAssistantEnabled, legalAssistantNavGroup, LEGAL_ASSISTANT_PATH } from "./legalAssistantAvailability";

afterEach(() => vi.unstubAllEnvs());

describe("Legal Assistant availability gate (synthetic)", () => {
  it("is enabled only for the exact string \"true\"", () => {
    expect(isLegalAssistantEnabled("true")).toBe(true);
    for (const value of [undefined, "", "false", "TRUE", "1", "yes", " true"]) {
      expect(isLegalAssistantEnabled(value), String(value)).toBe(false);
    }
  });

  it("reads the build flag at call time, so the gate follows the environment", () => {
    vi.stubEnv("VITE_LEGAL_CHAT_ENABLED", "true");
    expect(isLegalAssistantEnabled()).toBe(true);
    vi.stubEnv("VITE_LEGAL_CHAT_ENABLED", "false");
    expect(isLegalAssistantEnabled()).toBe(false);
  });

  it("adds no navigation entry while disabled, so no link leads to a dead page", () => {
    expect(legalAssistantNavGroup(false)).toEqual([]);
  });

  it("adds one top-level entry to the same route when enabled", () => {
    const groups = legalAssistantNavGroup(true);
    expect(groups).toHaveLength(1);
    expect(groups[0].path).toBe(LEGAL_ASSISTANT_PATH);
    expect(groups[0].children.map(c => c.path)).toEqual([LEGAL_ASSISTANT_PATH]);
  });
});
