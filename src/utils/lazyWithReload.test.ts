import { describe, expect, it, vi } from "vitest";
import { CHUNK_RELOAD_KEY, isChunkLoadError, reloadOnceForNewBuild } from "./lazyWithReload";

const store = (initial: Record<string, string> = {}) => {
  const data = { ...initial };
  return { data, getItem: (k: string) => data[k] ?? null, setItem: (k: string, v: string) => { data[k] = v; } };
};

describe("stale page files after a deployment", () => {
  it("recognises the browsers' missing-module errors and nothing else", () => {
    expect(isChunkLoadError(new TypeError("Failed to fetch dynamically imported module: https://cyfsanavigator.com/assets/LegalAssistantPage-CKFDXBYx.js"))).toBe(true);
    expect(isChunkLoadError(new TypeError("Importing a module script failed."))).toBe(true);
    expect(isChunkLoadError(new Error("error loading dynamically imported module"))).toBe(true);
    expect(isChunkLoadError(new Error("Cannot read properties of undefined (reading 'map')"))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
  });

  it("reloads once, then lets the error show if the page still cannot load within a minute", () => {
    const s = store();
    const reload = vi.fn();
    expect(reloadOnceForNewBuild(1_000_000, s, reload)).toBe(true);
    expect(s.data[CHUNK_RELOAD_KEY]).toBe("1000000");
    expect(reloadOnceForNewBuild(1_030_000, s, reload)).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reloadOnceForNewBuild(1_070_000, s, reload)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("does not reload when session storage is unavailable, so it can never loop", () => {
    const reload = vi.fn();
    const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
    expect(reloadOnceForNewBuild(1, broken, reload)).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});
