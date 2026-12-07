/**
 * Complete customer journey through the real UI, in one serial run that shares one in-memory backend. Only the
 * external edges are replaced (see backend.ts): Firebase identity (stub), the database and object store (in-memory),
 * the paid-session lookup (synthetic), and the AI (mocked reports). Synthetic documents only (e2e/fixtures).
 * This legacy backend journey opts into the dev-only cloud filing fixture. The customer default browser-local
 * upload and restoration path is covered separately in case-workspace.spec.ts.
 */
import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { DEEP_ONLY_CHECK, E2EBackend, E2E_OTHER_UID, E2E_OTHER_SESSION, E2E_SESSION, E2E_UID } from "./backend";

const backend = new E2EBackend();
const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const AFFIDAVIT = path.join(FIXTURES, "synthetic-affidavit.txt");
const SECOND = path.join(FIXTURES, "synthetic-second-record.txt");
const THIRD = path.join(FIXTURES, "synthetic-third-record.txt");
const CASE_TITLE = "Synthetic CAS case";

/** Routes every /api request from the browser to the backend, which runs the real handlers. */
async function wireApi(page: Page) {
  await page.route("**/api/**", async route => {
    const req = route.request();
    const reply = await backend.dispatch(new Request(req.url(), {
      method: req.method(), headers: req.headers(), body: req.postData() ?? undefined,
    }));
    await route.fulfill({ status: reply.status, headers: Object.fromEntries(reply.headers), body: Buffer.from(await reply.arrayBuffer()) });
  });
}

/** Sets the stub identity once per tab (not on every navigation). `signedOut` starts the tab signed out. */
async function startTab(page: Page, opts: { signedOut?: boolean; identity?: string; uid?: string; session?: string } = {}) {
  const uid = opts.uid ?? E2E_UID;
  const session = opts.session ?? E2E_SESSION;
  await page.addInitScript(([signedOut, identity, key, value]) => {
    if (sessionStorage.getItem("e2e_seeded")) return;
    sessionStorage.setItem("e2e_seeded", "1");
    localStorage.setItem("e2e_legacy_workspace_fixture", "1");
    if (identity) localStorage.setItem("e2e_identity", identity);
    if (signedOut) localStorage.setItem("e2e_signed_out", "1");
    localStorage.setItem(key, value);
  }, [opts.signedOut === true, opts.identity ?? "", `ps_session_token_${uid}`, session] as const);
  await wireApi(page);
}

function caseSelect(page: Page) {
  return page.getByRole("combobox", { name: "Your case:" });
}

function matterId(title: string): string {
  const m = backend.tables.navigator_matters.find(x => x.title === title);
  if (!m) throw new Error(`no case titled ${title}`);
  return m.id;
}

