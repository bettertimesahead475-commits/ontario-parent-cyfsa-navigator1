/**
 * The Case Assistant with documents saved to the parent's account (#305 with #311), at desktop and phone widths:
 *  1. Browser A analyses a fictional affidavit; the original, its text and its report are saved to the account.
 *  2. A fresh browser B signs in to the same test account, gets the document from the account, opens it, and the
 *     assistant answers from it and cites it.
 *  3. A proposed lawyer question is saved only after the parent confirms it, and after a reload it shows exactly once,
 *     in the case it was saved to and not in the parent's other case.
 *  4. Switching cases while an answer is pending keeps the question, the answer and its citations in the first case.
 *  5. A second test account sees none of the first account's files, chat or saved points, in the page or the API.
 * Only the external edges are replaced (see backend.ts): the stub sign-in, the in-memory database and file store, and
 * scripted model answers. Synthetic documents only. No network, no paid call.
 */
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { E2EBackend, E2E_ACCOUNT, E2E_MATTER, E2E_OTHER_SESSION, E2E_OTHER_UID, E2E_SESSION, E2E_UID } from "./backend";

const backend = new E2EBackend();
const FILE = "synthetic-warrant-affidavit.txt";
const TEXT = "Synthetic record for testing. No warrant was produced to the Respondent.";
const TEXT_FINDING = "The affidavit says no warrant was produced to the respondent.";
const CASE_A = "Synthetic case";
const CASE_B = "Second synthetic case";
const CASE_B_ID = "44444444-4444-4444-8444-444444444444";
const QUESTION_TITLE = "Ask about the removal without a warrant";
const ANSWER = /Your affidavit says no warrant was produced/;
const NOTHING_HERE = "Your documents here don't show that.";

async function wireApi(page: Page) {
  await page.route("**/api/**", async route => {
    const req = route.request();
    const reply = await backend.dispatch(new Request(req.url(), {
      method: req.method(), headers: req.headers(), body: req.postData() ?? undefined,
    }));
    await route.fulfill({ status: reply.status, headers: Object.fromEntries(reply.headers), body: Buffer.from(await reply.arrayBuffer()) });
  });
}

/** A new browser with empty storage, signed in to the given test account. */
async function freshBrowser(browser: Browser, viewport: { width: number; height: number }, opts: { uid?: string; session?: string; identity?: string } = {}) {
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL, viewport });
  const page = await context.newPage();
  const uid = opts.uid ?? E2E_UID;
  await page.addInitScript(([identity, key, value]) => {
    if (identity) localStorage.setItem("e2e_identity", identity);
    localStorage.setItem(key, value);
  }, [opts.identity ?? "", `ps_session_token_${uid}`, opts.session ?? E2E_SESSION] as const);
  await wireApi(page);
  return { context, page };
}

async function openAssistant(page: Page): Promise<Locator> {
  await page.locator("#parent-coaching-floating-btn").click();
  const panel = page.getByRole("dialog", { name: "Case Assistant" });
  await expect(panel).toBeVisible();
  return panel;
}

async function ask(panel: Locator, question: string) {
  const before = backend.assistantCalls;
  await panel.getByLabel("Your question").fill(question);
  await panel.getByRole("button", { name: "Send" }).click();
  await expect.poll(() => backend.assistantCalls, { timeout: 30_000 }).toBe(before + 1);
}

/** Files this browser's Parent Case Binder holds under the case (an origin-local browser database). */
function binderFiles(page: Page, caseId: string): Promise<string[]> {
  return page.evaluate(async ([uid, id]) => {
    if (!(await indexedDB.databases()).some(db => db.name === "cyfsa-local-case-workspace")) return [];
    return await new Promise<string[]>((resolve, reject) => {
      const open = indexedDB.open("cyfsa-local-case-workspace", 1);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const all = db.transaction("documents", "readonly").objectStore("documents").getAll();
        all.onsuccess = () => { resolve(all.result.filter(r => r.owner === uid && r.caseId === id).map(r => String(r.filename)).sort()); db.close(); };
        all.onerror = () => { reject(all.error); db.close(); };
      };
    });
  }, [E2E_UID, caseId] as const);
}

const savedQuestions = (matterId: string) =>
  backend.tables.navigator_case_items.filter(r => r.analysis_id === "assistant-chat" && r.matter_id === matterId);

