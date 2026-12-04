import { describe, expect, it } from "vitest";
import { DOCX_FIELD_INVENTORIES } from "./docxFieldInventoryData.js";
import { isValidSemanticFieldMapEntry, isValidExactTemplateBinding } from "./semanticFieldMap.js";
import {
  FORM_33B1_SEMANTIC_FIELD_MAP,
  FORM_33B1_SEMANTIC_ENTRIES,
  FORM_33B1_EXACT_TEMPLATE_BINDING,
  form33b1CoverageSummary
} from "./form33b1StructuralFieldMap.js";

describe("Form 33B.1 caption-based semantic field map (unverified, not legally approved)", () => {
  it("binds to the byte-verified DOCX hash from the inventory", () => {
    const inv = DOCX_FIELD_INVENTORIES.find(i => i.formNumber === "33B.1")!;
    expect(FORM_33B1_EXACT_TEMPLATE_BINDING.sourceSha256Hex).toBe(inv.sha256Hex);
    expect(isValidExactTemplateBinding(FORM_33B1_EXACT_TEMPLATE_BINDING)).toBe(true);
    expect(FORM_33B1_SEMANTIC_FIELD_MAP.mapVersionLabel).toContain("unverified-not-legally-approved");
  });

  it("maps every inventoried control exactly once", () => {
    const inv = DOCX_FIELD_INVENTORIES.find(i => i.formNumber === "33B.1")!;
    expect(inv.fields.length).toBe(inv.fieldCount);
    expect(FORM_33B1_SEMANTIC_ENTRIES.length).toBe(inv.fieldCount);
    const ordinals = FORM_33B1_SEMANTIC_ENTRIES.map(e => e.technicalIdentity.ordinal);
    expect(new Set(ordinals).size).toBe(ordinals.length);
  });

  it("only uses the allowed resolution levels and never claims professional review", () => {
    for (const e of FORM_33B1_SEMANTIC_ENTRIES) {
      expect(isValidSemanticFieldMapEntry(e)).toBe(true);
      expect(["STRUCTURALLY_IDENTIFIED", "UNRESOLVED"]).toContain(e.mappingResolution);
      expect(e.permittedProvenance).not.toContain("MACHINE_SUGGESTED");
      expect(e.permittedProvenance).not.toContain("PROFESSIONALLY_REVIEWED");
      expect(e.description).toContain("Unverified, not legally approved");
    }
  });

  it("fails closed: unresolved controls and signatures permit no value source", () => {
    for (const e of FORM_33B1_SEMANTIC_ENTRIES) {
      if (e.mappingResolution === "UNRESOLVED" || e.reviewSensitivity === "SIGNATURE_OR_ATTESTATION") {
        expect(e.permittedProvenance).toHaveLength(0);
      }
    }
    const signature = FORM_33B1_SEMANTIC_ENTRIES.find(e => e.technicalIdentity.ordinal === 168)!;
    expect(signature.reviewSensitivity).toBe("SIGNATURE_OR_ATTESTATION");
    expect(signature.permittedProvenance).toHaveLength(0);
  });

  it("summarises coverage consistently", () => {
    const s = form33b1CoverageSummary();
    expect(s.structurallyIdentified + s.unresolved).toBe(s.totalTechnicalFields);
    expect(s.unresolved).toBeGreaterThan(0);
  });
});
