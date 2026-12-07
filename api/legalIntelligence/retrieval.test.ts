import { describe, expect, it } from "vitest";
import golden from "../../shared/legal-intelligence/fixtures/retrieval.golden.json";
import {
  checkCitations,
  getSection,
  searchSections,
  type SectionRow,
} from "../../shared/legal-intelligence/retrieval";

// Golden outputs come from the Python engine (legal-intelligence-engine/scripts/export_golden_retrieval.py),
// which loads the bundled seed corpus into SQLite and records the joined section rows and search results.

type GoldenSearch = {
  query: string;
  as_of_date: string | null;
  top_k: number;
  results: Array<{ section_id: string; retrieval_score: number | null }>;
};
const fixture = golden as unknown as {
  rows: SectionRow[];
  authority_citations: string[];
  search: GoldenSearch[];
  citations: Array<{ text: string; verified: string[]; unverified: string[] }>;
  lookup: Array<{ section_id: string; found: boolean }>;
};

describe("legal intelligence retrieval: searchSections", () => {
  it("returns the same sections, in the same order, with the same scores as Python", () => {
    expect(fixture.search.length).toBeGreaterThan(100);
    for (const c of fixture.search) {
      const hits = searchSections(fixture.rows, c.query, c.as_of_date, c.top_k);
      const label = `${JSON.stringify(c.query)} as_of=${c.as_of_date} top_k=${c.top_k}`;
      expect(
        hits.map((h) => h.section_id),
        label,
      ).toEqual(c.results.map((r) => r.section_id));
      hits.forEach((h, i) => {
        const expected = c.results[i].retrieval_score;
        if (expected === null) {
          expect(h.retrieval_score, label).toBeUndefined();
        } else {
          expect(h.retrieval_score, label).toBeCloseTo(expected, 3);
        }
      });
    }
  });

  it("excludes superseded provisions when no as-of date is given", () => {
    const hits = searchSections(fixture.rows, "CYFSA s. 37(2) historical", null, 20);
    for (const h of hits) expect(h.superseded_date).toBeNull();
  });
});

describe("legal intelligence retrieval: lookup and citations", () => {
  it("looks up sections the same way Python does", () => {
    for (const l of fixture.lookup) {
      expect(getSection(fixture.rows, l.section_id) !== null).toBe(l.found);
    }
  });

  it("agrees with reviewed golden citations while rejecting an invented subsection", () => {
    for (const c of fixture.citations) {
      if (c.text.includes("CYFSA s. 88(1)")) {
        expect(checkCitations(c.text, fixture.rows, fixture.authority_citations)).toEqual({
          verified: [],
          unverified: ["CYFSA s. 88(1) [UNVERIFIED — not in current verified corpus]"],
        });
        continue;
      }
      expect(checkCitations(c.text, fixture.rows, fixture.authority_citations), c.text).toEqual({
        verified: c.verified,
        unverified: c.unverified,
      });
    }
  });
});
