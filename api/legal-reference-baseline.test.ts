// Baseline regression for the legal reference data. It fingerprints every verified authority, bundled statute
// entry and accountability rule, so any consolidation that drops, renames or alters one fails here.
// Regenerate the snapshot only for a deliberate legal-content change, reviewed by an engineer:
//   LEGAL_BASELINE_WRITE=1 npx vitest run api/legal-reference-baseline.test.ts
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { VERIFIED_AUTHORITIES_REGISTRY } from "../shared/legalVerificationPipeline";
import { BUNDLED_STATUTE_ENTRIES } from "../src/utils/statuteReference";
import {
  A1_STATUTORY_CAS_DUTIES,
  A2_OCPS_2016_STANDARDS,
  A3_SUPERVISORY_ACCOUNTABILITY_RULES,
  A4_CASE_NOTES_AND_RECORDKEEPING_RULES,
  A5_PROFESSIONAL_ETHICS_AND_REGISTRATION_RULES,
  A6_OATHS_AND_SWORN_EVIDENCE_RULES,
  A7_ACCOUNTABILITY_AND_COMPLAINT_PATHWAYS,
  ALL_CAS_ACCOUNTABILITY_RULES,
} from "../shared/casAccountabilityLibrary";

const SNAPSHOT = path.join(__dirname, "fixtures", "legal-reference-baseline.json");

const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
// Quotation comparison ignores whitespace layout only; any change to a word or punctuation mark changes the fingerprint.
const wordingFingerprint = (text: string) => createHash("sha256").update(text.replace(/\s+/g, " ").trim()).digest("hex");

// Quotations that did not match the bundled consolidation text (legal-reference/CYFSA_full_text_2026-06-24_consolidation.txt)
// and were corrected to it on 2026-12-02. Engineering reviewed each against the bundled text; counsel has not reviewed them.
const APPROVED_QUOTE_CORRECTIONS = ["114", "74(1)", "74(2)", "74(3)", "94(2)", "125(1)", "93(1)", "98(1)", "105(5)", "113(1)", "113(2)", "116(1)", "116(4)"];
// Bundled text has ** markers, line breaks and double spaces; compare on words only.
const normalizeLayout = (text: string) => text.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();

function current() {
  const authorities: Record<string, string> = {};
  for (const [key, entry] of Object.entries(VERIFIED_AUTHORITIES_REGISTRY)) {
    // Metadata fingerprint: everything except the quotation, which is compared separately below.
    const { exactWording: _quote, ...metadata } = entry;
    authorities[key] = fingerprint(metadata);
  }
  const wording: Record<string, string> = {};
  for (const [key, entry] of Object.entries(VERIFIED_AUTHORITIES_REGISTRY)) {
    wording[key] = wordingFingerprint(entry.exactWording);
  }
  const statutes: Record<string, string> = {};
  for (const [key, entry] of Object.entries(BUNDLED_STATUTE_ENTRIES)) {
    statutes[key] = fingerprint(entry);
  }
  const casGroups = {
    A1: A1_STATUTORY_CAS_DUTIES,
    A2: A2_OCPS_2016_STANDARDS,
    A3: A3_SUPERVISORY_ACCOUNTABILITY_RULES,
    A4: A4_CASE_NOTES_AND_RECORDKEEPING_RULES,
    A5: A5_PROFESSIONAL_ETHICS_AND_REGISTRATION_RULES,
    A6: A6_OATHS_AND_SWORN_EVIDENCE_RULES,
    A7: A7_ACCOUNTABILITY_AND_COMPLAINT_PATHWAYS,
  };
  const cas: Record<string, { count: number; ids: string[]; fingerprint: string }> = {};
  for (const [group, rules] of Object.entries(casGroups)) {
    cas[group] = {
      count: rules.length,
      ids: rules.map((r) => ("ruleId" in r ? r.ruleId : r.pathwayId)),
      fingerprint: fingerprint(rules),
    };
  }
  return { authorities, wording, statutes, cas, allCasCount: ALL_CAS_ACCOUNTABILITY_RULES.length };
}

