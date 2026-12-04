// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { FoldableSection } from "./FoldableSection";

const BODY = "Red flag: the affidavit date conflicts with the service record.";

describe("FoldableSection", () => {
  it("keeps collapsed findings in the page so they are not lost from export or print", () => {
    const { container, getByText } = render(
      <FoldableSection title="Evidence Objections" count={1} isOpen={false} onToggle={() => {}}>
        <p>{BODY}</p>
      </FoldableSection>
    );
    const text = getByText(BODY);
    expect(text).toBeTruthy();
    const body = container.querySelector(".foldable-body") as HTMLElement;
    expect(body.hidden).toBe(true);
    expect(body.contains(text)).toBe(true);
  });

  it("shows the body when open and reports the state to assistive technology", () => {
    const { container } = render(
      <FoldableSection title="Evidence Objections" isOpen={true} onToggle={() => {}}>
        <p>{BODY}</p>
      </FoldableSection>
    );
    const body = container.querySelector(".foldable-body") as HTMLElement;
    expect(body.hidden).toBe(false);
    expect(container.querySelector("button")?.getAttribute("aria-expanded")).toBe("true");
  });

  it("calls onToggle when the heading is clicked", () => {
    const onToggle = vi.fn();
    const { container } = render(
      <FoldableSection title="Evidence Objections" isOpen={false} onToggle={onToggle}>
        <p>{BODY}</p>
      </FoldableSection>
    );
    fireEvent.click(container.querySelector("button") as HTMLButtonElement);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("shows the summary line only while collapsed", () => {
    const { container, rerender } = render(
      <FoldableSection title="Missing elements" summary="3 missing element(s) to check" isOpen={false} onToggle={() => {}}>
        <p>{BODY}</p>
      </FoldableSection>
    );
    expect(container.textContent).toContain("3 missing element(s) to check");
    rerender(
      <FoldableSection title="Missing elements" summary="3 missing element(s) to check" isOpen={true} onToggle={() => {}}>
        <p>{BODY}</p>
      </FoldableSection>
    );
    expect(container.querySelector("button")?.textContent).not.toContain("3 missing element(s) to check");
  });

  it("print stylesheet reveals collapsed bodies", () => {
    const css = readFileSync(resolve(__dirname, "../index.css"), "utf8");
    expect(css).toMatch(/@media print\s*\{[\s\S]*\.foldable-body\[hidden\]\s*\{\s*display:\s*block !important;/);
  });
});
