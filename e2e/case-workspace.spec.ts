/**
 * Default customer document path at desktop and phone sizes. The analyzer is mocked through the real harness.
 * Originals and reports are written to browser IndexedDB and saved privately to the signed-in account, so they
 * follow the parent to other devices. Another account never sees them.
 */
import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { E2EBackend, E2E_OTHER_UID, E2E_SESSION, E2E_UID } from "./backend";

const backend = new E2EBackend();
const TEXT = "Synthetic record for testing. No warrant was produced to the Respondent.";
const FILE = "synthetic-affidavit.txt";
const TEXT_FINDING = "The affidavit says no warrant was produced to the respondent.";

for (const viewport of [{ name: "desktop", width: 1280, height: 900 }, { name: "phone", width: 390, height: 844 }]) {
  test(`${viewport.name}: analyzer files a report in the binder and the account; refresh reopens it and downloads the original`, async ({ page }) => {
    backend.reset();
    backend.tables.navigator_case_documents = [];
    const privateWrites: string[] = [];
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [`ps_session_token_${E2E_UID}`, E2E_SESSION]);
    await page.route("**/api/**", async route => {
      const req = route.request();
      const pathname = new URL(req.url()).pathname;
      if (req.method() === "POST" && /\/api\/workspace\/cases\/[^/]+\/(documents|analysis-sync|analysis-reports)$/.test(pathname)) {
        privateWrites.push(pathname);
      }
      const reply = await backend.dispatch(new Request(req.url(), {
        method: req.method(), headers: req.headers(), body: req.postData() ?? undefined,
      }));
      await route.fulfill({ status: reply.status, headers: Object.fromEntries(reply.headers), body: Buffer.from(await reply.arrayBuffer()) });
    });

    await page.goto("/case-workspace");
    await expect.poll(() => page.evaluate(uid => localStorage.getItem("CYFSA_LOCAL_CASE_SELECTED_" + uid), E2E_UID)).toBeTruthy();
    await page.evaluate(uid => new Promise<void>((resolve, reject) => {
      const req = indexedDB.open("cyfsa-case-queue", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("jobs", { keyPath: "key" });
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction("jobs", "readwrite");
        tx.objectStore("jobs").put({
          key: uid + "~old-cloud-job", kind: "attachment", status: "pending", attempts: 0, nextAttemptAt: 0,
          lastError: null, savedAt: null, createdAt: 1, owner: uid,
          caseId: localStorage.getItem("CYFSA_LOCAL_CASE_SELECTED_" + uid),
          input: { filename: "legacy-pending-copy.txt", mimeType: "text/plain", originalContent: "Synthetic legacy pending content.", extractedText: "" },
        });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
    }), E2E_UID);
    await page.goto("/document-analyzer");
    const picker = page.locator('input[type="file"][accept*=".txt"]');
    await picker.setInputFiles({
      name: FILE, mimeType: "text/plain", buffer: Buffer.from(TEXT),
    });
    // A second independent picker submission is not the same as uploading a single batch.
    const rapidSecond = viewport.name === "desktop";
    const secondName = "synthetic-second-record.txt";
    if (rapidSecond) await picker.setInputFiles({
      name: secondName, mimeType: "text/plain", buffer: Buffer.from("Synthetic second record, separate selection."),
    });
    const analyzedCount = rapidSecond ? 2 : 1;
    await expect.poll(() => backend.analyzeCalls).toBe(analyzedCount);
    await expect.poll(() => page.evaluate(async () => {
      if (!(await indexedDB.databases()).some(db => db.name === "cyfsa-local-case-workspace")) return 0;
      return await new Promise<number>((resolve, reject) => {
        const open = indexedDB.open("cyfsa-local-case-workspace", 1);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction("documents", "readonly");
          const all = tx.objectStore("documents").getAll();
          all.onsuccess = () => { resolve(all.result.filter(row => row.reports?.basic).length); db.close(); };
          all.onerror = () => { reject(all.error); db.close(); };
        };
        open.onerror = () => reject(open.error);
      });
    })).toBe(analyzedCount);

    await page.goto("/case-workspace");
    const docs = page.getByRole("region", { name: "Your saved case files" });
    const savedButtons = docs.getByRole("navigation", { name: "Saved documents" });
    const savedButton = (name: string) => savedButtons.getByRole("button", { name, exact: true });
    const selectedPanel = docs.getByRole("article");
    await expect(savedButton(FILE)).toBeVisible();
    if (rapidSecond) await expect(savedButton(secondName)).toBeVisible();
    await expect(docs.getByRole("heading", { name: "Parent Case Binder" })).toBeVisible();
    await expect(docs.getByText(/Oldest upload first/)).toBeVisible();
    const findFile = docs.getByRole("searchbox", { name: "Find a file in this binder" });
    await findFile.fill("not a matching filename");
    await expect(docs.getByText("No files match that filename.")).toBeVisible();
    await expect(savedButton(FILE)).toHaveCount(0);
    await expect(selectedPanel).toHaveCount(0);
    await findFile.fill("affidavit");
    await expect(savedButton(FILE)).toBeVisible();
    if (rapidSecond) await expect(savedButton(secondName)).toHaveCount(0);
    await page.reload();
    await expect(savedButton(FILE)).toBeVisible();
    // Switching documents shows only the selected document and its own report.
    if (rapidSecond) {
      await savedButton(secondName).click();
      await expect(savedButton(secondName)).toHaveAttribute("aria-pressed", "true");
      await expect(selectedPanel).toHaveCount(1);
      await expect(selectedPanel.getByText(secondName, { exact: true })).toBeVisible();
      await expect(selectedPanel.getByText(FILE, { exact: true })).toHaveCount(0);
    }
    await savedButton(FILE).click();
    await expect(savedButton(FILE)).toHaveAttribute("aria-pressed", "true");
    if (rapidSecond) await expect(savedButton(secondName)).toHaveAttribute("aria-pressed", "false");
    await expect(selectedPanel).toHaveCount(1);
    await expect(selectedPanel.getByText(FILE, { exact: true })).toBeVisible();
    if (rapidSecond) await expect(selectedPanel.getByText(secondName, { exact: true })).toHaveCount(0);
    const docRow = selectedPanel;
    await docRow.getByText("Quick Review", { exact: true }).click();
    await expect(docRow.getByRole("button", { name: "Download report data" })).toBeVisible();
    await expect(docRow.getByText(TEXT_FINDING)).toBeAttached();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);

    const [download] = await Promise.all([page.waitForEvent("download"), docRow.getByRole("button", { name: "Download original" }).click()]);
    expect(download.suggestedFilename()).toBe(FILE);
    expect(readFileSync(await download.path(), "utf8")).toBe(TEXT);
    // The original is saved privately to this account before another account signs in on the same browser.
    await expect.poll(() => privateWrites.some(path => path.endsWith("/documents"))).toBe(true);
    await expect.poll(() => backend.tables.navigator_case_documents.map((row: { filename: string }) => row.filename)).toContain(FILE);
    await page.evaluate(uid => localStorage.setItem("e2e_identity", JSON.stringify({ uid, email: "other.e2e@example.test" })), E2E_OTHER_UID);
    await page.reload();
    await expect(docs.getByText("No files saved for this case yet.", { exact: false })).toBeVisible();
    await expect(savedButtons.getByRole("button")).toHaveCount(0);
    await expect(selectedPanel).toHaveCount(0);
    expect(backend.analyzeCalls).toBe(analyzedCount);
  });
}
