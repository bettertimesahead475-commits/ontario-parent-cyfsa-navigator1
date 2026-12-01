// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { keepEndMatterWithLastContent, printBrandedDocument } from "./printExport";

const page = (body: string) => new DOMParser().parseFromString(
  `<html><body><div class="header-container">T</div>${body}<div class="legal-disclaimer">Disclaimer text.</div></body></html>`, "text/html");

describe("branded PDF end matter", () => {
  it("keeps a print copy of the disclaimer with the last list item, leaving every item in place", () => {
    const doc = page(`<div class="section-card"><div class="section-title">A</div><ul class="body-text"><li>one</li><li>two</li><li>three</li></ul></div>`);
    keepEndMatterWithLastContent(doc);
    const wrapper = doc.querySelector(".section-card .keep-with-end")!;
    expect(wrapper.querySelector("li")!.textContent).toBe("three");
    expect(wrapper.querySelector(".print-end-disclaimer")!.textContent).toBe("Disclaimer text.");
    expect([...doc.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["one", "two", "three"]);
    expect(doc.querySelector("body > .legal-disclaimer")!.classList.contains("screen-end")).toBe(true);
  });

  it("continues ordered-list numbering and handles a paragraph or checklist item last", () => {
    const ol = page(`<div class="section-card"><ol class="body-text"><li>a</li><li>b</li></ol></div>`);
    keepEndMatterWithLastContent(ol);
    expect((ol.querySelector(".keep-with-end ol") as HTMLOListElement).start).toBe(2);
    const watch = page(`<div class="section-card"><p class="body-text">x</p><div class="watch-item"><span>w</span></div></div>`);
    keepEndMatterWithLastContent(watch);
    expect(watch.querySelector(".keep-with-end > .watch-item")).not.toBeNull();
    const para = page(`<div class="section-card"><div class="section-title">A</div><p class="body-text">last</p></div>`);
    keepEndMatterWithLastContent(para);
    expect(para.querySelector(".keep-with-end > p")!.textContent).toBe("last");
  });

  it("does nothing when there is no content before the disclaimer", () => {
    const doc = page("");
    keepEndMatterWithLastContent(doc);
    expect(doc.querySelector(".keep-with-end")).toBeNull();
  });

  it("writes the print copy into the exported window and shows it only in print", () => {
    const frame = document.createElement("iframe");
    document.body.appendChild(frame);
    const win = frame.contentWindow!;
    const open = vi.spyOn(window, "open").mockReturnValue(win);
    printBrandedDocument("T", `<div class="section-card"><div class="section-title">A</div><p class="body-text">last</p></div>`);
    open.mockRestore();
    const doc = win.document;
    expect(doc.querySelector(".keep-with-end .print-end-disclaimer")).not.toBeNull();
    const css = doc.querySelector("style")!.textContent!;
    const hidden = css.indexOf(".print-end-disclaimer { display: none; }");
    const shown = css.indexOf(".print-end-disclaimer { display: block;");
    expect(hidden).toBeGreaterThan(-1);
    expect(shown).toBeGreaterThan(hidden);
    expect(css.lastIndexOf("@media print", shown)).toBeGreaterThan(hidden);
  });
});
