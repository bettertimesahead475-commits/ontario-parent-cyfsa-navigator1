import { expect, test } from "@playwright/test";
import { E2EBackend, E2E_MATTER, E2E_SESSION, E2E_UID } from "./backend";
import { canonicalDocumentId, freeDemoKey, freeFinalReportKey } from "../functions/api/_free-trial";

test.skip(process.env.VITE_CASE_ASSESSMENT_BROWSER_ENABLED !== "true", "requires Binder assessment build flag");

test("two Analyzer files reach the Binder and one cited Final Case Assessment, without double charging on retry", async ({ page }) => {
  const backend = new E2EBackend();
  backend.tables.navigator_case_documents = [];
  const pushed: Array<{ shareBrowserText: unknown; browserDocuments: Array<{ name: string; text: string }> }> = [];
  const cloudDocuments: string[] = [];
  let dropFirst = true;
  const filenames = ["synthetic-binder-a.txt", "synthetic-binder-b.txt"];
  const texts = [
    "Fictional affidavit: The parent missed the scheduled visits in March.",
    "Fictional log: The parent attended the scheduled visits in March.",
  ];
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [`ps_session_token_${E2E_UID}`, E2E_SESSION]);
  await page.route("**/api/**", async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const assess = req.method() === "POST" && path.endsWith("/assessment");
    if (assess) pushed.push(req.postDataJSON());
    if (req.method() === "POST" && /\/(documents|analysis-sync|analysis-reports)$/.test(path)) cloudDocuments.push(path);
    const reply = await backend.dispatch(new Request(req.url(), {
      method: req.method(), headers: req.headers(), body: req.postData() ?? undefined,
    }));
    if (assess && dropFirst && reply.ok) { dropFirst = false; return route.abort("connectionreset"); }
    await route.fulfill({ status: reply.status, headers: Object.fromEntries(reply.headers), body: Buffer.from(await reply.arrayBuffer()) });
  });
  await page.goto("/case-workspace");
  await expect.poll(() => page.evaluate(uid => localStorage.getItem("CYFSA_LOCAL_CASE_SELECTED_" + uid), E2E_UID)).toBeTruthy();
  await page.goto("/document-analyzer");
  const picker = page.locator('input[type="file"][accept*=".txt"]');
  for (let i = 0; i < filenames.length; i++) {
    await picker.setInputFiles({ name: filenames[i], mimeType: "text/plain", buffer: Buffer.from(texts[i]) });
  }
  await expect.poll(() => backend.analyzeCalls).toBe(2);
  await expect.poll(() => page.evaluate(async () => {
    if (!(await indexedDB.databases()).some(db => db.name === "cyfsa-local-case-workspace")) return 0;
    return await new Promise<number>((resolve, reject) => {
      const open = indexedDB.open("cyfsa-local-case-workspace", 1);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const req = db.transaction("documents").objectStore("documents").getAll();
        req.onsuccess = () => { resolve(req.result.filter(r => r.reports?.basic).length); db.close(); };
        req.onerror = () => reject(req.error);
      };
    });
  })).toBe(2);
  await page.goto("/case-workspace");
  const binder = page.getByRole("region", { name: "Files saved in this browser" });
  const panel = page.getByRole("region", { name: "Case assessment" });
  const savedDocuments = binder.getByRole("navigation", { name: "Saved documents" });
  for (const filename of filenames) await expect(savedDocuments.getByRole("button", { name: filename, exact: true })).toBeVisible();
  async function open() {
    await panel.getByRole("button", { name: "Case assessment from your documents" }).click();
    for (const filename of filenames) await expect(panel.getByRole("checkbox", { name: filename })).toBeChecked();
  }
  async function confirm() {
    await panel.getByRole("button", { name: "Generate assessment" }).click();
    await expect(panel.getByText(/names and extracted text of the 2 selected files/)).toBeVisible();
    await panel.getByRole("button", { name: "Confirm and use one credit" }).click();
  }
  await open();
  expect(backend.modelCalls).toBe(0);
  await confirm();
  await expect(panel.getByRole("alert")).toBeVisible();
  await confirm();
  await expect(panel.getByText("The fictional accounts disagree about the March visit.")).toBeVisible();
  for (const filename of filenames) await expect(panel.getByText(new RegExp(filename + ", page"))).toBeVisible();
  expect(pushed).toHaveLength(2);
  for (const post of pushed) {
    expect(post.shareBrowserText).toBe(true);
    expect(post.browserDocuments).toHaveLength(2);
    for (let i = 0; i < filenames.length; i++) {
      expect(post.browserDocuments).toContainEqual({ name: filenames[i], text: expect.stringContaining(texts[i]) });
    }
  }
  expect(cloudDocuments).toEqual([]);
  expect(backend.modelCalls).toBe(1);
  expect(backend.ledger.reserved).toHaveLength(1);
  expect(backend.ledger.finalized).toHaveLength(1);
  // Expiring the server copy still leaves the customer's saved copy in the original browser.
  for (const key of backend.objects.keys()) if (key.startsWith("caseassess_")) backend.objects.delete(key);
  await page.reload();
  await open();
  await expect(panel.getByText("The fictional accounts disagree about the March visit.")).toBeVisible();
  expect(backend.ledger.reserved).toHaveLength(1);
});

