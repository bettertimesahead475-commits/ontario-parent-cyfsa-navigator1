import { describe, expect, it } from "vitest";
import { ANALYZER_SYSTEM_PROMPT, FIELD_SCHEMAS } from "./analyzerPrompts";

// Synthetic-fixture guard for the analyzer's report instructions. These assert the instructions the
// model receives; they do not call a provider (no paid testing).
describe("analyzer report instructions (Vercel-style detailed report)", () => {
  it("no longer cap the report at a short Grade 6 to 8 summary", () => {
    expect(ANALYZER_SYSTEM_PROMPT).not.toContain("OUTPUT STYLE AND LENGTH");
    expect(ANALYZER_SYSTEM_PROMPT).not.toContain("about 3 to 5 pages");
    expect(ANALYZER_SYSTEM_PROMPT).not.toContain("Prefer five well-supported points to twenty weak ones");
  });

  it("ask for the full 3-5 sentence explanation of each finding", () => {
    expect(FIELD_SCHEMAS.redFlags).toContain("Write 3-5 clear sentences");
    expect(FIELD_SCHEMAS.redFlags).not.toContain("Write 2-4 short plain sentences");
  });

  it("still forbid presenting a concern as an established violation and showing internal ids", () => {
    expect(ANALYZER_SYSTEM_PROMPT).toContain("Never present a potential concern as an established violation");
    expect(ANALYZER_SYSTEM_PROMPT).toContain('Never refer to internal finding ids such as "rf1"');
  });

  it("keep the statute-verification warning intact", () => {
    expect(ANALYZER_SYSTEM_PROMPT).toContain("⚠️ Statute citation unverified");
  });
});
