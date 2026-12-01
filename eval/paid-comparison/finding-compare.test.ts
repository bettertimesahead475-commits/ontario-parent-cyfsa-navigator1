import { describe, expect, it } from "vitest";
import type { FindingIdentity } from "./harness";
import { compareFindings, materialOmissions, quoteKey } from "./finding-compare";

const f = (over: Partial<FindingIdentity>): FindingIdentity => ({
  category: "hearsay", severity: "Affects Evidentiary Weight", classification: "Worker statement",
  quote: "The worker stated the child was left alone.", legalReference: "CYFSA s. 74", verdict: "SUPPORTED", removed: false, ...over,
});

describe("quote matching", () => {
  it("ignores case, whitespace and punctuation", () => {
    expect(quoteKey("  The worker,  STATED!  ")).toBe(quoteKey("the worker stated"));
  });
});

describe("finding-level comparison", () => {
  it("identical runs produce no differences", () => {
    const run = [f({}), f({ category: "timeline", quote: "On March 3, 2026." })];
    const d = compareFindings(run, run);
    expect(d.matched).toBe(2);
    expect(d.omissions).toEqual([]);
    expect(d.additions).toEqual([]);
    expect(d.verdictChanges).toEqual([]);
    expect(materialOmissions(d)).toEqual([]);
  });

  it("reports a finding present only in the baseline as a material omission", () => {
    const base = [f({}), f({ quote: "Second statement about supervision." })];
    const cand = [f({})];
    const d = compareFindings(base, cand);
    expect(d.omissions.map((o) => o.quote)).toEqual(["Second statement about supervision."]);
    expect(materialOmissions(d)).toHaveLength(1);
  });

  it("counts a candidate-only finding as an addition, not an omission", () => {
    const d = compareFindings([f({})], [f({}), f({ quote: "New item." })]);
    expect(d.additions.map((a) => a.quote)).toEqual(["New item."]);
    expect(d.omissions).toEqual([]);
  });

  it("detects a SUPPORTED to OVERSTATED move and the overstated delta", () => {
    const d = compareFindings([f({ verdict: "SUPPORTED" })], [f({ verdict: "OVERSTATED" })]);
    expect(d.supportedToOverstated).toBe(1);
    expect(d.overstatedDelta).toBe(1);
    expect(d.verdictChanges[0]).toMatchObject({ from: "SUPPORTED", to: "OVERSTATED" });
  });

  it("detects a severity change and treats the downgraded item as material", () => {
    const d = compareFindings([f({ severity: "Worth Raising With Lawyer" })], [f({ severity: "Affects Evidentiary Weight" })]);
    expect(d.severityChanges).toHaveLength(1);
    expect(materialOmissions(d)).toHaveLength(1);
  });

  it("detects a legal citation change (citation integrity)", () => {
    const d = compareFindings([f({ legalReference: "CYFSA s. 74" })], [f({ legalReference: "CYFSA s. 47" })]);
    expect(d.legalReferenceChanges).toEqual([{ category: "hearsay", quote: f({}).quote, from: "CYFSA s. 74", to: "CYFSA s. 47" }]);
  });

  it("does not match a finding with the same quote in a different category", () => {
    const d = compareFindings([f({ category: "hearsay" })], [f({ category: "timeline" })]);
    expect(d.matched).toBe(0);
    expect(d.omissions).toHaveLength(1);
    expect(d.additions).toHaveLength(1);
  });

  it("counts removed (unsupported) findings separately on each side", () => {
    const d = compareFindings([f({ removed: true, verdict: "UNSUPPORTED" })], []);
    expect(d.removedBaseline).toBe(1);
    expect(d.removedCandidate).toBe(0);
    expect(d.omissions).toHaveLength(1);
  });
});
