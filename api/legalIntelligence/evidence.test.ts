import { describe, expect, it } from "vitest";
import golden from "../../shared/legal-intelligence/fixtures/evidence_security.golden.json";
import {
  classifyDocumentStatements,
  redactPiiForAuditLog,
  sanitizeUntrustedText,
  validateCaseAccess,
} from "../../shared/legal-intelligence/evidence";

// Golden outputs come from the Python engine (legal-intelligence-engine/scripts/export_golden_evidence_security.py).

type GoldenEvidence = { document: string; source: string; facts: unknown[] };
const fixture = golden as unknown as {
  evidence: GoldenEvidence[];
  sanitize: Array<{ input: string; cleaned: string; detected: boolean }>;
  pii: Array<{ input: string; output: string }>;
  guard: Array<{ args: [string | null, string | null, string | null]; allowed: boolean }>;
};

describe("legal intelligence evidence: 10-tier classifier", () => {
  it("matches the Python classification for every fixture document", () => {
    expect(fixture.evidence.length).toBeGreaterThan(20);
    for (const row of fixture.evidence) {
      expect(classifyDocumentStatements(row.document, row.source), row.document.slice(0, 40)).toEqual(row.facts);
    }
  });

  it("returns nothing for blank input", () => {
    expect(classifyDocumentStatements("   ")).toEqual([]);
  });
});

describe("legal intelligence security: prompt-injection sanitizer", () => {
  it("matches Python for each fixture input", () => {
    for (const row of fixture.sanitize) {
      expect(sanitizeUntrustedText(row.input)).toEqual({ cleaned: row.cleaned, detected: row.detected });
    }
  });
});

describe("legal intelligence security: audit-log PII redaction", () => {
  it("matches Python for each fixture input", () => {
    for (const row of fixture.pii) {
      expect(redactPiiForAuditLog(row.input)).toBe(row.output);
    }
  });

  it("caps the audit string at 200 characters", () => {
    expect(redactPiiForAuditLog("x".repeat(250))).toHaveLength(200);
  });
});

describe("legal intelligence security: case isolation guard", () => {
  it("matches Python for each fixture argument set", () => {
    for (const row of fixture.guard) {
      const [a, b, c] = row.args;
      expect(validateCaseAccess(a, b, c)).toBe(row.allowed);
    }
  });
});
