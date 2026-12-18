/**
 * FairFile's case review (Citation Firewall) and case chat on the isolated QA preview, with real QA sign-in on the
 * isolated test Firebase project, the QA database, and scripted model answers (QA_SCRIPTED_MODEL), so no paid model is
 * reached. The same fictional files as e2e/fairfile-casecore.spec.ts. The workflow supplies one fictional test account
 * (QA_EMAIL, QA_PASSWORD, QA_UID) with a QA-only plan (QA_SESSION), and deletes it afterwards.
 * Nothing here reads server tables: every check is what the browser sees or sends. Files are also saved privately to
 * the account (#305), so the last check opens them in a fresh browser; that needs the private case_documents bucket on
 * the QA database.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "casecore");
const AFFIDAVIT = "riverbend-affidavit.txt";
const LETTER = "hillcrest-letter-scanned.txt";
const NOTE = "riverbend-case-note.txt";
const OTHER_NOTE = "northfield-case-note.txt";
const RUN = process.env.GITHUB_RUN_ID ?? String(Date.now());
const CASE_A = `Avery walkthrough (synthetic ${RUN})`;
const CASE_B = `Northfield walkthrough (synthetic ${RUN})`;
const { QA_EMAIL = "", QA_PASSWORD = "", QA_UID = "", QA_SESSION = "" } = process.env;
const { QA_OTHER_EMAIL = "", QA_OTHER_PASSWORD = "", QA_OTHER_UID = "", QA_OTHER_SESSION = "", QA_OTHER_ID_TOKEN = "" } = process.env;

test.skip(!QA_EMAIL || !QA_PASSWORD || !QA_UID || !QA_SESSION, "needs the workflow's fictional QA account");

const caseSelect = (page: Page) => page.getByRole("combobox", { name: "Your case:" });

async function matterId(page: Page, title: string): Promise<string> {
  await page.goto("/case-workspace");
  const value = await caseSelect(page).locator("option", { hasText: title }).getAttribute("value");
  if (!value) throw new Error(`no case titled ${title}`);
  return value;
}

/** Files the analyzer filed in this browser's Binder under the case, with a finished report. */
function binderFilesIn(page: Page, caseId: string): Promise<string[]> {
  return page.evaluate(async ([uid, id]) => {
    if (!(await indexedDB.databases()).some(db => db.name === "cyfsa-local-case-workspace")) return [];
    return await new Promise<string[]>((resolve, reject) => {
      const open = indexedDB.open("cyfsa-local-case-workspace", 1);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const all = db.transaction("documents", "readonly").objectStore("documents").getAll();
        all.onsuccess = () => {
          resolve(all.result.filter(r => r.owner === uid && r.caseId === id && r.reports?.basic).map(r => String(r.filename)).sort());
          db.close();
        };
        all.onerror = () => { reject(all.error); db.close(); };
      };
    });
  }, [QA_UID, caseId] as const);
}

async function signIn(page: Page, who = { uid: QA_UID, session: QA_SESSION, email: QA_EMAIL, password: QA_PASSWORD }) {
  await page.addInitScript(([key, value]) => { localStorage.setItem(key, value); }, [`ps_session_token_${who.uid}`, who.session] as const);
  await page.goto("/case-workspace");
  const button = page.getByRole("button", { name: "Sign in to staging" });
  await expect(button).toBeVisible({ timeout: 60_000 });
  await page.getByLabel("Email").fill(who.email);
  await page.getByLabel("Password").fill(who.password);
  await button.click();
  await expect(page.getByRole("heading", { name: "Parent Case-Action Workspace" })).toBeVisible({ timeout: 60_000 });
}

async function createCase(page: Page, title: string) {
  await page.goto("/case-workspace");
  await page.getByRole("textbox", { name: "New case name" }).fill(title);
  await page.getByRole("button", { name: "New case" }).click();
  await expect(caseSelect(page).locator("option:checked")).toHaveText(title, { timeout: 30_000 });
}

async function showCase(page: Page, title: string, files: string[]) {
  await page.goto("/case-workspace");
  await caseSelect(page).selectOption({ label: title });
  const saved = page.getByRole("region", { name: "Your saved case files" }).getByRole("navigation", { name: "Saved documents" });
  for (const f of files) await expect(saved.getByRole("button", { name: f, exact: true })).toBeVisible({ timeout: 30_000 });
}