test.describe.serial("customer journey", () => {
  test.beforeAll(() => backend.reset());

  test("signs in, creates a case, and analyses a first document that attaches to the case", async ({ page }) => {
    await startTab(page, { signedOut: true });
    await page.goto("/case-workspace");
    await expect(page.getByText("Sign in to continue")).toBeVisible({ timeout: 60_000 });
    await page.getByRole("button", { name: "Sign in with Google" }).click();

    await page.getByRole("textbox", { name: "New case name" }).fill(CASE_TITLE);
    await page.getByRole("button", { name: "New case" }).click();
    await expect(caseSelect(page).locator("option:checked")).toHaveText(CASE_TITLE, { timeout: 30_000 });
    expect(backend.tables.navigator_matters.some(x => x.title === CASE_TITLE)).toBe(true);

    await page.goto("/document-analyzer");
    await page.locator('input[type="file"][accept*=".txt"]').setInputFiles(AFFIDAVIT);
    await expect(page.getByText("synthetic-affidavit.txt").first()).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => backend.analyzeCalls, { timeout: 60_000 }).toBeGreaterThan(0);
    await expect.poll(() => backend.tables.navigator_case_documents.length, { timeout: 60_000 }).toBeGreaterThan(0);
    await expect.poll(() => backend.tables.navigator_case_items.length, { timeout: 60_000 }).toBeGreaterThan(0);
    expect(backend.tables.navigator_case_documents.find(d => d.filename === "synthetic-affidavit.txt")?.matter_id).toBe(matterId(CASE_TITLE));
  });

  test("the workspace populates from the attached analysis", async ({ page }) => {
    await startTab(page);
    await page.goto("/case-workspace");
    await caseSelect(page).selectOption({ label: CASE_TITLE });
    await expect(page.getByText("No warrant was produced to the Respondent.").first()).toBeVisible({ timeout: 60_000 });
  });

  test("a second document attaches to the same case and the cross-document review sees both", async ({ page }) => {
    await startTab(page);
    await page.goto("/case-workspace");
    await caseSelect(page).selectOption({ label: CASE_TITLE });
    await page.goto("/document-analyzer");
    const before = backend.analyzeCalls;
    await page.locator('input[type="file"][accept*=".txt"]').setInputFiles(SECOND);
    await expect.poll(() => backend.analyzeCalls, { timeout: 60_000 }).toBe(before + 1);
    await expect.poll(() => backend.tables.navigator_case_documents.filter(d => d.filename === "synthetic-second-record.txt").length, { timeout: 60_000 }).toBe(1);
    const docs = backend.tables.navigator_case_documents.filter(d => d.matter_id === matterId(CASE_TITLE));
    expect(docs.map(d => d.filename).sort()).toEqual(["synthetic-affidavit.txt", "synthetic-second-record.txt"]);
    await page.goto("/case-workspace");
    await caseSelect(page).selectOption({ label: CASE_TITLE });
    await expect(page.getByText("A warrant was produced to the Respondent on March 4.").first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText("Possible inconsistency. Needs review against the documents.").first()).toBeVisible({ timeout: 60_000 });
  });

  test("generates the Final Case Assessment once and downloads the parent and professional reports", async ({ page }) => {
    await startTab(page);
    await page.goto("/case-workspace");
    await caseSelect(page).selectOption({ label: CASE_TITLE });
    await expect(page.getByRole("region", { name: "Points from your documents" })).toBeVisible({ timeout: 60_000 });
    const panel = page.getByRole("region", { name: "Case assessment" });
    await page.getByRole("button", { name: "Case assessment from your documents" }).click();
    await page.getByRole("button", { name: "Generate assessment" }).click();
    await page.getByRole("button", { name: "Confirm and use one credit" }).click();
    await expect(panel.getByRole("button", { name: "Parent view", exact: true })).toBeVisible({ timeout: 60_000 });
    expect(backend.ledger.reserved.length).toBe(1);
    expect(backend.ledger.finalized.length).toBe(1);

    await panel.getByRole("button", { name: "Professional brief", exact: true }).click();
    const [pdf] = await Promise.all([page.waitForEvent("download"), panel.getByRole("button", { name: /Download PDF/ }).click()]);
    expect(pdf.suggestedFilename()).toMatch(/\.pdf$/i);
    const pdfPath = await pdf.path();
    const head = readFileSync(pdfPath).subarray(0, 5).toString("latin1");
    expect(head).toBe("%PDF-");

    const htmlDownload = page.waitForEvent("download");
    await panel.getByRole("button", { name: "Download HTML copy" }).click();
    const html = await htmlDownload;
    expect(html.suggestedFilename()).toMatch(/\.html?$/i);
    // Let both downloads finish before the context closes (an open download stream crashed the next context here).
    expect((await html.path()) !== null).toBe(true);
    await page.close();
  });

  test("signs out, signs back in, and recovers the saved case, documents and report without a new charge", async ({ page }) => {
    await startTab(page);
    await page.goto("/case-workspace");
    await page.getByRole("button", { name: "Sign Out" }).click();
    await expect(page.getByRole("link", { name: "Upload Your Documents" })).toBeVisible({ timeout: 60_000 });
    await page.goto("/case-workspace");
    await expect(page.getByText("Sign in to continue")).toBeVisible({ timeout: 60_000 });
    await page.getByRole("button", { name: "Sign in with Google" }).click();
    await caseSelect(page).selectOption({ label: CASE_TITLE });
    await expect(page.getByText("No warrant was produced to the Respondent.").first()).toBeVisible({ timeout: 60_000 });
    await page.getByRole("button", { name: "Case assessment from your documents" }).click();
    const panel = page.getByRole("region", { name: "Case assessment" });
    await expect(panel.getByRole("button", { name: "Parent view", exact: true })).toBeVisible({ timeout: 60_000 });
    expect(backend.ledger.reserved.length).toBe(1);
    expect(backend.ledger.finalized.length).toBe(1);
  });

  test("a repeated upload of the same document is recognised, not stored twice", async ({ page }) => {
    await startTab(page);
    await page.goto("/case-workspace");
    await caseSelect(page).selectOption({ label: CASE_TITLE });
    await page.goto("/document-analyzer");
    const docsBefore = backend.tables.navigator_case_documents.filter(d => d.matter_id === matterId(CASE_TITLE)).length;
    const itemsBefore = backend.tables.navigator_case_items.length;
    await page.locator('input[type="file"][accept*=".txt"]').setInputFiles(AFFIDAVIT);
    await expect.poll(() => backend.analyzeCalls, { timeout: 60_000 }).toBeGreaterThan(0);
    await page.waitForTimeout(1500);
    expect(backend.tables.navigator_case_documents.filter(d => d.matter_id === matterId(CASE_TITLE)).length).toBe(docsBefore);
    expect(backend.tables.navigator_case_items.length).toBe(itemsBefore);
  });

  test("another account cannot see this case or reach its items, reports or assessment", async ({ page }) => {
    await startTab(page, { uid: E2E_OTHER_UID, session: E2E_OTHER_SESSION, identity: JSON.stringify({ uid: E2E_OTHER_UID, email: "other.e2e@example.test" }) });
    await page.goto("/case-workspace");
    await expect(page.getByRole("heading", { name: "Parent Case-Action Workspace" })).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText(CASE_TITLE)).toHaveCount(0);
    await expect(page.locator("main").getByRole("combobox", { name: "Your case:" }).locator("option", { hasText: CASE_TITLE })).toHaveCount(0);
    const id = matterId(CASE_TITLE);
    const codes = await page.evaluate(async ([m]) => {
      const auth = { Authorization: "Bearer e2e:e2e-synthetic-other" };
      const get = async (p: string) => { const r = await fetch(p, { headers: auth }); return { status: r.status, body: await r.text() }; };
      return { items: await get(`/api/workspace/cases/${m}/items`), docs: await get(`/api/workspace/cases/${m}/documents`), assessment: await get(`/api/workspace/cases/${m}/assessment`) };
    }, [id]);
    // Denied either way (403 or 404); the body must not carry any of the owner's case data.
    for (const r of [codes.items, codes.docs, codes.assessment]) {
      expect([403, 404]).toContain(r.status);
      expect(r.body).not.toContain("No warrant");
      expect(r.body).not.toContain("attended the scheduled");
    }
    const anonymous = await page.evaluate(async ([m]) => (await fetch(`/api/workspace/cases/${m}/items`)).status, [id]);
    expect(anonymous).toBe(401);
  });

  test("an interrupted sync is recovered without losing the document", async ({ page }) => {
    backend.faults.sync = 1;
    await startTab(page);
    await page.goto("/case-workspace");
    await caseSelect(page).selectOption({ label: CASE_TITLE });
    await page.goto("/document-analyzer");
    await page.locator('input[type="file"][accept*=".txt"]').setInputFiles(THIRD);
    await expect.poll(() => backend.faults.sync, { timeout: 60_000 }).toBe(0);
    await expect.poll(() => backend.tables.navigator_case_documents.some(d => d.filename === "synthetic-third-record.txt"), { timeout: 90_000 }).toBe(true);
    await expect.poll(() => backend.tables.navigator_case_items.some(i => i.description === "The parent attended the scheduled visits in March."), { timeout: 90_000 }).toBe(true);
  });

  test("a transient analysis failure is retried and the document still attaches", async ({ page }) => {
    backend.faults.analyze = 1;
    await startTab(page);
    await page.goto("/case-workspace");
    await caseSelect(page).selectOption({ label: CASE_TITLE });
    await page.goto("/document-analyzer");
    const before = backend.analyzeCalls;
    await page.locator('input[type="file"][accept*=".txt"]').setInputFiles(SECOND);
    await expect.poll(() => backend.analyzeCalls, { timeout: 90_000 }).toBeGreaterThanOrEqual(before + 2);
    expect(backend.faults.analyze).toBe(0);
    await page.goto("/case-workspace");
    await caseSelect(page).selectOption({ label: CASE_TITLE });
    await expect(page.getByText("A warrant was produced to the Respondent on March 4.").first()).toBeVisible({ timeout: 60_000 });
  });

  test("Basic Review and Forensic Deep Scan both run, and the deep result keeps its own mode", async ({ page }) => {
    await startTab(page);
    await page.goto("/case-workspace");
    await caseSelect(page).selectOption({ label: CASE_TITLE });
    await page.goto("/document-analyzer");
    const basicBefore = backend.analyzeCalls;
    await page.locator('input[type="file"][accept*=".txt"]').setInputFiles(AFFIDAVIT);
    await expect.poll(() => backend.analyzeCalls, { timeout: 60_000 }).toBeGreaterThan(basicBefore);
    await expect(page.getByText("synthetic-affidavit.txt").first()).toBeVisible({ timeout: 30_000 });

    const deepBefore = backend.deepCalls;
    await page.getByRole("button", { name: "Run Deep Scan" }).first().click();
    await expect.poll(() => backend.deepCalls, { timeout: 60_000 }).toBe(deepBefore + 1);
    await expect.poll(() => backend.tables.navigator_case_items.some(i => i.analysis_mode === "deep" && i.description === DEEP_ONLY_CHECK), { timeout: 60_000 }).toBe(true);
    // Both analyses are kept: the basic items are still there beside the deep ones.
    expect(backend.tables.navigator_case_items.some(i => i.analysis_mode === "basic")).toBe(true);
  });

  test("the cross-document timeline is dated, in date order, and each row names its source", async ({ page }) => {
    await startTab(page);
    await page.goto("/case-workspace");
    await caseSelect(page).selectOption({ label: CASE_TITLE });
    await page.goto("/document-analyzer");
    // A new browser profile has no saved reports, so each document is analysed again here to build the timeline.
    for (const file of [AFFIDAVIT, SECOND, THIRD]) {
      await page.locator('input[type="file"][accept*=".txt"]').setInputFiles(file);
    }
    // Stay on the analyser until the timeline holds every document's dated rows (the last report arrives last).
    const autoRows = () => page.evaluate(() => {
      const key = Object.keys(localStorage).find(k => k.includes("OPA_TEMPLATES_PROGRESS"));
      const saved = key ? JSON.parse(localStorage.getItem(key) || "{}") : {};
      return (saved.timelineItems || []).filter((t: { autoGenerated?: boolean }) => t.autoGenerated).length;
    });
    await expect.poll(autoRows, { timeout: 90_000 }).toBe(5);
    await page.goto("/templates");
    await page.getByRole("button", { name: /Timeline Tracker/ }).click();
    await expect(page.locator("#timeline-workspace")).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => page.locator("#timeline-workspace").getByText("Auto — from your documents").count(), { timeout: 30_000 }).toBe(5);

    const rows = await page.evaluate(() => [...document.querySelectorAll("#timeline-workspace .p-5")]
      .filter(row => row.querySelector("span.text-slate-500")?.textContent?.startsWith("Source:"))
      .map(row => ({
        date: (row.querySelector('input[placeholder="E.g., 2026-06-15"]') as HTMLInputElement | null)?.value ?? "",
        source: (row.querySelector("span.text-slate-500")?.textContent ?? "").replace(/^Source:\s*/, ""),
      })));
    // Dates are the ones the documents state, in date order. The two 2026-03-12 rows come from two documents.
    expect(rows.map(r => r.date)).toEqual(["2026-03-02", "2026-03-04", "2026-03-09", "2026-03-12", "2026-03-12"]);
    expect(rows[0].source).toBe("synthetic-affidavit.txt, Page 1, paragraph 2");
    expect(rows[1].source).toBe("synthetic-second-record.txt, Page 1, paragraph 1");
    expect(rows[2].source).toBe("synthetic-affidavit.txt, Page 1, paragraph 4");
    expect(rows.slice(3).map(r => r.source).sort()).toEqual(["synthetic-second-record.txt, Page 1", "synthetic-third-record.txt, Page 1"]);
  });

  test("outstanding requirements are listed, each tied to the document it came from", async ({ page }) => {
    await startTab(page);
    await page.goto("/case-workspace");
    await caseSelect(page).selectOption({ label: CASE_TITLE });
    const signed = "Produce the signed warrant and the date it was served on the Respondent";
    const log = "Produce the March visit log showing who attended and when";
    await expect(page.getByText(signed).first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText(log).first()).toBeVisible({ timeout: 60_000 });

    // The source of each document is the document whose quoted red flag the same analysis stored.
    const documentOfQuote = (quote: string) => backend.tables.navigator_case_items.find(i => i.quote === quote)?.document_id;
    const affidavitDoc = documentOfQuote("No warrant was produced to the Respondent.");
    const secondDoc = documentOfQuote("A warrant was produced to the Respondent on March 4.");
    expect(affidavitDoc).toBeTruthy();
    expect(secondDoc).toBeTruthy();
    expect(secondDoc).not.toBe(affidavitDoc);
    const signedItem = backend.tables.navigator_case_items.find(i => i.description === signed);
    const logItem = backend.tables.navigator_case_items.find(i => i.description === log);
    expect(signedItem?.kind).toBe("EVIDENCE_TO_GATHER");
    expect(signedItem?.document_id).toBe(affidavitDoc);
    expect(logItem?.document_id).toBe(secondDoc);
    // Each requirement appears once, not once per analysis.
    expect(backend.tables.navigator_case_items.filter(i => i.description === signed)).toHaveLength(1);
  });

  test("the parent and professional report views show what each one is for", async ({ page }) => {
    await startTab(page);
    await page.goto("/case-workspace");
    await caseSelect(page).selectOption({ label: CASE_TITLE });
    const reservedBefore = backend.ledger.reserved.length;
    await page.getByRole("button", { name: "Case assessment from your documents" }).click();
    const panel = page.getByRole("region", { name: "Case assessment" });
    await expect(panel.getByRole("button", { name: "Parent view", exact: true })).toBeVisible({ timeout: 60_000 });

    // Parent view: plain points with their references, no quotation blocks.
    await expect(panel.getByRole("heading", { name: "What is still needed" })).toBeVisible();
    await expect(panel.getByText("Produce the signed warrant and the date it was served on the Respondent")).toBeVisible();
    await expect(panel.locator("blockquote")).toHaveCount(0);

    // Professional brief: the same points with their basis, the verbatim quotation, and each source's text.
    await panel.getByRole("button", { name: "Professional brief", exact: true }).click();
    await expect(panel.getByText("Produce the signed warrant and the date it was served on the Respondent")).toBeVisible();
    await expect(panel.locator("blockquote").first()).toContainText("No warrant was produced");
    await expect(panel.locator("pre").first()).toBeVisible();
    // Viewing a saved report never takes another credit.
    expect(backend.ledger.reserved.length).toBe(reservedBefore);
  });
});
