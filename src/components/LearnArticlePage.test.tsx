// @vitest-environment jsdom
import React from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Router } from "wouter";
import { LEARN_ARTICLES } from "../data/learnArticles";
import { LearnArticleView } from "./LearnArticlePage";

afterEach(cleanup);

describe.each(LEARN_ARTICLES.map((a) => [a.slug, a] as const))("rendered article %s", (_slug, article) => {
  it("renders every inline citation as an e-Laws link and leaves no markup behind", () => {
    const { container } = render(<Router><LearnArticleView article={article} /></Router>);
    const text = container.textContent ?? "";
    expect(text).not.toMatch(/\{\{|\}\}|\*\*/);
    const raw = JSON.stringify(article.blocks);
    const inline = (raw.match(/\{\{/g) ?? []).length;
    const links = [...container.querySelectorAll<HTMLAnchorElement>('a[href="https://www.ontario.ca/laws/statute/17c14"]')];
    expect(links.length).toBe(inline + 1 + article.sections.length);
    for (const a of links) expect(a.rel).toContain("noopener");
    expect(text).toContain("Legal information, not legal advice");
    expect(text).toMatch(/Quotations were compared with the copy of the Act/);
    expect(text).toMatch(/Official-source check: Not verified online/);
  });
});