describe("legal reference baseline", () => {
  const now = current();

  it("writes the snapshot only when explicitly requested", () => {
    if (process.env.LEGAL_BASELINE_WRITE === "1") {
      writeFileSync(SNAPSHOT, JSON.stringify(now, null, 2) + "\n");
    }
    expect(true).toBe(true);
  });

  it("matches the committed baseline for every authority, statute entry and CAS rule", () => {
    expect(existsSync(SNAPSHOT)).toBe(true);
    const saved = JSON.parse(readFileSync(SNAPSHOT, "utf8"));
    expect(Object.keys(now.authorities).sort()).toEqual(Object.keys(saved.authorities).sort());
    for (const key of Object.keys(saved.authorities)) {
      expect(now.authorities[key], `authority ${key} changed`).toBe(saved.authorities[key]);
    }
    // Quotations: a change is allowed only for a reviewed correction, and the corrected text must equal the bundled text.
    for (const key of Object.keys(saved.wording)) {
      if (now.wording[key] === saved.wording[key]) continue;
      const section = VERIFIED_AUTHORITIES_REGISTRY[key].sectionKey;
      expect(APPROVED_QUOTE_CORRECTIONS, `quotation for ${key} changed without review`).toContain(section);
      const bundled = BUNDLED_STATUTE_ENTRIES[section];
      expect(bundled, `no bundled text for corrected quotation ${key}`).toBeTruthy();
      expect(wordingFingerprint(bundled.text)).toBe(now.wording[key]);
    }
    // Each approved correction must now be the bundled consolidation text (the snapshot is refreshed after review,
    // so the check is against the bundled text itself rather than against the previous snapshot value).
    for (const section of APPROVED_QUOTE_CORRECTIONS) {
      const bundled = BUNDLED_STATUTE_ENTRIES[section];
      expect(bundled, `no bundled text for approved correction ${section}`).toBeTruthy();
      expect(now.wording[`CYFSA:${section}`], `approved correction ${section} not applied`).toBe(
        wordingFingerprint(bundled.text),
      );
    }
    // Every CYFSA quotation in the pipeline must be verbatim text from the bundled consolidation file.
    const bundledFile = normalizeLayout(readFileSync(path.join(__dirname, "..", "legal-reference", "CYFSA_full_text_2026-06-24_consolidation.txt"), "utf8"));
    // Elided quotations ("...") are checked fragment by fragment, with any leading section label removed.
    for (const [key, entry] of Object.entries(VERIFIED_AUTHORITIES_REGISTRY)) {
      if (entry.instrument !== "CYFSA") continue;
      const fragments = entry.exactWording
        .split(/\.\.\.|…/)
        .map((f) => normalizeLayout(f).replace(/^\d+(\.\d+)?\s*(?=\()/, "").replace(/^\d+(\.\d+)?\s+(?=[A-Z])/, "").trim())
        .filter((f) => f.length > 0);
      for (const fragment of fragments) {
        expect(bundledFile.includes(fragment), `quotation fragment for ${key} is not in the bundled text: ${fragment.slice(0, 80)}`).toBe(true);
      }
    }
    expect(Object.keys(now.statutes).sort()).toEqual(Object.keys(saved.statutes).sort());
    for (const key of Object.keys(saved.statutes)) {
      expect(now.statutes[key], `statute entry ${key} changed`).toBe(saved.statutes[key]);
    }
    for (const group of Object.keys(saved.cas)) {
      expect(now.cas[group].ids, `CAS group ${group} rule ids changed`).toEqual(saved.cas[group].ids);
      expect(now.cas[group].fingerprint, `CAS group ${group} content changed`).toBe(saved.cas[group].fingerprint);
    }
    expect(now.allCasCount).toBe(saved.allCasCount);
  });
});
