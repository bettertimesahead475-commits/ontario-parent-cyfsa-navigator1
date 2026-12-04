import { describe, expect, it } from "vitest";
import { DOCX_FIELD_INVENTORIES } from "./docxFieldInventoryData.js";
import { isValidSemanticFieldMapEntry, isValidExactTemplateBinding } from "./semanticFieldMap.js";
import {
  FORM_33B1_SEMANTIC_FIELD_MAP,
  FORM_33B1_SEMANTIC_ENTRIES,
  FORM_33B1_EXACT_TEMPLATE_BINDING,
  form33b1CoverageSummary
} from "./form33b1StructuralFieldMap.js";

describe("Form 33B.1 fail-closed semantic field map", () => {
  it("binds to the byte-verified DOCX hash from the inventory", () => {
    const inv = DOCX_FIELD_INVENTORIES.find(i => i.formNumber === "33B.1")!;
    expect(FORM_33B1_EXACT_TEMPLATE_BINDING.sourceSha256Hex).toBe(inv.sha256Hex);
    expect(isValidExactTemplateBinding(FORM_33B1_EXACT_TEMPLATE_BINDING)).toBe(true);
  });

  it("maps every inventoried control exactly once", () => {
    const inv = DOCX_FIELD_INVENTORIES.find(i => i.formNumber === "33B.1")!;
    expect(inv.fields.length).toBe(inv.fieldCount);
    expect(FORM_33B1_SEMANTIC_ENTRIES.length).toBe(inv.fieldCount);
    const ordinals = FORM_33B1_SEMANTIC_ENTRIES.map(e => e.technicalIdentity.ordinal);
    expect(new Set(ordinals).size).toBe(ordinals.length);
  });

  it("is fail-closed: no entry is resolved and none permits a value source", () => {
    for (const e of FORM_33B1_SEMANTIC_ENTRIES) {
      expect(isValidSemanticFieldMapEntry(e)).toBe(true);
      expect(e.mappingResolution).toBe("UNRESOLVED");
      expect(e.permittedProvenance).toHaveLength(0);
      expect(e.applicability).toBe("UNKNOWN");
    }
    expect(form33b1CoverageSummary().mapped).toBe(0);
    expect(FORM_33B1_SEMANTIC_FIELD_MAP.entries).toBe(FORM_33B1_SEMANTIC_ENTRIES);
  });
});
