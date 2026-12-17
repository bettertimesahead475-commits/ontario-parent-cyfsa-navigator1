import { expect, test } from "@playwright/test";
import { E2EBackend, E2E_SESSION, E2E_UID } from "./backend";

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
  const binder = page.getByRole("region", { name: "Your saved case files" });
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
  // Both originals are also saved privately to the parent's account, so they follow the parent to other devices.
  await expect.poll(() => cloudDocuments.filter(path => path.endsWith("/documents")).length).toBeGreaterThan(0);
  await expect.poll(() => [...new Set(backend.tables.navigator_case_documents.map((row: { filename: string }) => row.filename))].sort()).toEqual([...filenames].sort());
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
