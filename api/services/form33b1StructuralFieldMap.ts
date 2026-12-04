// Form 33B.1 (Answer and plan of care, parties other than CAS) — fail-closed semantic field map.
//
// SCOPE: one entry per technical control in the byte-verified Form 33B.1 DOCX inventory
// (docxFieldInventoryData.ts, sha256 79d718a2…8a6e, verified 2026-12-04 against the live index).
//
// STATUS: STRUCTURAL ONLY. Every entry is UNRESOLVED: its meaning, applicability, requiredness and
// permitted provenance are NOT established. No entry permits any value source, so nothing can be
// written into this form through this map. This is deliberate: Form 33B.1 is a plan-of-care and
// answer form, and each control must be read against its own caption before it is mapped by a
// human reviewer, the same way the 8B, 14A, 33C and 35.1A maps were built.
//
// Technical constraints come from the real inventory. Semantic fields are placeholders.
import { DOCX_FIELD_INVENTORIES, type DocxInventoryFieldEntry } from "./docxFieldInventoryData.js";
import {
  DEFAULT_LEGAL_REQUIREDNESS_STATE,
  TECHNICAL_INVENTORY_SCHEMA_VERSION,
  buildExpectedBinding,
  type ExactTemplateBinding,
  type SemanticFieldMapEntry
} from "./semanticFieldMap.js";

export const FORM_33B1_SOURCE_SHA256_HEX = "79d718a2de8be55001b47649a34366613b7050a69f98dfb6a4fd394870908a6e";

export const FORM_33B1_EXACT_TEMPLATE_BINDING: ExactTemplateBinding = buildExpectedBinding({
  formId: "official-form-33b-1",
  formNumber: "33B.1",
  formVersionId: "official-form-33b-1-version-dec-2020",
  versionLabel: "Dec. 1, 2020",
  templateId: "official-form-33b-1-template-docx-form-33b-1-en-dec20",
  sourceSha256Hex: FORM_33B1_SOURCE_SHA256_HEX,
  technicalInventorySchemaVersion: TECHNICAL_INVENTORY_SCHEMA_VERSION
});

export const FORM_33B1_MAP_VERSION_LABEL = "form33b1-semantic-map-v0-structural";

const inventory = DOCX_FIELD_INVENTORIES.find(i => i.formNumber === "33B.1");
if (!inventory) throw new Error("Form 33B.1 inventory is missing from docxFieldInventoryData.");
if (inventory.sha256Hex !== FORM_33B1_SOURCE_SHA256_HEX) throw new Error("Form 33B.1 inventory hash does not match the pinned template.");

function placeholderEntry(field: DocxInventoryFieldEntry): SemanticFieldMapEntry {
  const isCheckbox = field.type === "checkbox";
  const isDropdown = field.type === "dropdown";
  const options = field.dropdown?.listEntries ?? null;
  const valueType = isCheckbox ? "BOOLEAN" : isDropdown ? "ENUM" : "TEXT";
  return {
    semanticKey: `unmappedOrdinal${field.order}`,
    label: `Unmapped control ${field.order}`,
    description: "Not yet mapped. Meaning, applicability and permitted sources are not established for this control.",
    technicalIdentity: {
      ordinal: field.order,
      name: field.name ?? "",
      type: field.type,
      tableDepth: field.tableDepth,
      paragraphOrdinal: field.paragraphOrdinal
    },
    formSection: null,
    semanticConstraints: {
      valueType,
      cardinality: "SINGLE",
      allowedValues: isDropdown ? options : null,
      maxLength: null
    },
    technicalConstraints: {
      technicalType: field.type,
      technicalMaxLength: field.maxLength,
      technicalDropdownOptions: options,
      technicallyRequired: false
    },
    legalRequiredness: DEFAULT_LEGAL_REQUIREDNESS_STATE,
    applicability: "UNKNOWN",
    permittedProvenance: [],
    reviewSensitivity: isCheckbox ? "ADMISSION_OR_DENIAL" : "LEGAL_GROUND_OR_POSITION",
    mappingResolution: "UNRESOLVED",
    notes: null,
    warnings: ["UNMAPPED: no semantic meaning established; this control cannot receive values."]
  };
}

export const FORM_33B1_SEMANTIC_ENTRIES: readonly SemanticFieldMapEntry[] = inventory.fields.map(placeholderEntry);

export const FORM_33B1_SEMANTIC_FIELD_MAP = {
  binding: FORM_33B1_EXACT_TEMPLATE_BINDING,
  mapVersionLabel: FORM_33B1_MAP_VERSION_LABEL,
  entries: FORM_33B1_SEMANTIC_ENTRIES
};

export function form33b1CoverageSummary(): { totalTechnicalFields: number; mapped: number; unresolved: number } {
  const unresolved = FORM_33B1_SEMANTIC_ENTRIES.filter(e => e.mappingResolution === "UNRESOLVED").length;
  return {
    totalTechnicalFields: inventory!.fieldCount,
    mapped: FORM_33B1_SEMANTIC_ENTRIES.length - unresolved,
    unresolved
  };
}
