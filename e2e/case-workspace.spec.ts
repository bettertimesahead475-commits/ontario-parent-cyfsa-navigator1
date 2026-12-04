/**
 * Case Workspace document path in the browser, at desktop and phone widths: a saved original and its points,
 * download, and two-step delete. The real route handlers answer every /api call (see backend.ts); the signed-in
 * owner is the synthetic E2E stub. Synthetic text only.
 */
import { mkdirSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { E2EBackend, E2E_MATTER, E2E_SESSION, E2E_UID } from "./backend";
import { documentKeyFor } from "../src/utils/caseWorkspace/syncClient";

const backend = new E2EBackend();
const TEXT = "Synthetic record for testing. Child A was moved on 5 March 2026 according to the synthetic summary.";
const FILE = "synthetic-record.txt";
const VIEWPORTS = [
  { name: "desktop", width: 1280, height: 900 },
  { name: "phone", width: 390, height: 844 },
];

function call(method: string, path: string, body?: unknown) {
  return backend.dispatch(new Request(`https://e2e.test${path}`, {
    method,
    headers: { authorization: `Bearer e2e:${E2E_UID}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
}

/** Uploads one original, then syncs one analysis of the same extracted text through the real sync handler. */
async function seedCaseWithPoints(): Promise<void> {
  const up = await call("POST", `/api/workspace/cases/${E2E_MATTER}/documents`, {
    filename: FILE, mimeType: "text/plain", contentBase64: Buffer.from(TEXT).toString("base64"), extractedText: TEXT,
  });
  expect(up.status).toBe(201);
  const sync = await call("POST", `/api/workspace/cases/${E2E_MATTER}/analysis-sync`, {
    analysisId: "basic-e2e-1", mode: "basic", documentId: documentKeyFor(TEXT),
    items: [{
      kind: "EVENT", title: "5 March 2026", description: "Synthetic event date.", quote: "Child A was moved on 5 March 2026",
      verification: "VERBATIM_IN_DOCUMENT", date: "5 March 2026", location: { page: 1, paragraph: 1 },
    }],
  });
  expect(sync.status).toBe(200);
}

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
  // The harness seeds a document with a non-UUID id that the real handlers cannot delete. Start from an empty case.
  backend.tables.navigator_case_documents = [];
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [`ps_session_token_${E2E_UID}`, E2E_SESSION]);
  await wireApi(page);
});

for (const viewport of VIEWPORTS) {
  test(`${viewport.name}: saved original and its points show without overflow; download and delete work`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await seedCaseWithPoints();

    await page.goto("/case-workspace");
    const docs = page.getByRole("region", { name: "Saved documents" });
    await expect(docs).toBeVisible({ timeout: 60_000 });
    await expect(docs.getByText(FILE, { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Key dates and events" })).toBeVisible();

    // The floating Educational Case Advisor button sits bottom-right. On phones the document actions must stay
    // clear of its column, so they never sit under it when the page scrolls.
    const bubble = await page.locator("#parent-coaching-floating-btn").boundingBox();
    expect(bubble).not.toBeNull();
    // On phones the actions take a full row, left-aligned, so they stay clear of the bubble's column.
    for (const name of viewport.name === "phone" ? ["Download original", "Delete"] : []) {
      const box = await docs.getByRole("button", { name, exact: true }).boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x + box!.width <= bubble!.x || box!.x >= bubble!.x + bubble!.width).toBe(true);
    }

    // No horizontal scrolling at this width.
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);

    mkdirSync("test-results", { recursive: true });
    await docs.scrollIntoViewIfNeeded();
    await docs.screenshot({ path: `test-results/case-workspace-saved-${viewport.name}.png` });

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      docs.getByRole("button", { name: "Download original" }).click(),
    ]);
    expect(download.suggestedFilename()).toBe(FILE);

    // Delete asks first; nothing is removed until the second press.
    await docs.getByRole("button", { name: "Delete" }).click();
    await expect(docs.getByRole("button", { name: "Yes, delete" })).toBeVisible();
    expect(backend.tables.navigator_case_documents.filter(r => !r.deleted_at)).toHaveLength(1);
    await docs.getByRole("button", { name: "Yes, delete" }).click();

    await expect(page.getByText(/were removed from this case/)).toBeVisible();
    expect(backend.tables.navigator_case_documents.filter(r => !r.deleted_at)).toHaveLength(0);
    expect(backend.tables.navigator_case_items).toHaveLength(0);
    expect([...backend.objects.keys()].filter(k => k.includes(E2E_MATTER))).toHaveLength(0);
    await expect(page.getByRole("heading", { name: "Key dates and events" })).toHaveCount(0);
  });
}
