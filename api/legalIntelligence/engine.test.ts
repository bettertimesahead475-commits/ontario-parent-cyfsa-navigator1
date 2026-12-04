import { describe, expect, it } from "vitest";
import golden from "../../shared/legal-intelligence/fixtures/reasoning.golden.json";
import { analyze, type ChatRequest } from "../../shared/legal-intelligence/engine";
import type { SectionRow } from "../../shared/legal-intelligence/retrieval";

// Golden outputs come from legal-intelligence-engine/scripts/export_golden_reasoning.py, with the
// date pinned to 2026-12-03. The cases cover all 7 modes and all 9 procedural stages, plus
// historical dates, missing dates, missing documents and a prompt-injection input.

type GoldenCase = { label: string; request: ChatRequest; response: unknown };
const fixture = golden as unknown as {
  today: string;
  rows: SectionRow[];
  authority_citations: string[];
  cases: GoldenCase[];
};

describe("legal intelligence reasoning engine: analyze()", () => {
  it("covers all 7 modes and all 9 stages in the golden set", () => {
    const modes = new Set(fixture.cases.map((c) => c.request.mode));
    const stages = new Set(fixture.cases.filter((c) => c.label.startsWith("grid:")).map((c) => c.request.procedural_stage));
    expect(modes.size).toBe(7);
    expect(stages.size).toBe(9);
    expect(fixture.cases.length).toBe(84);
  });

  it.each(fixture.cases.map((c) => [c.label, c] as const))("%s matches the Python response", (_label, c) => {
    const actual = analyze(c.request, {
      rows: fixture.rows,
      authorityCitations: fixture.authority_citations,
      today: fixture.today,
    });
    expect(actual).toEqual(c.response);
  });
});
