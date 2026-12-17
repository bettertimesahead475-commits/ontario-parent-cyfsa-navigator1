import { readFileSync } from "node:fs";
import { expect, test, type Locator } from "@playwright/test";
import { E2EBackend, E2E_SESSION, E2E_UID } from "./backend";

const NAVY = "rgb(23, 37, 84)";
const GOLD = "rgb(249, 219, 129)";
const INK = "rgb(15, 23, 42)";
const WHITE = "rgb(255, 255, 255)";

async function expectBranded(heading: Locator) {
  await expect(heading).toBeVisible();
  await expect(heading).toHaveCSS("background-color", NAVY);
  await expect(heading).toHaveCSS("color", GOLD);
}

// The parent report panel and parent PDF are opt-in (VITE_PARENT_REPORT_UI="true"); CI runs this spec with that flag on.
test.skip(process.env.VITE_PARENT_REPORT_UI !== "true", "requires the parent report build flag");

for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
  test(`analyzer section bars and exported PDFs at ${viewport.width}px`, async ({ page }, info) => {
    const backend = new E2EBackend();
    await page.setViewportSize(viewport);
    await page.addInitScript(([key, value]) => {
      localStorage.setItem(key, value);
    }, [`ps_session_token_${E2E_UID}`, E2E_SESSION]);
    await page.context().route(/fonts\.(googleapis|gstatic)\.com/, route => route.abort());
    await page.route("**/api/**", async route => {
      const req = route.request();
      const reply = await backend.dispatch(new Request(req.url(), {
        method: req.method(), headers: req.headers(), body: req.postData() ?? undefined,
      }));
      await route.fulfill({ status: reply.status, headers: Object.fromEntries(reply.headers), body: Buffer.from(await reply.arrayBuffer()) });
    });

    await page.goto("/document-analyzer");
    await page.locator('input[type="file"][accept*=".txt"]').setInputFiles({
      name: "synthetic-report-style.txt",
      mimeType: "text/plain",
      buffer: readFileSync(new URL("./fixtures/synthetic-affidavit.txt", import.meta.url)),
    });
    await expect.poll(() => backend.analyzeCalls).toBe(1);

    const panel = page.getByRole("region", { name: "Parent report" });
    await expectBranded(panel.getByRole("heading", { name: "Points raised in this document" }));
    await expect(panel).toHaveCSS("background-color", WHITE);
    const plain = panel.getByText(/This is organised from the analyzer/);
    await expect(plain).not.toHaveCSS("color", GOLD);
    await panel.getByRole("heading", { name: "Parent report", exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath("quick-review.png") });

    await page.getByRole("button", { name: "Run Deep Scan" }).first().click();
    await expect.poll(() => backend.deepCalls).toBe(1);
    const deeper = page.getByRole("heading", { name: /Statutory Omissions Identified/ }).first();
    await expectBranded(deeper);
    await expectBranded(panel.getByRole("heading", { name: "Points raised in this document" }));
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);

    if (viewport.width > 500) {
      for (const [button, label, file] of [
        ["Export Quick Review PDF", "Quick Review", "quick-review.pdf"],
        ["Export Deep Scan PDF", "Forensic Deep Scan", "forensic-deep-scan.pdf"],
      ]) {
        const [popup] = await Promise.all([
          page.waitForEvent("popup"),
          page.getByRole("button", { name: button, exact: true }).click(),
        ]);
        await expect(popup.getByRole("heading", { name: `${label}: your document explained` })).toBeVisible();
        const heading = popup.getByRole("heading", { name: "Points raised in this document" });
        await expectBranded(heading);
        await expect(heading).toHaveCSS("print-color-adjust", "exact");
        await expect(popup.locator("body")).toHaveCSS("color", INK);
        expect(await popup.locator("style").textContent()).toMatch(/@top-left\s*\{\s*content:\s*url\("data:image\/svg\+xml,/);
        await expect(popup.getByText(/No warrant was produced to the Respondent\./).first()).toBeVisible();
        const pdf = await popup.pdf({ format: "Letter", printBackground: false, path: info.outputPath(file) });
        expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
        await popup.close();
      }
    }
    expect(backend.analyzeCalls).toBe(1);
    expect(backend.deepCalls).toBe(1);
  });
}
