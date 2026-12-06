import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Owner decision (2026-12-05): the Lawyer Case Brief is part of the $149 Full Case Access (Pro) package.
describe("Lawyer Case Brief is included in the $149 Full Case Access package", () => {
  it("the server pricing lists it for Pro at 149", () => {
    const src = readFileSync("functions/api/access-pricing.ts", "utf8");
    const pro = src.slice(src.indexOf("case_access: {"), src.indexOf("community: {"));
    expect(pro).toContain("price: 149");
    expect(pro).toContain("Lawyer Case Brief included");
  });
  it("the pricing page shows it on the Pro plan", () => {
    const src = readFileSync("src/components/PricingTab.tsx", "utf8");
    const pro = src.slice(src.indexOf("PLAN 4: Individual Case Access (Pro)"));
    expect(pro.slice(0, 12000)).toContain("Lawyer Case Brief included");
  });
  it("nothing tier-gates the brief or its export (it comes with every analysis Pro runs)", () => {
    const tab = readFileSync("src/components/DocumentAnalyzerTab.tsx", "utf8");
    const line = tab.split("\n").find((l) => l.includes('id: "brief", label: "Lawyer Brief"')) ?? "";
    expect(line).not.toMatch(/tier|Premium|locked/i);
  });
});
