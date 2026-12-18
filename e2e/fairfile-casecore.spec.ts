/**
 * FairFile's analyzer, Citation Firewall and case-aware chat inside Navigator, through the real UI, with FairFile's
 * three fictional files: an affidavit with several allegations, a scanned daycare letter that says an incident report
 * is enclosed (it is not uploaded), and a later case note that changes the circumstances. A fourth fictional note goes
 * to a second case to check that nothing crosses between cases.
 *
 * Each file is kept in the browser (the Parent Case Binder) and also saved privately to the parent's account under its
 * own case (#305). The case review is sent the selected Binder files, and the original opens from the browser's own
 * copy. The first four tests
 * share one browser so the Binder carries over; the last uses a separate browser for a second account.
 *
 * Only the external edges are replaced (see backend.ts): the stub sign-in, the in-memory database and file store, and
 * scripted model answers (e2e/casecore-script.ts). OCR is not run: the "scanned" letter is given as the text a scanner
 * would produce, curly quotes and ligature included. Synthetic documents only. No network, no paid call.
 */
import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { E2EBackend, E2E_OTHER_SESSION, E2E_OTHER_UID, E2E_SESSION, E2E_UID } from "./backend";
import { walkthroughAssessment, walkthroughAssistantReply } from "./casecore-script";

// The release keeps case files in the browser's Binder; case review reads them only in that build.
test.skip(process.env.VITE_CASE_ASSESSMENT_BROWSER_ENABLED !== "true", "requires Binder assessment build flag");

const backend = new E2EBackend();
const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "casecore");
const AFFIDAVIT = "riverbend-affidavit.txt";
const LETTER = "hillcrest-letter-scanned.txt";
const NOTE = "riverbend-case-note.txt";
const OTHER_NOTE = "northfield-case-note.txt";
const CASE_A = "Avery walkthrough (synthetic)";
const CASE_B = "Northfield walkthrough (synthetic)";

async function wireApi(page: Page) {
  await page.route("**/api/**", async route => {
    const req = route.request();
    const reply = await backend.dispatch(new Request(req.url(), {
      method: req.method(), headers: req.headers(), body: req.postData() ?? undefined,
    }));
    await route.fulfill({ status: reply.status, headers: Object.fromEntries(reply.headers), body: Buffer.from(await reply.arrayBuffer()) });
  });
}

async function startTab(page: Page, opts: { identity?: string; uid?: string; session?: string } = {}) {
  const uid = opts.uid ?? E2E_UID;
  const session = opts.session ?? E2E_SESSION;
  await page.addInitScript(([identity, key, value]) => {
    if (sessionStorage.getItem("e2e_seeded")) return;
    sessionStorage.setItem("e2e_seeded", "1");
    if (identity) localStorage.setItem("e2e_identity", identity);
    localStorage.setItem(key, value);
  }, [opts.identity ?? "", `ps_session_token_${uid}`, session] as const);
  await wireApi(page);
}

const caseSelect = (page: Page) => page.getByRole("combobox", { name: "Your case:" });
const matterId = (title: string) => {
  const m = backend.tables.navigator_matters.find(x => x.title === title);
  if (!m) throw new Error(`no case titled ${title}`);
  return String(m.id);
};
const serverDocs = () => backend.tables.navigator_case_documents.filter(d => !d.deleted_at);

/** Files the analyzer filed in this browser's Binder under the case, with a finished report. */
function binderFilesIn(page: Page, title: string): Promise<string[]> {
  return page.evaluate(async ([uid, caseId]) => {
    // Opening a database that does not exist yet would create it without its store, so wait for the app to create it.
    if (!(await indexedDB.databases()).some(db => db.name === "cyfsa-local-case-workspace")) return [];
    return await new Promise<string[]>((resolve, reject) => {
      const open = indexedDB.open("cyfsa-local-case-workspace", 1);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const all = db.transaction("documents", "readonly").objectStore("documents").getAll();
        all.onsuccess = () => {
          resolve(all.result.filter(r => r.owner === uid && r.caseId === caseId && r.reports?.basic).map(r => String(r.filename)).sort());
          db.close();
        };
        all.onerror = () => { reject(all.error); db.close(); };
      };
    });
  }, [E2E_UID, matterId(title)] as const);
}