async function upload(page: Page, file: string, caseId: string) {
  await page.goto("/document-analyzer");
  const analysed = page.waitForResponse(r => new URL(r.url()).pathname === "/api/analyze" && r.request().method() === "POST", { timeout: 90_000 });
  await page.locator('input[type="file"][accept*=".txt"]').setInputFiles(path.join(FIXTURES, file));
  const report = await (await analysed).json();
  // The QA Analyzer answers from the script; a real model would name itself here.
  expect(report?.metadata?.modelUsed).toBe("qa-scripted");
  await expect.poll(() => binderFilesIn(page, caseId), { timeout: 90_000 }).toContain(file);
}

function section(panel: Locator, heading: string): Locator {
  return panel.locator("section").filter({ has: panel.page().getByRole("heading", { name: heading, exact: true }) });
}

async function openAssistant(page: Page): Promise<Locator> {
  await page.locator("#parent-coaching-floating-btn").click();
  const panel = page.getByRole("dialog", { name: "Case Assistant" });
  await expect(panel).toBeVisible();
  return panel;
}

/** Sends a question and returns the names of the Binder files the browser sent with it. */
async function ask(page: Page, panel: Locator, question: string): Promise<string[]> {
  const sent = page.waitForRequest(r => new URL(r.url()).pathname === "/api/case-assistant" && r.method() === "POST");
  await panel.getByLabel("Your question").fill(question);
  await panel.getByRole("button", { name: "Send" }).click();
  const body = (await sent).postDataJSON() ?? {};
  const docs = body.material?.documents ?? body.documents ?? [];
  return docs.map((d: { name?: string; filename?: string }) => String(d.name ?? d.filename ?? "")).sort();
}

