import { describe, expect, it } from "vitest";
import golden from "../../shared/legal-intelligence/fixtures/ingestion.golden.json";
import { ALLOWED_OFFICIAL_DOMAINS, isAuthoritativeUrl } from "../../shared/legal-intelligence/ingestion";

// Golden outputs come from legal-intelligence-engine/scripts/export_golden_ingestion.py.
const fixture = golden as unknown as {
  domains: string[];
  urls: Array<{ url: string; authoritative: boolean }>;
};

describe("legal intelligence ingestion: authoritative source check", () => {
  it("uses the same allow-list as Python", () => {
    expect([...ALLOWED_OFFICIAL_DOMAINS]).toEqual(fixture.domains);
  });

  it("classifies each fixture URL the same way Python does", () => {
    for (const row of fixture.urls) {
      expect(isAuthoritativeUrl(row.url), row.url).toBe(row.authoritative);
    }
  });
});
