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

  it("rejects look-alike domains that a substring check would accept", () => {
    // Regression tests for the substring bypass. Both URLs contain an allow-listed name but are not on it.
    expect(isAuthoritativeUrl("https://example.com/ontario.ca")).toBe(false);
    expect(isAuthoritativeUrl("https://lso.ca.phish.net/")).toBe(false);
    expect(isAuthoritativeUrl("https://ontario.ca.evil.example/")).toBe(false);
    expect(isAuthoritativeUrl("https://notontario.ca/")).toBe(false);
    expect(isAuthoritativeUrl("https://user@ontario.ca.attacker.net/x")).toBe(false);
  });

  it("accepts exact domains and their subdomains, and rejects other schemes", () => {
    expect(isAuthoritativeUrl("https://www.ontario.ca/laws/statute/17c14")).toBe(true);
    expect(isAuthoritativeUrl("https://ontario.ca/")).toBe(true);
    expect(isAuthoritativeUrl("https://WWW.OntarioCourts.ca/")).toBe(true);
    expect(isAuthoritativeUrl("ftp://www.ontario.ca/file")).toBe(false);
    expect(isAuthoritativeUrl("not a url")).toBe(false);
    expect(isAuthoritativeUrl("")).toBe(false);
  });
});