test.describe.serial("FairFile on the isolated QA preview", () => {
  let page: Page;
  let caseA = "";
  let caseB = "";

  test.beforeAll(async ({ browser }) => {
    page = await (await browser.newContext()).newPage();
    await signIn(page);
  });

  test("files three fictional files to one case and a fourth to another, all through the scripted Analyzer", async () => {
    await createCase(page, CASE_A);
    caseA = await matterId(page, CASE_A);
    await caseSelect(page).selectOption({ label: CASE_A });
    for (const f of [AFFIDAVIT, LETTER, NOTE]) await upload(page, f, caseA);
    expect(await binderFilesIn(page, caseA)).toEqual([LETTER, AFFIDAVIT, NOTE].sort());
    await createCase(page, CASE_B);
    caseB = await matterId(page, CASE_B);
    await caseSelect(page).selectOption({ label: CASE_B });
    await upload(page, OTHER_NOTE, caseB);
    expect(await binderFilesIn(page, caseB)).toEqual([OTHER_NOTE]);
    expect(await binderFilesIn(page, caseA)).toHaveLength(3);
  });

  test("case review checks every citation against the three files and opens one back to its source", async () => {
    await showCase(page, CASE_A, [AFFIDAVIT, LETTER, NOTE]);
    const panel = page.getByRole("region", { name: "Case assessment" });
    const toggle = panel.getByRole("button", { name: "Case assessment from your documents" });
    await expect(async () => {
      if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
      await expect(panel.getByRole("checkbox", { name: AFFIDAVIT })).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    for (const f of [AFFIDAVIT, LETTER, NOTE]) await expect(panel.getByRole("checkbox", { name: f })).toBeChecked();
    await expect(panel.getByRole("checkbox", { name: OTHER_NOTE })).toHaveCount(0);
    await page.getByRole("button", { name: "Generate assessment" }).click();
    const posted = page.waitForRequest(r => r.method() === "POST" && new URL(r.url()).pathname.endsWith("/assessment"));
    await page.getByRole("button", { name: "Confirm and use one credit" }).click();
    const body = (await posted).postDataJSON() as { browserDocuments?: Array<{ name: string }> };
    expect((body.browserDocuments ?? []).map(d => d.name).sort()).toEqual([LETTER, AFFIDAVIT, NOTE].sort());
    await expect(panel.getByRole("button", { name: "Parent view", exact: true })).toBeVisible({ timeout: 90_000 });

    const summary = panel.getByTestId("firewall-summary");
    await expect(summary).toContainText("1 moved to the paragraph that holds them");
    await expect(summary).toContainText("1 held back because the words could not be found");
    const claims = section(panel, "Claims made against you");
    await expect(claims.locator("li")).toHaveCount(4);
    await expect(section(panel, "Places where documents disagree")).toContainText("Direct contradiction");
    await expect(section(panel, "Things that changed later (not a contradiction)")).toContainText("Morgan Lee");
    await expect(section(panel, "Records that are missing")).toContainText("incident report dated February 20, 2026");
    const held = section(panel, "Points we could not check (not shown as findings)");
    await expect(held.locator('[data-check="unverified"]')).toContainText("not found in the cited source or anywhere in the uploaded documents");
    await expect(panel.getByText("struck Sam with a belt")).toHaveCount(1);
    await expect(panel.locator('[data-check="relocated"]')).toContainText(`The quotation is in ${LETTER}, page 1, paragraph 6`);
    for (const word of ["Alex Moreau", "Northfield"]) await expect(panel.getByText(word)).toHaveCount(0);

    await section(panel, "Records that are missing").getByRole("button", { name: `Open source: ${LETTER}, page 1, paragraph 7` }).first().click();
    const cited = panel.getByRole("dialog", { name: "Cited source" });
    await expect(cited.getByTestId("cited-paragraph")).toHaveText("Our incident report dated February 20, 2026 is enclosed with this letter.");
    await cited.getByRole("button", { name: "Close" }).click();
  });

  test("case chat answers from this case's files only, saves a confirmed question, and keeps it after reload", async () => {
    await showCase(page, CASE_A, [AFFIDAVIT, LETTER, NOTE]);
    const panel = await openAssistant(page);
    await expect(panel.getByLabel("Case")).toHaveValue(caseA, { timeout: 30_000 });
    const sent = await ask(page, panel, "What exactly is CAS alleging?");
    expect(sent).toContain(AFFIDAVIT);
    expect(sent).not.toContain(OTHER_NOTE);
    await expect(panel.getByText(/The affidavit alleges Sam had a bruise on his left arm/)).toBeVisible({ timeout: 60_000 });
    await panel.getByRole("button", { name: "Save to case" }).click();
    await panel.getByRole("button", { name: "Yes, save" }).click();
    await expect(panel.getByText(`Saved to ${CASE_A}.`)).toBeVisible();
    await page.keyboard.press("Escape");
    await page.reload();
    await expect(page.getByRole("heading", { name: "Questions for your lawyer" }).first()).toBeVisible({ timeout: 30_000 });
    // Shown once, in this case only.
    await expect(page.getByText("Ask for the daycare's incident report")).toHaveCount(1);
    await caseSelect(page).selectOption({ label: CASE_B });
    await expect(page.getByText("Ask for the daycare's incident report")).toHaveCount(0);
    await caseSelect(page).selectOption({ label: CASE_A });
    await expect(page.getByText("Ask for the daycare's incident report")).toHaveCount(1);
  });

  test("switching cases mid-answer keeps the answer and its citations in the original case", async () => {
    await showCase(page, CASE_A, [AFFIDAVIT, LETTER, NOTE]);
    const panel = await openAssistant(page);
    await expect(panel.getByLabel("Case")).toHaveValue(caseA, { timeout: 30_000 });
    const drinking = /family friend's report about drinking/;
    const QUESTION = "What does the affidavit say about drinking alcohol?";
    const before = await panel.getByText(drinking).count();

    // Hold Case A's answer in the browser (the server has already answered) until the parent has switched cases.
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    let holdNext = true;
    await page.route("**/api/case-assistant", async route => {
      if (!holdNext) return route.continue();
      holdNext = false;
      const response = await route.fetch();
      await held;
      await route.fulfill({ response });
    });
    await ask(page, panel, QUESTION);
    await panel.getByLabel("Case").selectOption({ label: CASE_B });
    await expect(panel.getByText(QUESTION)).toHaveCount(0);
    release();
    await page.waitForTimeout(3_000);
    await expect(panel.getByText(drinking)).toHaveCount(0);

    const sentB = await ask(page, panel, "What does my case note say?");
    expect(sentB).toContain(OTHER_NOTE);
    for (const f of [AFFIDAVIT, LETTER, NOTE]) expect(sentB).not.toContain(f);
    const answerB = panel.getByText(/A case note describes an access visit/);
    await expect(answerB).toBeVisible({ timeout: 60_000 });
    await panel.getByRole("button", { name: /Where this comes from/ }).last().click();
    for (const f of [AFFIDAVIT, LETTER, NOTE]) await expect(panel.getByText(f)).toHaveCount(0);

    await panel.getByLabel("Case").selectOption({ label: CASE_A });
    await expect(panel.getByText(QUESTION)).toBeVisible();
    await expect(panel.getByText(drinking)).toHaveCount(before + 1);
    await expect(panel.getByText(/A case note describes an access visit/)).toHaveCount(0);
    await panel.getByRole("button", { name: /Where this comes from/ }).last().click();
    await expect(panel.getByText(AFFIDAVIT).first()).toBeVisible();
    await expect(panel.getByText(OTHER_NOTE)).toHaveCount(0);
    await page.unroute("**/api/case-assistant");
  });

  test("a fresh browser on the same account opens the files saved from the first browser and the chat cites them", async ({ browser }) => {
    const context = await browser.newContext();
    try {
      const fresh = await context.newPage();
      await signIn(fresh);
      // Nothing in this browser's Binder: the files come from the account.
      expect(await binderFilesIn(fresh, caseA)).toEqual([]);
      await showCase(fresh, CASE_A, [AFFIDAVIT, LETTER, NOTE]);
      await expect(fresh.getByText("Ask for the daycare's incident report")).toHaveCount(1);
      const panel = await openAssistant(fresh);
      await expect(panel.getByLabel("Case")).toHaveValue(caseA, { timeout: 30_000 });
      await ask(fresh, panel, "What exactly is CAS alleging?");
      await expect(panel.getByText(/The affidavit alleges Sam had a bruise on his left arm/).last()).toBeVisible({ timeout: 60_000 });
      await panel.getByRole("button", { name: /Where this comes from/ }).last().click();
      await expect(panel.getByText(AFFIDAVIT).first()).toBeVisible();
      await expect(panel.getByText(OTHER_NOTE)).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test("a second account sees none of the first account's cases, files or chat, in the page or through the API", async ({ browser }) => {
    test.skip(!QA_OTHER_EMAIL || !QA_OTHER_PASSWORD || !QA_OTHER_UID || !QA_OTHER_SESSION || !QA_OTHER_ID_TOKEN, "needs the second fictional QA account");
    const context = await browser.newContext();
    try {
      const other = await context.newPage();
      await signIn(other, { uid: QA_OTHER_UID, session: QA_OTHER_SESSION, email: QA_OTHER_EMAIL, password: QA_OTHER_PASSWORD });
      for (const title of [CASE_A, CASE_B]) await expect(caseSelect(other).locator("option", { hasText: title })).toHaveCount(0);
      for (const f of [AFFIDAVIT, LETTER, NOTE, OTHER_NOTE]) await expect(other.getByText(f)).toHaveCount(0);
      const panel = await openAssistant(other);
      const cases = (await panel.getByLabel("Case").locator("option").allTextContents()).map(t => t.trim());
      for (const title of [CASE_A, CASE_B]) expect(cases).not.toContain(title);
      await expect(panel.getByText(/family friend's report about drinking|A case note describes an access visit/)).toHaveCount(0);

      // The second account's own sign-in, asking directly for the first account's case.
      const headers = { Authorization: `Bearer ${QA_OTHER_ID_TOKEN}`, "X-PS-Session": QA_OTHER_SESSION, "Content-Type": "application/json" };
      const replies = [
        await other.request.post("/api/case-assistant", { headers, data: { query: "What exactly is CAS alleging?", caseId: caseA, history: [] } }),
        await other.request.get(`/api/workspace/cases/${caseA}/documents`, { headers }),
        await other.request.get(`/api/workspace/cases/${caseA}/items`, { headers }),
        await other.request.get(`/api/workspace/cases/${caseA}/assessment`, { headers }),
        await other.request.get(`/api/workspace/cases/${caseA}/analysis-reports`, { headers }),
      ];
      for (const r of replies) {
        expect([403, 404], `${new URL(r.url()).pathname} answered ${r.status()}`).toContain(r.status());
        const body = await r.text();
        for (const word of [AFFIDAVIT, LETTER, NOTE, "Avery", "Hillcrest", "bruise", "drinking"]) expect(body, new URL(r.url()).pathname).not.toContain(word);
      }
    } finally {
      await context.close();
    }
  });
});
