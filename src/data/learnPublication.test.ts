import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LEARN_ARTICLES, LEARN_ARTICLES_PUBLISHED, PUBLISHED_LEARN_ARTICLES } from "./learnArticles";

/**
 * Owner decision: legal articles stay unpublished until every legal point is checked against the official
 * text. These tests fail if an article is published by accident, or if a link to one reappears.
 */
describe("learn article publication", () => {
  it("publishes no article while the official text is unverified", () => {
    expect(LEARN_ARTICLES_PUBLISHED).toBe(false);
    expect(PUBLISHED_LEARN_ARTICLES).toEqual([]);
  });

  it("keeps the withheld text in the repository, so it can be verified and then published", () => {
    expect(LEARN_ARTICLES.length).toBeGreaterThan(0);
  });

  it("has no navigation link, sitemap entry or prerender entry for a learn article", () => {
    const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    const sitemap = readFileSync(new URL("../../public/sitemap.xml", import.meta.url), "utf8");
    const prerender = readFileSync(new URL("../../scripts/prerender.mjs", import.meta.url), "utf8");
    expect(app).not.toContain("Plain-Language Articles");
    expect(sitemap).not.toContain("/learn");
    expect(prerender).not.toContain('"/learn');
  });
});