async function createCase(page: Page, title: string) {
  await page.goto("/case-workspace");
  await page.getByRole("textbox", { name: "New case name" }).fill(title);
  await page.getByRole("button", { name: "New case" }).click();
  await expect(caseSelect(page).locator("option:checked")).toHaveText(title, { timeout: 30_000 });
}

/** Opens the case workspace on a case once sign-in has finished and the case's Binder files are listed. */
async function showCase(page: Page, title: string, files: string[]) {
  await page.goto("/case-workspace");
  await caseSelect(page).selectOption({ label: title });
  const saved = page.getByRole("region", { name: "Your saved case files" }).getByRole("navigation", { name: "Saved documents" });
  for (const f of files) await expect(saved.getByRole("button", { name: f, exact: true })).toBeVisible({ timeout: 30_000 });
}

async function upload(page: Page, file: string, title: string) {
  await page.goto("/document-analyzer");
  await page.locator('input[type="file"][accept*=".txt"]').setInputFiles(path.join(FIXTURES, file));
  await expect.poll(() => binderFilesIn(page, title), { timeout: 90_000 }).toContain(file);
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

async function ask(panel: Locator, question: string) {
  const before = backend.assistantCalls;
  await panel.getByLabel("Your question").fill(question);
  await panel.getByRole("button", { name: "Send" }).click();
  await expect.poll(() => backend.assistantCalls, { timeout: 30_000 }).toBe(before + 1);
}

test.describe.serial("FairFile case review and case chat in Navigator", () => {
  let context: BrowserContext;
  let page: Page;

  test.beforeAll(async ({ browser }, testInfo) => {
    backend.reset();
    backend.caseReview = true;
    backend.assessmentScript = walkthroughAssessment;
    backend.assistantScript = walkthroughAssistantReply;
    const { baseURL } = testInfo.project.use;
    // CI runs this walkthrough twice: at the project's desktop width, and with E2E_FAIRFILE_PHONE=1 at a phone's.
    const viewport = process.env.E2E_FAIRFILE_PHONE === "1" ? { width: 390, height: 844 } : testInfo.project.use.viewport;
    context = await browser.newContext({ baseURL, viewport });
    page = await context.newPage();
    await startTab(page);
  });

  test.afterAll(async () => { await context?.close(); });

  test("files the three fictional files to one case in this browser, and a fourth file to a second case", async () => {
    await createCase(page, CASE_A);
    for (const f of [AFFIDAVIT, LETTER, NOTE]) await upload(page, f, CASE_A);
    expect(await binderFilesIn(page, CASE_A)).toEqual([LETTER, AFFIDAVIT, NOTE].sort());

    await createCase(page, CASE_B);
    await upload(page, OTHER_NOTE, CASE_B);
    expect(await binderFilesIn(page, CASE_B)).toEqual([OTHER_NOTE]);
    expect(await binderFilesIn(page, CASE_A)).toHaveLength(3);
    // Each file is also saved privately to the account, under its own case and no other.
    // (The shared test server may hold documents that other specs seeded.)
    const ours = [AFFIDAVIT, LETTER, NOTE, OTHER_NOTE];
    const savedIn = (title: string) => serverDocs()
      .filter(d => ours.includes(d.filename) && d.matter_id === matterId(title)).map(d => String(d.filename)).sort();
    await expect.poll(() => savedIn(CASE_A), { timeout: 60_000 }).toEqual([LETTER, AFFIDAVIT, NOTE].sort());
    await expect.poll(() => savedIn(CASE_B), { timeout: 60_000 }).toEqual([OTHER_NOTE]);
    expect(serverDocs().filter(d => ours.includes(d.filename))).toHaveLength(4);
  });

  test("analyses the three files together, checks every citation, and opens one back to its source", async () => {
    await showCase(page, CASE_A, [AFFIDAVIT, LETTER, NOTE]);
    const panel = page.getByRole("region", { name: "Case assessment" });
    // The panel starts over once Firebase finishes signing in, which can close it again; reopen until it lists the files.
    const toggle = panel.getByRole("button", { name: "Case assessment from your documents" });
    try {
      await expect(async () => {
        if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
        await expect(panel.getByRole("checkbox", { name: AFFIDAVIT })).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 30_000 });
    } catch (error) {
      throw new Error(`The assessment panel never listed the files. It showed: ${await panel.innerText()}`, { cause: error });
    }
    for (const f of [AFFIDAVIT, LETTER, NOTE]) await expect(panel.getByRole("checkbox", { name: f })).toBeChecked();
    await expect(panel.getByRole("checkbox", { name: OTHER_NOTE })).toHaveCount(0);
    await page.getByRole("button", { name: "Generate assessment" }).click();
    const posted = page.waitForRequest(r => r.method() === "POST" && new URL(r.url()).pathname.endsWith("/assessment"));
    await page.getByRole("button", { name: "Confirm and use one credit" }).click();
    const body = (await posted).postDataJSON() as { shareBrowserText?: boolean; browserDocuments?: Array<{ name: string }> };
    expect(body.shareBrowserText).toBe(true);
    expect((body.browserDocuments ?? []).map(d => d.name).sort()).toEqual([LETTER, AFFIDAVIT, NOTE].sort());
    await expect(panel.getByRole("button", { name: "Parent view", exact: true })).toBeVisible({ timeout: 60_000 });
    expect(backend.modelCalls).toBe(1);
    expect(backend.ledger.reserved).toHaveLength(1);
    expect(backend.ledger.finalized).toHaveLength(1);
    expect(backend.ledger.released).toHaveLength(0);

    // The model was given all three files.
    const summary = panel.getByTestId("firewall-summary");
    await expect(summary).toContainText("1 moved to the paragraph that holds them");
    await expect(summary).toContainText("1 held back because the words could not be found");

    // Allegations, each with what supports it, conflicts with it, and what changed later.
    const claims = section(panel, "Claims made against you");
    await expect(claims.locator("li")).toHaveCount(4);
    const bruise = claims.locator("li").filter({ hasText: "bruise on his left arm" });
    const review = bruise.getByRole("definition");
    await expect(review.nth(0).getByRole("button", { name: `Open source: ${LETTER}, page 1, paragraph 5` })).toBeVisible();
    await expect(review.nth(1).getByRole("button", { name: `Open source: ${LETTER}, page 1, paragraph 6` })).toBeVisible();
    await expect(review.nth(2)).toHaveText("none found in these documents");
    const home = claims.locator("li").filter({ hasText: "no working smoke detector" });
    await expect(home.getByRole("definition").nth(1)).toHaveText("none found in these documents");
    await expect(home.getByRole("definition").nth(2).getByRole("button", { name: `Open source: ${NOTE}, page 1, paragraph 5` })).toBeVisible();

    // A real contradiction stays one; the move is shown as a later change, not a contradiction.
    const disagree = section(panel, "Places where documents disagree");
    await expect(disagree).toContainText("left arm");
    await expect(disagree).toContainText("Direct contradiction");
    await expect(disagree).not.toContainText("Morgan Lee");
    const later = section(panel, "Things that changed later (not a contradiction)");
    await expect(later).toContainText("Morgan Lee");
    await expect(later).toContainText("Changed circumstances");

    // The missing enclosure is flagged.
    await expect(section(panel, "Records that are missing")).toContainText("incident report dated February 20, 2026 is enclosed, but it is not among the uploaded documents");

    // The invented quotation is held back and labelled, never shown as a finding.
    const held = section(panel, "Points we could not check (not shown as findings)");
    await expect(held).toContainText("struck Sam with a belt");
    await expect(held.locator('[data-check="unverified"]')).toContainText("not found in the cited source or anywhere in the uploaded documents");
    await expect(panel.getByText("struck Sam with a belt")).toHaveCount(1);
    // The quotation cited to the wrong paragraph is corrected and says so.
    await expect(panel.locator('[data-check="relocated"]')).toContainText(`The quotation is in ${LETTER}, page 1, paragraph 6`);

    // Open a citation back to its source paragraph, then the original file from this browser's own copy, not the account's.
    await section(panel, "Records that are missing").getByRole("button", { name: `Open source: ${LETTER}, page 1, paragraph 7` }).first().click();
    const cited = panel.getByRole("dialog", { name: "Cited source" });
    await expect(cited.getByTestId("cited-paragraph")).toHaveText("Our incident report dated February 20, 2026 is enclosed with this letter.");
    const serverFiles: string[] = [];
    const watch = (r: { url(): string }) => { if (/\/documents\/[^/]+\/file$/.test(new URL(r.url()).pathname)) serverFiles.push(r.url()); };
    page.on("request", watch);
    const [original] = await Promise.all([
      page.context().waitForEvent("page"),
      cited.getByRole("button", { name: "Open original file" }).click(),
    ]);
    page.off("request", watch);
    expect(serverFiles).toEqual([]);
    await original.waitForLoadState();
    await expect(original.locator("body")).toContainText("Our incident report dated February 20, 2026 is enclosed with this letter.");
    await original.close();
    await cited.getByRole("button", { name: "Close" }).click();

    // The professional brief shows the same checks.
    await panel.getByRole("button", { name: "Professional brief", exact: true }).click();
    await expect(section(panel, "Unverified points (held back: citation could not be checked)")).toContainText("struck Sam with a belt");
  });

  test("answers across all three files, takes a follow-up and a process question, and keeps the chat after reload", async () => {
    await showCase(page, CASE_A, [AFFIDAVIT, LETTER, NOTE]);
    const panel = await openAssistant(page);
    await expect(panel.getByLabel("Case")).toHaveValue(matterId(CASE_A), { timeout: 30_000 });
    const credits = { ...backend.ledger, model: backend.modelCalls };

    await ask(panel, "What exactly is CAS alleging?");
    const first = backend.assistantPrompts.at(-1)!;
    for (const f of [AFFIDAVIT, LETTER, NOTE]) expect(first).toMatch(new RegExp(`\\[S\\d+\\] [^\\n]*— ${f.replace(/\./g, "\\.")}`));
    expect(first).not.toContain(OTHER_NOTE);
    expect(first).not.toContain("Alex Moreau");
    await expect(panel.getByText(/The affidavit alleges Sam had a bruise on his left arm/)).toBeVisible({ timeout: 30_000 });

    // Nothing is saved to the case until the parent confirms the proposed note.
    await panel.getByRole("button", { name: "Save to case" }).click();
    expect(backend.tables.navigator_case_items.filter(r => r.analysis_id === "assistant-chat")).toHaveLength(0);
    await expect(panel.getByText(/Save this to/)).toBeVisible();
    await panel.getByRole("button", { name: "Yes, save" }).click();
    await expect(panel.getByText(`Saved to ${CASE_A}.`)).toBeVisible();
    const saved = backend.tables.navigator_case_items.filter(r => r.analysis_id === "assistant-chat");
    expect(saved).toHaveLength(1);
    expect(saved[0].matter_id).toBe(matterId(CASE_A));

    await ask(panel, "And what does the daycare letter say about that?");
    expect(backend.assistantPrompts.at(-1)).toContain("What exactly is CAS alleging?");
    await ask(panel, "What happens next in the court process?");
    await expect(panel.getByText(/first court appearance/)).toBeVisible({ timeout: 30_000 });

    // The chat used no scan credit and no assessment call.
    expect(backend.ledger.reserved).toEqual(credits.reserved);
    expect(backend.ledger.finalized).toEqual(credits.finalized);
    expect(backend.modelCalls).toBe(credits.model);

    await page.keyboard.press("Escape");
    await page.reload();
    const again = await openAssistant(page);
    await expect(again.getByText("What exactly is CAS alleging?")).toBeVisible({ timeout: 30_000 });
    await expect(again.getByText(/first court appearance/)).toBeVisible();
  });

  test("an answer still pending when the parent switches cases stays in its own case", async () => {
    await showCase(page, CASE_A, [AFFIDAVIT, LETTER, NOTE]);
    const panel = await openAssistant(page);
    await expect(panel.getByLabel("Case")).toHaveValue(matterId(CASE_A), { timeout: 30_000 });

    const drinking = /family friend's report about drinking/;
    const QUESTION = "What does the affidavit say about drinking alcohol?";
    // Case A's conversation already holds the previous test's questions, so count what is there first.
    const answersBefore = await panel.getByText(drinking).count();
    const release = backend.holdAssistant();
    await ask(panel, QUESTION);
    await panel.getByLabel("Case").selectOption({ label: CASE_B });
    await expect(panel.getByText(QUESTION)).toHaveCount(0);
    release();
    await expect.poll(() => backend.assistantPrompts.length).toBeGreaterThan(0);
    await page.waitForTimeout(1500);
    await expect(panel.getByText(drinking)).toHaveCount(0);

    // Case B's own question reads only Case B's file, though this browser analysed Case A's files too.
    const sent = page.waitForRequest(r => new URL(r.url()).pathname === "/api/case-assistant");
    await ask(panel, "What does my case note say?");
    const deviceFiles = ((await sent).postDataJSON()?.documents ?? []).map((d: { name: string }) => d.name);
    console.log(`Device files sent with the Case B question: ${JSON.stringify(deviceFiles)}`);
    const prompt = backend.assistantPrompts.at(-1)!;
    expect(prompt).toContain(OTHER_NOTE);
    for (const f of [AFFIDAVIT, LETTER, NOTE]) expect(prompt).not.toContain(f);
    for (const word of ["Avery", "Hillcrest", "Riverbend", "Morgan Lee"]) expect(prompt).not.toContain(word);
    await expect(panel.getByText(/A case note describes an access visit/)).toBeVisible({ timeout: 30_000 });

    await panel.getByLabel("Case").selectOption({ label: CASE_A });
    await expect(panel.getByText(QUESTION)).toBeVisible();
    await expect(panel.getByText(drinking)).toHaveCount(answersBefore + 1);
    await expect(panel.getByText(/A case note describes an access visit/)).toHaveCount(0);
  });

  test("a second account sees only its own cases", async ({ page }) => {
    await startTab(page, { uid: E2E_OTHER_UID, session: E2E_OTHER_SESSION, identity: JSON.stringify({ uid: E2E_OTHER_UID, email: "other.e2e@example.test" }) });
    await page.goto("/case-workspace");
    await expect(page.getByRole("heading", { name: "Parent Case-Action Workspace" })).toBeVisible({ timeout: 60_000 });
    for (const title of [CASE_A, CASE_B]) await expect(page.getByText(title)).toHaveCount(0);
    const panel = await openAssistant(page);
    for (const title of [CASE_A, CASE_B]) await expect(panel.locator("option", { hasText: title })).toHaveCount(0);

    const id = matterId(CASE_A);
    const r = await page.evaluate(async ([m]) => {
      const auth = { Authorization: "Bearer e2e:e2e-synthetic-other", "Content-Type": "application/json" };
      const chat = await fetch("/api/case-assistant", { method: "POST", headers: auth, body: JSON.stringify({ query: "What is CAS alleging?", caseId: m, history: [] }) });
      const assessment = await fetch(`/api/workspace/cases/${m}/assessment`, { headers: auth });
      return { chat: { status: chat.status, body: await chat.text() }, assessment: { status: assessment.status, body: await assessment.text() } };
    }, [id]);
    for (const x of [r.chat, r.assessment]) {
      expect([403, 404]).toContain(x.status);
      for (const word of ["Avery", "Hillcrest", "bruise"]) expect(x.body).not.toContain(word);
    }
  });
});
