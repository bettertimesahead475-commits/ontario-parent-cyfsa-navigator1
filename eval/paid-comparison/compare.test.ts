import { describe, expect, it } from "vitest";
import { summarize } from "./compare";
import { parseArgs } from "./run";

const f = (quote: string, severity = "Worth Raising With Counsel", verdict: string | null = "SUPPORTED") =>
  ({ category: "Hearsay", severity, classification: "HEARSAY", quote, legalReference: "CYFSA s. 101", verdict, removed: false });
const arm = (name: string, repetition: number, findings: any[], ms = 1000) =>
  ({ arm: name, repetition, kind: "REAL", status: "completed", wallClockMs: ms, calls: 7, findings }) as any;

describe("Stage 2 offline comparison", () => {
  it("pairs each candidate with the baseline of the same repetition, and the baseline with itself (noise floor)", () => {
    const result: any = { kind: "REAL", spentUsd: 1, arms: [
      arm("sectioned-standard", 1, [f("a"), f("b")], 120000),
      arm("sectioned-compact-split-light", 1, [f("a")], 30000),
      arm("sectioned-standard", 2, [f("a"), f("b", "CRITICAL")], 125000),
      arm("sectioned-compact-split-light", 2, [f("a"), f("b")], 31000),
    ] };
    const pairs = summarize(result);
    expect(pairs.map((p) => `${p.baseline}>${p.candidate}`)).toEqual([
      "sectioned-standard#1>sectioned-compact-split-light#1",
      "sectioned-standard#2>sectioned-compact-split-light#2",
      "sectioned-standard#1>sectioned-standard#2",
    ]);
    expect(pairs[0].materialOmissions.map((o) => o.quote)).toEqual(["b"]); // a real omission is reported
    expect(pairs[0].wallClockMs).toEqual({ baseline: 120000, candidate: 30000 });
    expect(pairs[2].severityChanges).toBe(1); // re-running the same configuration also changes things
  });

  it("--repeat interleaves repetitions and caps them at 3", () => {
    expect(parseArgs(["--arms", "sectioned-standard,sectioned-compact", "--repeat", "2"]).arms)
      .toEqual(["sectioned-standard", "sectioned-compact", "sectioned-standard", "sectioned-compact"]);
    expect(parseArgs(["--arms", "sectioned-compact", "--repeat", "9"]).arms).toHaveLength(3);
  });
});

describe("compare CLI input path (SonarCloud S8707)", () => {
  it("accepts only a .json file name in the repository's parent folder; traversal and other files are refused", async () => {
    const { resolveResultsPath } = await import("./compare");
    const path = await import("node:path");
    const repo = path.resolve("/work/repo");
    expect(resolveResultsPath("results.json", repo)).toBe(path.resolve("/work/results.json"));
    expect(resolveResultsPath("../../etc/results.json", repo)).toBe(path.resolve("/work/results.json")); // directories stripped
    expect(() => resolveResultsPath("secrets.txt", repo)).toThrow(/Refused/);
    expect(() => resolveResultsPath("", repo)).toThrow(/Refused/);
  });
});