for (const viewport of [{ name: "desktop", width: 1280, height: 900 }, { name: "phone", width: 390, height: 844 }]) {
  test(`${viewport.name}: a document saved in one browser is read, cited and kept to its case in another`, async ({ browser }) => {
    test.setTimeout(240_000);
    backend.reset();
    backend.tables.navigator_case_documents = [];

    // 1. Browser A analyses the file; it is saved privately to the account with its text and report.
    const a = await freshBrowser(browser, viewport);
    await a.page.goto("/case-workspace");
    await expect.poll(() => a.page.evaluate(uid => localStorage.getItem("CYFSA_LOCAL_CASE_SELECTED_" + uid), E2E_UID), { timeout: 30_000 }).toBe(E2E_MATTER);
    await a.page.goto("/document-analyzer");
    await a.page.locator('input[type="file"][accept*=".txt"]').setInputFiles({ name: FILE, mimeType: "text/plain", buffer: Buffer.from(TEXT) });
    await expect.poll(() => backend.analyzeCalls, { timeout: 60_000 }).toBe(1);
    await expect.poll(() => backend.tables.navigator_case_documents
      .filter(d => d.filename === FILE && d.matter_id === E2E_MATTER && d.account_id === E2E_ACCOUNT && d.text_storage_path && !d.deleted_at).length,
    { timeout: 60_000 }).toBe(1);
    await expect.poll(() => backend.reports.size, { timeout: 60_000 }).toBeGreaterThan(0);
    await a.context.close();

    // The parent also has a second case, with no files.
    backend.tables.navigator_matters.push({ id: CASE_B_ID, title: CASE_B, client_id: null, created_at: "2026-11-02T00:00:00Z", updated_at: "2026-11-02T00:00:00Z" });
    backend.tables.navigator_matter_members.push({ matter_id: CASE_B_ID, account_id: E2E_ACCOUNT, role: "OWNER" });

    // 2. A fresh browser B gets the document from the account and opens it with its saved report; nothing is re-analysed.
    const b = await freshBrowser(browser, viewport);
    const page = b.page;
    await page.goto("/document-analyzer");
    await expect(page.getByText("1 document saved to your account was added here.")).toBeVisible({ timeout: 60_000 });
    // Filed in this browser's binder under the case it was saved to, before the page is left.
    await expect.poll(() => binderFiles(page, E2E_MATTER), { timeout: 30_000 }).toEqual([FILE]);
    await page.goto("/case-workspace");
    const caseSelect = page.getByRole("combobox", { name: "Your case:" });
    await expect(caseSelect.locator("option:checked")).toHaveText(CASE_A, { timeout: 30_000 });
    const docs = page.getByRole("region", { name: "Your saved case files" });
    const fileButton = docs.getByRole("navigation", { name: "Saved documents" }).getByRole("button", { name: FILE, exact: true });
    await expect(fileButton).toBeVisible({ timeout: 30_000 });
    await fileButton.click();
    const opened = docs.getByRole("article");
    await expect(opened.getByText(FILE, { exact: true })).toBeVisible();
    await opened.getByText("Quick Review", { exact: true }).click();
    await expect(opened.getByText(TEXT_FINDING)).toBeAttached();
    expect(backend.analyzeCalls).toBe(1);

    // The assistant answers from that document and cites it.
    let panel = await openAssistant(page);
    await expect(panel.getByLabel("Case")).toHaveValue(E2E_MATTER, { timeout: 30_000 });
    await ask(panel, "Was a warrant shown when my child was taken?");
    expect(backend.lastAssistantPrompt).toContain(FILE);
    expect(backend.lastAssistantPrompt).toContain("No warrant was produced to the Respondent.");
    await expect(panel.getByText(ANSWER)).toHaveCount(1, { timeout: 30_000 });
    await panel.getByRole("button", { name: /Where this comes from/ }).first().click();
    await expect(panel.getByText(FILE, { exact: false }).first()).toBeVisible();

    // 3. Saved only after the parent confirms, then shown exactly once, in this case only.
    await panel.getByRole("button", { name: "Save to case" }).click();
    expect(savedQuestions(E2E_MATTER)).toHaveLength(0);
    await panel.getByRole("button", { name: "Yes, save" }).click();
    await expect(panel.getByText(`Saved to ${CASE_A}.`)).toBeVisible();
    expect(savedQuestions(E2E_MATTER)).toHaveLength(1);
    expect(savedQuestions(CASE_B_ID)).toHaveLength(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);

    await page.keyboard.press("Escape");
    await page.reload();
    await expect(caseSelect.locator("option:checked")).toHaveText(CASE_A, { timeout: 30_000 });
    await expect(page.getByRole("heading", { name: "Questions for your lawyer" }).first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText(QUESTION_TITLE)).toHaveCount(1);
    await caseSelect.selectOption({ label: CASE_B });
    await expect(caseSelect.locator("option:checked")).toHaveText(CASE_B);
    await expect(page.getByText(QUESTION_TITLE)).toHaveCount(0, { timeout: 30_000 });
    await expect(fileButton).toHaveCount(0);
    await caseSelect.selectOption({ label: CASE_A });
    await expect(page.getByText(QUESTION_TITLE)).toHaveCount(1, { timeout: 30_000 });

    // 4. An answer still pending when the parent switches cases stays in its own case, with its citations.
    panel = await openAssistant(page);
    await panel.getByLabel("Case").selectOption({ label: CASE_A });
    await expect(panel.getByText(ANSWER)).toHaveCount(1, { timeout: 30_000 });
    const PENDING = "Does my affidavit say anything about a warrant?";
    const release = backend.holdAssistant();
    await ask(panel, PENDING);
    await panel.getByLabel("Case").selectOption({ label: CASE_B });
    await expect(panel.getByText(PENDING)).toHaveCount(0);
    release();
    await page.waitForTimeout(1_500);
    await expect(panel.getByText(ANSWER)).toHaveCount(0);
    await expect(panel.getByRole("button", { name: /Where this comes from/ })).toHaveCount(0);
    await expect(panel.getByText(FILE, { exact: false })).toHaveCount(0);

    // The second case's own question reads nothing from the first case.
    await ask(panel, "What do my documents say about a warrant?");
    expect(backend.lastAssistantPrompt).not.toContain(FILE);
    expect(backend.lastAssistantPrompt).not.toContain("No warrant was produced");
    await expect(panel.getByText(NOTHING_HERE)).toBeVisible({ timeout: 30_000 });

    await panel.getByLabel("Case").selectOption({ label: CASE_A });
    await expect(panel.getByText(PENDING)).toBeVisible();
    await expect(panel.getByText(ANSWER)).toHaveCount(2);
    await expect(panel.getByText(NOTHING_HERE)).toHaveCount(0);
    await panel.getByRole("button", { name: /Where this comes from/ }).last().click();
    await expect(panel.getByText(FILE, { exact: false }).first()).toBeVisible();
    expect(savedQuestions(E2E_MATTER)).toHaveLength(1);
    expect(savedQuestions(CASE_B_ID)).toHaveLength(0);
    await b.context.close();

    // 5. A second account sees none of it, in the page or through the API.
    const c = await freshBrowser(browser, viewport, {
      uid: E2E_OTHER_UID, session: E2E_OTHER_SESSION, identity: JSON.stringify({ uid: E2E_OTHER_UID, email: "other.e2e@example.test" }),
    });
    await c.page.goto("/case-workspace");
    await expect(c.page.getByRole("heading", { name: "Parent Case-Action Workspace" })).toBeVisible({ timeout: 60_000 });
    for (const text of [FILE, QUESTION_TITLE]) await expect(c.page.getByText(text)).toHaveCount(0);
    const other = await openAssistant(c.page);
    const cases = await other.getByLabel("Case").locator("option").allTextContents();
    for (const title of [CASE_A, CASE_B]) expect(cases.map(t => t.trim())).not.toContain(title);
    for (const text of ["Was a warrant shown", PENDING, "No warrant was produced"]) await expect(other.getByText(text, { exact: false })).toHaveCount(0);

    const docId = String(backend.tables.navigator_case_documents.find(d => d.filename === FILE)!.id);
    const replies = await c.page.evaluate(async ([m, d]) => {
      const auth = { Authorization: "Bearer e2e:e2e-synthetic-other", "Content-Type": "application/json" };
      const get = async (path: string, init?: RequestInit) => { const r = await fetch(path, { headers: auth, ...init }); return { path, status: r.status, body: await r.text() }; };
      return [
        await get("/api/case-assistant", { method: "POST", body: JSON.stringify({ query: "Was a warrant shown?", caseId: m, history: [] }) }),
        await get(`/api/workspace/cases/${m}/documents`),
        await get(`/api/workspace/cases/${m}/documents/${d}/text`),
        await get(`/api/workspace/cases/${m}/documents/${d}/file`),
        await get(`/api/workspace/cases/${m}/items`),
      ];
    }, [E2E_MATTER, docId] as const);
    for (const r of replies) {
      expect([403, 404], `${r.path} answered ${r.status}`).toContain(r.status);
      for (const word of [FILE, "warrant", QUESTION_TITLE]) expect(r.body, r.path).not.toContain(word);
    }
    await c.context.close();
  });
}
