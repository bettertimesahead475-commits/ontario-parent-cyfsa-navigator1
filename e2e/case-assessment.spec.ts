/**
 * Authenticated journey through the real UI: signed-in owner, a case with a synthetic document, the case assessment
 * panel, the real route handlers and an in-memory database. Only the external edges are replaced (see backend.ts).
 */
import { expect, test, type Page } from "@playwright/test";
import { E2EBackend, E2E_SESSION, E2E_UID } from "./backend";

const backend = new E2EBackend();

/** Routes every /api request from the browser to the backend, which runs the real handlers. */
async function wireApi(page: Page) {
  await page.route("**/api/**", async route => {
    const req = route.request();
    const body = req.postData();
    const reply = await backend.dispatch(new Request(req.url(), {
      method: req.method(), headers: req.headers(), body: body ?? undefined,
    }));
    await route.fulfill({
      status: reply.status,
      headers: Object.fromEntries(reply.headers),
      body: Buffer.from(await reply.arrayBuffer()),
    });
  });
}

/** The assessment panel only: other workspace sections are outside this journey. */
function assessmentPanel(page: Page) {
  return page.getByRole("region", { name: "Case assessment" });
}

async function openPanel(page: Page) {
  await page.goto("/case-workspace");
  const toggle = page.getByRole("button", { name: "Case assessment from your documents" });
  await expect(toggle).toBeVisible({ timeout: 60_000 });
  await toggle.click();
  await expect(page.getByRole("button", { name: "Generate assessment" })).toBeVisible();
}

async function generate(page: Page) {
  await page.getByRole("button", { name: "Generate assessment" }).click();
  await page.getByRole("button", { name: "Confirm and use one credit" }).click();
}

test.beforeEach(async ({ page }) => {
  backend.reset();
  // The browser sends the paid-session token it stores per account (utils/api.ts); the synthetic Pro session matches it.
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [`ps_session_token_${E2E_UID}`, E2E_SESSION]);
  await wireApi(page);
});

test("a signed-in owner generates a validated assessment, and reopening it adds no charge", async ({ page }) => {
  await openPanel(page);
  await generate(page);

  await expect(assessmentPanel(page).getByRole("status").filter({ hasText: "Assessment ready" })).toBeVisible();
  await expect(page.getByText("No warrant is shown in the record.")).toBeVisible();
  expect(backend.modelCalls).toBe(1);
  expect(backend.ledger.finalized).toHaveLength(1);

  // Reload and reopen: the saved report is shown, and nothing is generated or charged again.
  await page.reload();
  await openPanel(page);
  await expect(page.getByText("No warrant is shown in the record.")).toBeVisible();
  expect(backend.modelCalls).toBe(1);
  expect(backend.ledger.reserved).toHaveLength(1);
});

test("a failed check is shown plainly, the credit is released, and the same source set stops after three tries", async ({ page }) => {
  backend.modelMode = "invalid";
  await openPanel(page);
  for (let i = 0; i < 3; i++) {
    await generate(page);
    await expect(assessmentPanel(page).getByRole("alert")).toContainText("failed its source checks");
  }
  expect(backend.ledger.released).toHaveLength(3);
  expect(backend.ledger.finalized).toHaveLength(0);

  await generate(page);
  await expect(assessmentPanel(page).getByRole("alert")).toContainText("several attempts");
  expect(backend.modelCalls).toBe(3);
});

test("while the service recovers, a new assessment is paused with a clear message and no model call", async ({ page }) => {
  backend.seedFailures(5, "upstream");
  await openPanel(page);
  await generate(page);
  await expect(assessmentPanel(page).getByRole("alert")).toContainText("paused while the service recovers");
  await expect(assessmentPanel(page).getByRole("alert")).toContainText("Nothing was charged");
  expect(backend.modelCalls).toBe(0);
  expect(backend.ledger.reserved).toHaveLength(0);
});

test("repeated checks failures on this account pause new assessments for a short time, with no charge", async ({ page }) => {
  backend.seedFailures(3, "model-output", 60_000);
  await openPanel(page);
  await generate(page);
  await expect(assessmentPanel(page).getByRole("alert")).toContainText("paused for a short time");
  expect(backend.modelCalls).toBe(0);
});
