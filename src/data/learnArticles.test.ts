import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CYFSA_URL, LEARN_ARTICLES, sectionUrl, type Block } from "./learnArticles";

const file = readdirSync("legal-reference").find((f) => /^CYFSA_full_text_.*\.txt$/.test(f))!;
const norm = (s: string) => s.replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim();
const statute = norm(readFileSync(`legal-reference/${file}`, "utf8"));
const texts = (b: Block): string[] =>
  "items" in b ? b.items : "rows" in b ? b.rows.flat() : [b.text];
// Headings are labels for the linked text below them, not claims.
const claims = (b: Block): string[] => (b.type === "h2" ? [] : texts(b));

describe.each(LEARN_ARTICLES.map((a) => [a.slug, a] as const))("article %s", (_slug, article) => {
  const all = article.blocks.flatMap(claims);

  it("links every section reference to the official statute page, with its section number shown", () => {
    for (const t of all) {
      for (const m of t.matchAll(/\{\{([^|}]+)\|([^}]+)\}\}/g)) {
        expect(m[2], `${m[0]} in ${t}`).toMatch(/^\d+(\.\d+)?$/);
        expect(sectionUrl(m[2]), `${m[0]} in ${t}`).toBe(CYFSA_URL);
      }
      const outside = t.replace(/\{\{[^}]+\}\}/g, "").replace(/\([^)]*\)/g, (p) => (/\{\{/.test(p) ? "" : p));
      expect(outside, t).not.toMatch(/\bss?\. \d|\bSection \d|\bsection \d+\(/);
    }
    for (const s of article.sections) {
      expect(s, s).toMatch(/^\d+(\.\d+)?$/);
      expect(sectionUrl(s)).toBe(CYFSA_URL);
    }
  });

  it("quotes the statute word for word", () => {
    for (const t of all) {
      for (const m of norm(t.replace(/\{\{([^|}]+)\|[^}]+\}\}/g, "$1")).matchAll(/"([^"]{12,})"/g)) {
        const quote = m[1].replace(/[,.;:]$/, "");
        expect(statute.includes(quote), quote).toBe(true);
      }
    }
  });

  it("states its limits and avoids outcome claims", () => {
    expect(article.limits.length).toBeGreaterThan(0);
    expect(all.join(" ")).not.toMatch(/guarantee|you will win|chance of winning|\d+ ?%/i);
  });
});
