// Lineage check: the revised legal baseline may differ from the pre-correction baseline only in the reviewed
// places listed below. Any other intentional legal change must be added here with a reason, so every change is accounted for.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const load = (name: string) =>
  JSON.parse(readFileSync(path.join(__dirname, "fixtures", name), "utf8")) as {
    authorities: Record<string, string>;
    wording: Record<string, string>;
    statutes: Record<string, string>;
    cas: Record<string, { fingerprint: string }>;
    allCasCount: number;
  };

const original = load("legal-reference-baseline.pre-correction.json");
const revised = load("legal-reference-baseline.json");

// Quotations corrected to the bundled consolidation text (engineering review 2026-12-02; counsel review pending).
const APPROVED_QUOTE_CORRECTIONS = ["114", "74(1)", "74(2)", "74(3)", "94(2)", "125(1)", "93(1)", "98(1)", "105(5)", "113(1)", "113(2)", "116(1)", "116(4)"];
// Authority records added by the consolidation (CYFSA ss. 12, 17(1), 25, 95).
const ADDED_CYFSA_SECTIONS = ["12", "17(1)", "25", "95"];
// CAS rule group whose content changed: A6 (SWORN_EVIDENCE rule, Evidence Act section numbers marked NOT VERIFIED).
const CHANGED_CAS_GROUPS = ["A6"];

const sectionOf = (key: string) => key.replace(/^CYFSA:/, "");
// "125" is the bare alias of "125(1)" in the registry (same entry), so it is allowed with the correction.
const allowedSections = new Set([...APPROVED_QUOTE_CORRECTIONS, "125", ...ADDED_CYFSA_SECTIONS]);

function changedKeys(before: Record<string, string>, after: Record<string, string>) {
  return Object.keys(before).filter((k) => after[k] !== before[k]);
}

describe("legal baseline lineage (pre-correction -> revised)", () => {
  it("keeps every original authority, statute and CAS key present in the revised baseline", () => {
    for (const k of Object.keys(original.authorities)) expect(revised.authorities, k).toHaveProperty([k]);
    for (const k of Object.keys(original.wording)) expect(revised.wording, k).toHaveProperty([k]);
    for (const k of Object.keys(original.statutes)) expect(revised.statutes, k).toHaveProperty([k]);
    expect(Object.keys(revised.cas).sort()).toEqual(Object.keys(original.cas).sort());
  });

  it("changes authority fingerprints only for approved corrections and added sections", () => {
    for (const k of changedKeys(original.authorities, revised.authorities)) {
      expect(allowedSections.has(sectionOf(k)), `unexpected authority change: ${k}`).toBe(true);
    }
  });

  it("changes quotation fingerprints only for approved corrections and added sections", () => {
    for (const k of changedKeys(original.wording, revised.wording)) {
      expect(allowedSections.has(sectionOf(k)), `unexpected quotation change: ${k}`).toBe(true);
    }
  });

  it("changes statute entries only by adding the four new sections", () => {
    expect(changedKeys(original.statutes, revised.statutes)).toEqual([]);
    const added = Object.keys(revised.statutes).filter((k) => !(k in original.statutes)).sort();
    expect(added).toEqual([...ADDED_CYFSA_SECTIONS].sort());
  });

  it("changes CAS fingerprints only for the groups listed", () => {
    const changed = Object.keys(original.cas).filter((g) => original.cas[g].fingerprint !== revised.cas[g].fingerprint);
    expect(changed).toEqual(CHANGED_CAS_GROUPS);
  });
});
