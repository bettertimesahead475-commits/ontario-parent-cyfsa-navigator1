import { describe, expect, it } from "vitest";
import { ANALYZER_SYSTEM_PROMPT } from "./analyzerPrompts";

// Synthetic-fixture guard for the parent-facing analytical rules. These assert the instructions the
// model receives; they do not call a provider (no paid testing).
describe("parent-facing analytical instructions", () => {
  it("require plain Grade 6 to 8 Canadian English and a short report", () => {
    expect(ANALYZER_SYSTEM_PROMPT).toContain("Grade 6 to 8 reading level");
    expect(ANALYZER_SYSTEM_PROMPT).toContain("about 3 to 5 pages");
  });

  it("put rights violations first and forbid repeating a finding", () => {
    expect(ANALYZER_SYSTEM_PROMPT).toContain("Lead with potential rights violations");
    expect(ANALYZER_SYSTEM_PROMPT).toContain("Report each point once");
  });

  it("forbid arbitrary scores and presenting a concern as an established violation", () => {
    expect(ANALYZER_SYSTEM_PROMPT).toContain("Do not use arbitrary numerical scores");
    expect(ANALYZER_SYSTEM_PROMPT).toContain("Never present a potential concern as an established violation");
  });

  it("keep the statute-verification warning intact", () => {
    expect(ANALYZER_SYSTEM_PROMPT).toContain("⚠️ Statute citation unverified");
  });
});