test("an existing customer's saved Binder document gets the free Final Report once, with retries, duplicates and a missing source handled", async ({ page }) => {
  const backend = new E2EBackend();
  backend.paidUids.clear();
  backend.tables.navigator_case_documents = [];
  const email = `${E2E_UID}@example.test`;
  const demoText = "[Page 1]\nFictional affidavit for the demonstration.\n\nNo warrant was produced to the respondent.\n";
  backend.freeBook(await freeDemoKey(email)).set(`doc_${await canonicalDocumentId(demoText)}`, { status: "consumed", id: "seeded" });
  const pushed: Array<{ browserDocuments: Array<{ name: string; text: string }> }> = [];
  const responses: number[] = [];
  let dropFirst = true;
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [`ps_session_token_${E2E_UID}`, E2E_SESSION]);
  await page.route("**/api/**", async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const assess = req.method() === "POST" && path.endsWith("/assessment");
    if (assess) pushed.push(req.postDataJSON());
    const reply = await backend.dispatch(new Request(req.url(), { method: req.method(), headers: req.headers(), body: req.postData() ?? undefined }));
    if (assess) responses.push(reply.status);
    if (assess && dropFirst && reply.ok) { dropFirst = false; return route.abort("connectionreset"); }
    await route.fulfill({ status: reply.status, headers: Object.fromEntries(reply.headers), body: Buffer.from(await reply.arrayBuffer()) });
  });
  await page.goto("/case-workspace");
  await expect.poll(() => page.evaluate(uid => localStorage.getItem("CYFSA_LOCAL_CASE_SELECTED_" + uid), E2E_UID)).toBeTruthy();
  // Saved earlier by the Analyzer: the demonstration document, a second save of the same text, and a report whose text is missing.
  const report = { fileSummary: "Fictional saved Quick Review.", redFlags: [], chronology: [], missingEvidence: [], whatToVerify: [] };
  const saved = [
    { documentId: "demo", filename: "synthetic-demo.txt", extractedText: demoText, reports: { basic: report, deep: report } },
    { documentId: "demo-copy", filename: "synthetic-demo (copy).txt", extractedText: demoText.replace("\n\n", "\n"), reports: { basic: report } },
    { documentId: "notes", filename: "synthetic-notes.pdf", extractedText: "", reports: { basic: report } },
  ].map((r, i) => ({
    ...r, owner: E2E_UID, caseId: E2E_MATTER, key: JSON.stringify([E2E_UID, E2E_MATTER, r.documentId]), mimeType: "text/plain",
    originalContent: null, uploadedAt: `2026-11-0${i + 1}T00:00:00.000Z`, savedAt: `2026-11-0${i + 1}T00:00:00.000Z`,
  }));
  await page.evaluate(records => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open("cyfsa-local-case-workspace", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("documents", { keyPath: "key" }).createIndex("owner", "owner");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction("documents", "readwrite");
      for (const r of records) tx.objectStore("documents").put(r);
      tx.oncomplete = () => { open.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
  }), saved);
  await page.reload();
  const panel = page.getByRole("region", { name: "Case assessment" });
  await panel.getByRole("button", { name: "Case assessment from your documents" }).click();
  await expect(panel.getByTestId("missing-source")).toContainText("“synthetic-notes.pdf” has a saved analysis, but the report also needs its text");
  await expect(panel.getByText("Included once (same text): synthetic-demo (copy).txt matches synthetic-demo.txt.")).toBeVisible();

  async function confirm(files: number) {
    await panel.getByRole("button", { name: "Generate assessment" }).click();
    await expect(panel.getByText(new RegExp(`names and extracted text of the ${files} selected files`))).toBeVisible();
    await panel.getByRole("button", { name: "Confirm and use one credit" }).click();
  }
  // The response to the first request is lost; the retry gets the same report and the free Final Report is used once.
  await confirm(1);
  await expect(panel.getByRole("alert")).toBeVisible();
  await confirm(1);
  await expect(panel.getByText("No warrant is shown in the record.")).toBeVisible();
  expect(pushed.map(p => p.browserDocuments.map(d => d.name))).toEqual([["synthetic-demo.txt"], ["synthetic-demo.txt"]]);
  expect(responses).toEqual([200, 200]);
  expect(backend.modelCalls).toBe(1);
  expect([backend.analyzeCalls, backend.deepCalls]).toEqual([0, 0]);
  expect(backend.ledger).toEqual({ reserved: [], finalized: [], released: [] });
  expect([...backend.freeBook(await freeFinalReportKey(email)).values()].map(r => r.status)).toEqual(["consumed"]);

  // Attaching the missing text keeps the saved analysis and stays in this browser; a report on two documents still needs a plan.
  await panel.getByLabel("Attach text for synthetic-notes.pdf").setInputFiles({ name: "synthetic-notes.txt", mimeType: "text/plain", buffer: Buffer.from("Fictional notes: the worker visited on March 2.") });
  await expect(panel.getByRole("checkbox", { name: "synthetic-notes.pdf" })).toBeChecked();
  await expect(panel.getByTestId("missing-source")).toHaveCount(0);
  await confirm(2);
  await expect(panel.getByRole("alert")).toContainText("An assessment of several documents needs a plan");
  expect(responses.at(-1)).toBe(403);
  expect(backend.modelCalls).toBe(1);
  expect([...backend.freeBook(await freeFinalReportKey(email)).values()].map(r => r.status)).toEqual(["consumed"]);
  const kept = await page.evaluate(() => new Promise<Array<{ filename: string; hasText: boolean; reports: string[] }>>((resolve, reject) => {
    const open = indexedDB.open("cyfsa-local-case-workspace", 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const req = open.result.transaction("documents").objectStore("documents").getAll();
      req.onsuccess = () => { resolve(req.result.map(r => ({ filename: r.filename, hasText: !!r.extractedText, reports: Object.keys(r.reports) }))); open.result.close(); };
      req.onerror = () => reject(req.error);
    };
  }));
  expect(kept.sort((a, b) => a.filename.localeCompare(b.filename))).toEqual([
    { filename: "synthetic-demo (copy).txt", hasText: true, reports: ["basic"] },
    { filename: "synthetic-demo.txt", hasText: true, reports: ["basic", "deep"] },
    { filename: "synthetic-notes.pdf", hasText: true, reports: ["basic"] },
  ]);
});
