import { describe, expect, it } from "vitest";
import { pageOfQuote, splitPageText } from "./pageText";

const EXTRACTED = "[Page 1]\nThe affidavit is dated March 5.\n\n[Page 2]\nThe worker visited the home.\nNo concerns were noted.\n\n[Page 3]\nChild A was taken to a place of safety.\n";

describe("splitPageText", () => {
  it("splits extracted text into pages with their own text and numbers", () => {
    const pages = splitPageText(EXTRACTED);
    expect(pages.map(p => p.page)).toEqual([1, 2, 3]);
    expect(pages[1].text).toBe("The worker visited the home.\nNo concerns were noted.");
    expect(pages[2].text).toBe("Child A was taken to a place of safety.");
  });

  it("returns no pages when the text has no page markers, so the page is unknown rather than guessed", () => {
    expect(splitPageText("Plain text with no markers.")).toEqual([]);
    expect(splitPageText("")).toEqual([]);
  });
});

describe("pageOfQuote", () => {
  it("returns the page a quotation sits on", () => {
    expect(pageOfQuote(splitPageText(EXTRACTED), "taken to a place of safety")).toBe(3);
  });

  it("returns null when the quotation is not found or appears on more than one page", () => {
    const pages = splitPageText(EXTRACTED);
    expect(pageOfQuote(pages, "never said")).toBeNull();
    expect(pageOfQuote(splitPageText("[Page 1]\nSame words.\n\n[Page 2]\nSame words.\n"), "same words")).toBeNull();
  });
});
