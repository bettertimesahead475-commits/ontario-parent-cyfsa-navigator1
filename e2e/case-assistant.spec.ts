/**
 * Case Assistant in the browser, at desktop and phone widths: the parent asks about their own case, the answer cites
 * the stored document, and a proposed lawyer question is saved to the case only after the parent confirms it, then
 * shows in the case workspace. The real route handlers answer every /api call (see backend.ts); the model is
 * scripted; the signed-in owner is the synthetic E2E stub. Synthetic text only.
 */
import { mkdirSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { E2EBackend, E2E_MATTER, E2E_SESSION, E2E_UID } from "./backend";

const backend = new E2EBackend();
const VIEWPORTS = [
  { name: "desktop", width: 1280, height: 900 },
  { name: "phone", width: 390, height: 844 },
];

async function wireApi(page: Page) {
  await page.route("**/api/**", async route => {
    const req = route.request();
    const reply = await backend.dispatch(new Request(req.url(), {
      method: req.method(), headers: req.headers(), body: req.postData() ?? undefined,
    }));
    await route.fulfill({
      status: reply.status,
      headers: Object.fromEntries(reply.headers),
      body: Buffer.from(await reply.arrayBuffer()),
    });
  });
}

test.beforeEach(async ({ page }) => {
  backend.reset();
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [`ps_session_token_${E2E_UID}`, E2E_SESSION]);
  await wireApi(page);
});

for (const viewport of VIEWPORTS) {
  test(`${viewport.name}: answers from the stored document and saves a confirmed question to the case`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto("/case-workspace");

    await page.locator("#parent-coaching-floating-btn").click();
    const panel = page.getByRole("dialog", { name: "Case Assistant" });
    await expect(panel).toBeVisible();
    await expect(panel.getByLabel("Case")).toHaveValue(E2E_MATTER, { timeout: 30_000 });

    await panel.getByLabel("Your question").fill("Was a warrant shown when my child was taken?");
    await panel.getByRole("button", { name: "Send" }).click();
    await expect(panel.getByText(/Your affidavit says no warrant was produced/)).toBeVisible({ timeout: 30_000 });
    expect(backend.assistantCalls).toBe(1);
    // The model was given the parent's own stored document, by name.
    expect(backend.lastAssistantPrompt).toContain("Synthetic affidavit.txt");

    await panel.getByRole("button", { name: /Where this comes from/ }).click();
    await expect(panel.getByText("Synthetic affidavit.txt", { exact: false }).first()).toBeVisible();

    // Nothing is saved until the parent confirms.
    await panel.getByRole("button", { name: "Save to case" }).click();
    expect(backend.tables.navigator_case_items.filter(r => r.analysis_id === "assistant-chat")).toHaveLength(0);
    await panel.getByRole("button", { name: "Yes, save" }).click();
    await expect(panel.getByText("Saved to Synthetic case.")).toBeVisible();
    const saved = backend.tables.navigator_case_items.filter(r => r.analysis_id === "assistant-chat");
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ kind: "QUESTION_FOR_LAWYER", verification: "VERBATIM_IN_DOCUMENT" });

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    mkdirSync("test-results", { recursive: true });
    await panel.screenshot({ path: `test-results/case-assistant-${viewport.name}.png` });

    // The saved question shows in the case workspace.
    await page.keyboard.press("Escape");
    await page.reload();
    await expect(page.getByRole("heading", { name: "Questions for your lawyer" })).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText("Ask about the removal without a warrant")).toBeVisible();
  });
}
