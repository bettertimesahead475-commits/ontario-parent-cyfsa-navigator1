/**
 * Deterministic offline session-recovery browser regressions (synthetic users, mocked provider/queue only).
 * Covers:
 *  1. Refresh during a pending queued analysis + network interruption + reconnect + report selection + no duplicate POST/charge
 *  2. Expired sign-in (401 SIGN_IN_REQUIRED) during pending analysis + cross-account shared-browser isolation + re-sign-in recovery
 *  3. Reopening a completed two-document Final Report after network drop, sign-out/re-sign-in, and reload + cross-account isolation
 */
import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { E2EBackend, E2E_OTHER_SESSION, E2E_OTHER_UID, E2E_SESSION, E2E_UID } from "./backend";

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const AFFIDAVIT = path.join(FIXTURES, "synthetic-affidavit.txt");
const SECOND = path.join(FIXTURES, "synthetic-second-record.txt");

test.beforeEach(async ({ baseURL, context }) => {
  const origin = new URL(baseURL!).origin;
  await context.route("**/*", route => new URL(route.request().url()).origin === origin
    ? route.continue()
    : route.abort("blockedbyclient"));
});

function syntheticReport(title: string, summary: string, quote: string) {
  return {
    documentTitle: title,
    fileSummary: summary,
    redFlags: [
      {
        title: `${title} review point`,
        explanation: summary,
        quote,
        location: "Page 1, paragraph 1",
        severity: "High",
        sourceReference: "CYFSA s. 74",
      },
    ],
    chronology: [{ date: "2026-03-04", event: summary, source: `${title}, Page 1` }],
    missingEvidence: [],
    whatToVerify: [],
  };
}

function fulfillJson(route: Route, status: number, body: unknown) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

function fulfillQueued(route: Route, jobId: string) {
  return fulfillJson(route, 202, { jobId, status: "queued", pollUrl: `/api/analyze/job/${jobId}` });
}

async function dispatchBackend(route: Route, backend: E2EBackend) {
  const req = route.request();
  const reply = await backend.dispatch(new Request(req.url(), {
    method: req.method(), headers: req.headers(), body: req.postData() ?? undefined,
  }));
  await route.fulfill({
    status: reply.status,
    headers: Object.fromEntries(reply.headers),
    body: Buffer.from(await reply.arrayBuffer()),
  });
}

async function seedOwner(page: Page, opts: { legacyWorkspace?: boolean; uid?: string; session?: string } = {}) {
  const uid = opts.uid ?? E2E_UID;
  const session = opts.session ?? E2E_SESSION;
  await page.addInitScript(([legacy, key, value, id]) => {
    if (sessionStorage.getItem("e2e_recovery_seeded")) return;
    sessionStorage.setItem("e2e_recovery_seeded", "1");
    if (legacy) localStorage.setItem("e2e_legacy_workspace_fixture", "1");
    localStorage.setItem("e2e_identity", JSON.stringify({ uid: id, email: `${id}@example.test` }));
    localStorage.setItem(key, value);
  }, [opts.legacyWorkspace === true, `ps_session_token_${uid}`, session, uid] as const);
}

async function switchIdentity(page: Page, uid: string, email: string, session?: string) {
  await page.evaluate(([nextUid, nextEmail, nextSession]) => {
    localStorage.setItem("e2e_identity", JSON.stringify({ uid: nextUid, email: nextEmail }));
    if (nextSession) localStorage.setItem(`ps_session_token_${nextUid}`, nextSession);
  }, [uid, email, session ?? ""] as const);
}

async function tabTo(page: Page, target: Locator) {
  for (let i = 0; i < 100; i++) {
    await page.keyboard.press("Tab");
    if (await target.evaluate(element => element === document.activeElement)) return;
  }
  await expect(target).toBeFocused();
}

for (const mobile of [false, true]) {
  test.describe(mobile ? "mobile touch recovery controls" : "desktop keyboard recovery controls", () => {
    if (mobile) test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

    test("opens the empty cabinet picker, exposes progress, signs in, and submits one rapid Retry", async ({ context, page }) => {
      const backend = new E2EBackend();
      const posts: string[] = [];
      const reservations: string[] = [];
      let phase: "loading-unknown" | "loading-known" | "expired" | "recovered" | "terminal" = "loading-unknown";
      let releaseRetry!: () => void;
      const holdRetry = new Promise<void>(resolve => { releaseRetry = resolve; });
      const summary = "Synthetic report recovered without a second analysis.";
      const retrySummary = "Synthetic report completed after one retry.";
      const report = syntheticReport("synthetic-affidavit.txt", summary, "The worker stated they attended on March 4, 2026.");
      const shot = async (targetPage: Page, state: string, target: Locator) => {
        const folder = process.env.E2E_A11Y_SCREENSHOT_DIR;
        if (!folder) return;
        await target.scrollIntoViewIfNeeded();
        await targetPage.screenshot({ path: path.join(folder, `a11y-fix-${mobile ? "mobile" : "desktop"}-${state}.png`), animations: "disabled" });
      };
      const activate = async (targetPage: Page, target: Locator, key = "Enter") => {
        if (mobile) await target.tap();
        else {
          await tabTo(targetPage, target);
          await targetPage.keyboard.press(key);
        }
      };

      await context.route("**/api/**", async route => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.pathname === "/api/analyze" && req.method() === "POST") {
          const id = String(req.postDataJSON().analysisId || req.headers()["x-analysis-id"] || "");
          posts.push(id);
          if (phase !== "terminal") {
            reservations.push(id);
            return fulfillQueued(route, id);
          }
          if (posts.length === 2) return fulfillJson(route, 422, {
            code: "ANALYSIS_REFUSED", error: "Synthetic terminal analysis failure.", retryable: false,
          });
          reservations.push(id);
          await holdRetry;
          return fulfillJson(route, 200, { ...report, fileSummary: retrySummary });
        }
        if (url.pathname.startsWith("/api/analyze/job/")) {
          const jobId = decodeURIComponent(url.pathname.split("/").pop()!);
          expect(jobId).toBe(posts[0]);
          if (phase === "expired") return fulfillJson(route, 401, { code: "SIGN_IN_REQUIRED" });
          if (phase === "recovered") return fulfillJson(route, 200, { jobId, status: "completed", report });
          if (phase === "loading-unknown") {
            return fulfillJson(route, 200, { jobId, status: "queued", message: "Waiting for analyzer worker." });
          }
          return fulfillJson(route, 200, { jobId, status: "queued", percent: 20, message: "Analyzer worker has started." });
        }
        return dispatchBackend(route, backend);
      });

      await seedOwner(page);
      await page.goto("/document-analyzer");
      await expect(page.getByRole("heading", { name: "No Files Uploaded Yet" })).toBeVisible();
      const upload = page.getByRole("button", { name: "Click to select multiple casework files or audio logs" });
      await expect(upload).toHaveAccessibleDescription(/Supports PDF/);
      if (!mobile) await tabTo(page, upload);
      await shot(page, "empty", upload);
      const chooser = page.waitForEvent("filechooser");
      if (mobile) await upload.tap();
      else await page.keyboard.press("Space");
      await (await chooser).setFiles(AFFIDAVIT);

      const progress = page.getByRole("progressbar", { name: "Analysis progress" });
      await expect(page.getByRole("status").filter({ hasText: "Waiting for analyzer worker." })).toBeVisible();
      await expect(progress).toHaveAttribute("aria-valuemin", "0");
      await expect(progress).toHaveAttribute("aria-valuemax", "100");
      await expect(progress).not.toHaveAttribute("aria-valuenow");
      await expect(progress).not.toHaveAttribute("style", /width:/);
      await shot(page, "loading-indeterminate", progress);
      phase = "loading-known";
      await expect(page.getByRole("status").filter({ hasText: "Analyzer worker has started." })).toBeVisible();
      await expect(progress).toHaveAttribute("aria-valuenow", "20");
      await expect(progress).toHaveAttribute("style", /width:\s*20%/);
      await shot(page, "loading", progress);

      phase = "expired";
      const signIn = (tab: Page) => tab.getByRole("button", { name: "Sign in to continue", exact: true });
      const retry = page.getByRole("button", { name: "Retry Analysis", exact: true });
      await expect(signIn(page)).toBeVisible();
      await expect(retry).toHaveCount(0);
      await shot(page, "expired-sign-in", signIn(page));

      const otherTab = mobile ? undefined : await context.newPage();
      if (otherTab) {
        await otherTab.goto("/document-analyzer");
        await expect(signIn(otherTab)).toBeVisible();
        await expect(otherTab.getByRole("button", { name: "Retry Analysis" })).toHaveCount(0);
      }
      phase = "recovered";
      await activate(page, signIn(page));
      await expect(page.getByText(summary).first()).toBeVisible();
      if (otherTab) {
        await activate(otherTab, signIn(otherTab));
        await expect(otherTab.getByText(summary).first()).toBeVisible();
      }
      expect(posts).toHaveLength(1);
      expect(reservations).toEqual(posts);

      phase = "terminal";
      await page.locator('input[type="file"][accept*=".txt"]').setInputFiles(SECOND);
      await expect(page.getByRole("alert").filter({ hasText: "Synthetic terminal analysis failure." })).toBeVisible();
      await expect(retry.first()).toBeVisible();
      await shot(page, "retry", retry.first());
      // Hold the accepted response in flight while both Retry controls receive rapid activation.
      await retry.evaluateAll(buttons => {
        for (const button of [...buttons, ...buttons]) (button as HTMLButtonElement).click();
      });
      await expect.poll(() => posts.length).toBe(3);
      await expect(retry).toHaveCount(0);
      expect(posts.slice(1)).toEqual([posts[1], posts[1]]);
      expect(reservations).toEqual([posts[0], posts[1]]);
      releaseRetry();
      await expect(page.getByText(retrySummary).first()).toBeVisible();
      if (otherTab) {
        await expect(otherTab.getByText(summary).first()).toBeVisible();
        await expect(otherTab.getByText(retrySummary)).toHaveCount(0);
      }
      expect(posts).toHaveLength(3);
      expect(reservations).toHaveLength(2);
    });
  });
}

test("refresh during pending analysis recovers across a network interruption with correct report selection and no duplicate POST", async ({ page }) => {
  const backend = new E2EBackend();
  const analyzePosts: Array<{ analysisId: string; text: string }> = [];
  const jobPolls: Array<{ jobId: string; auth: string }> = [];
  let queuedJobId = "";
  let pollAttempt = 0;

  const doc1Report = syntheticReport(
    "synthetic-affidavit.txt",
    "First document summary: affidavit review completed.",
    "No warrant was produced to the Respondent."
  );
  const doc2Report = syntheticReport(
    "synthetic-second-record.txt",
    "Second document summary: March 4 warrant record recovered after reload.",
    "A warrant was produced to the Respondent on March 4."
  );

  await seedOwner(page);
  await page.route("**/api/**", async route => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;

    if (pathname === "/api/analyze" && req.method() === "POST") {
      const body = req.postDataJSON() as Record<string, any>;
      const analysisId = String(body.analysisId || req.headers()["x-analysis-id"] || "");
      const text = String(body.textContent || "");
      analyzePosts.push({ analysisId, text });
      if (text.includes("March 4")) {
        queuedJobId = analysisId;
        return fulfillQueued(route, analysisId);
      }
      return fulfillJson(route, 200, doc1Report);
    }

    const jobMatch = /^\/api\/analyze\/job\/([^/]+)$/.exec(pathname);
    if (jobMatch && req.method() === "GET") {
      const jobId = decodeURIComponent(jobMatch[1]);
      jobPolls.push({ jobId, auth: req.headers()["authorization"] || "" });
      pollAttempt++;
      if (pollAttempt === 1) return fulfillJson(route, 200, { jobId, status: "queued", percent: 20, message: "Waiting for analyzer worker." });
      if (pollAttempt === 2) return route.abort("failed");
      if (pollAttempt === 3) return fulfillJson(route, 503, { code: "JOB_STATUS_UNAVAILABLE", error: "Temporary outage", retryable: true });
      return fulfillJson(route, 200, { jobId, status: "completed", percent: 100, report: doc2Report });
    }

    await dispatchBackend(route, backend);
  });

  await page.goto("/document-analyzer");
  const picker = page.locator('input[type="file"][accept*=".txt"]');

  await picker.setInputFiles(AFFIDAVIT);
  await expect(page.getByText("First document summary: affidavit review completed.").first()).toBeVisible({ timeout: 30_000 });
  expect(analyzePosts).toHaveLength(1);

  await picker.setInputFiles(SECOND);
  await expect.poll(() => queuedJobId, { timeout: 30_000 }).not.toBe("");
  await expect.poll(() => jobPolls.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);

  await page.getByText("synthetic-affidavit.txt", { exact: true }).first().click();
  await page.reload();

  await expect(page.getByText("Second document summary: March 4 warrant record recovered after reload.").first()).toBeVisible({ timeout: 45_000 });
  await expect(page.getByRole("heading", { level: 3, name: "synthetic-second-record.txt" })).toBeVisible();
  await expect(page.locator("#report-overview-card").getByRole("heading", { level: 4, name: "synthetic-second-record.txt" })).toBeVisible();

  expect(analyzePosts).toHaveLength(2);
  expect(analyzePosts.filter(p => p.analysisId === queuedJobId)).toHaveLength(1);
  expect(jobPolls.length).toBeGreaterThanOrEqual(4);
  expect(jobPolls.every(p => p.jobId === queuedJobId)).toBe(true);

  await page.getByText("synthetic-affidavit.txt", { exact: true }).first().click();
  await expect(page.getByText("First document summary: affidavit review completed.").first()).toBeVisible({ timeout: 15_000 });
});

test("expired sign-in preserves pending job, isolates another account on the same browser, and recovers after re-sign-in without duplicate POST", async ({ page }) => {
  const backend = new E2EBackend();
  const analyzePosts: string[] = [];
  const jobPolls: Array<{ jobId: string; auth: string }> = [];
  let queuedJobId = "";
  let authExpired = true;

  const ownerReport = syntheticReport(
    "synthetic-affidavit.txt",
    "Recovered after expired sign-in without a second charge.",
    "No warrant was produced to the Respondent."
  );

  await seedOwner(page);
  await page.route("**/api/**", async route => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;

    if (pathname === "/api/analyze" && req.method() === "POST") {
      const body = req.postDataJSON() as Record<string, any>;
      queuedJobId = String(body.analysisId || req.headers()["x-analysis-id"] || "");
      analyzePosts.push(queuedJobId);
      return fulfillQueued(route, queuedJobId);
    }

    const jobMatch = /^\/api\/analyze\/job\/([^/]+)$/.exec(pathname);
    if (jobMatch && req.method() === "GET") {
      const jobId = decodeURIComponent(jobMatch[1]);
      const auth = req.headers()["authorization"] || "";
      jobPolls.push({ jobId, auth });
      if (auth !== `Bearer e2e:${E2E_UID}`) {
        return fulfillJson(route, 403, { code: "FORBIDDEN", error: "Access denied. You cannot access another user's analysis job." });
      }
      if (authExpired) {
        return fulfillJson(route, 401, { code: "SIGN_IN_REQUIRED", error: "Please sign in again to see this analysis." });
      }
      return fulfillJson(route, 200, { jobId, status: "completed", percent: 100, report: ownerReport });
    }

    await dispatchBackend(route, backend);
  });

  await page.goto("/document-analyzer");
  await page.locator('input[type="file"][accept*=".txt"]').setInputFiles(AFFIDAVIT);

  await expect(page.getByRole("button", { name: "Sign in to continue" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/Your analysis is saved and was not started again/)).toBeVisible();
  expect(analyzePosts).toHaveLength(1);
  expect(queuedJobId).toBeTruthy();

  await switchIdentity(page, E2E_OTHER_UID, "other.e2e@example.test", E2E_OTHER_SESSION);
  await page.reload();

  await expect(page.getByRole("heading", { name: /Ontario Child Welfare File Organizer/ })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("synthetic-affidavit.txt")).toHaveCount(0);
  await expect(page.getByText(/Access denied/)).toHaveCount(0);
  expect(jobPolls.some(p => p.auth === `Bearer e2e:${E2E_OTHER_UID}`)).toBe(false);
  const ownerJobStillStored = await page.evaluate(uid => localStorage.getItem(`OPA_ACTIVE_ANALYZER_JOB_ID_${uid}`), E2E_UID);
  expect(ownerJobStillStored).toBe(queuedJobId);

  authExpired = false;
  await switchIdentity(page, E2E_UID, "owner.e2e@example.test");
  await page.reload();

  await expect(page.getByText("Recovered after expired sign-in without a second charge.").first()).toBeVisible({ timeout: 30_000 });
  expect(analyzePosts).toHaveLength(1);
});

test("completed two-document Final Report reopens after network drop and re-sign-in without duplicate credit charge or cross-account leak", async ({ page }) => {
  const backend = new E2EBackend();
  const CASE_TITLE = "Synthetic Recovery Two-Doc Case";
  let dropFirstAssessmentResponse = true;

  await seedOwner(page, { legacyWorkspace: true });
  await page.route("**/api/**", async route => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;
    if (req.method() === "POST" && pathname.endsWith("/assessment") && dropFirstAssessmentResponse) {
      const reply = await backend.dispatch(new Request(req.url(), {
        method: req.method(), headers: req.headers(), body: req.postData() ?? undefined,
      }));
      if (reply.ok) {
        dropFirstAssessmentResponse = false;
        return route.abort("connectionreset");
      }
      return route.fulfill({ status: reply.status, headers: Object.fromEntries(reply.headers), body: Buffer.from(await reply.arrayBuffer()) });
    }
    await dispatchBackend(route, backend);
  });

  await page.goto("/case-workspace");
  await page.getByRole("textbox", { name: "New case name" }).fill(CASE_TITLE);
  await page.getByRole("button", { name: "New case" }).click();
  const caseSelect = page.getByRole("combobox", { name: "Your case:" });
  await expect(caseSelect.locator("option:checked")).toHaveText(CASE_TITLE, { timeout: 30_000 });
  const matter = backend.tables.navigator_matters.find(m => m.title === CASE_TITLE);
  expect(matter).toBeTruthy();

  await page.goto("/document-analyzer");
  const picker = page.locator('input[type="file"][accept*=".txt"]');
  await picker.setInputFiles(AFFIDAVIT);
  await expect.poll(() => backend.tables.navigator_case_documents.filter(d => d.matter_id === matter!.id).length, { timeout: 60_000 }).toBe(1);
  await picker.setInputFiles(SECOND);
  await expect.poll(() => backend.tables.navigator_case_documents.filter(d => d.matter_id === matter!.id).length, { timeout: 60_000 }).toBe(2);

  await page.goto("/case-workspace");
  await caseSelect.selectOption({ label: CASE_TITLE });
  const panel = page.getByRole("region", { name: "Case assessment" });
  await page.getByRole("button", { name: "Case assessment from your documents" }).click();
  await panel.getByRole("button", { name: "Generate assessment" }).click();
  await panel.getByRole("button", { name: "Confirm and use one credit" }).click();
  await expect(panel.getByRole("alert")).toBeVisible({ timeout: 30_000 });

  await panel.getByRole("button", { name: "Generate assessment" }).click();
  await panel.getByRole("button", { name: "Confirm and use one credit" }).click();
  await expect(panel.getByRole("button", { name: "Parent view", exact: true })).toBeVisible({ timeout: 30_000 });
  expect(backend.modelCalls).toBe(1);
  expect(backend.ledger.reserved).toHaveLength(1);
  expect(backend.ledger.finalized).toHaveLength(1);

  await page.getByRole("button", { name: "Sign Out" }).click();
  await page.goto("/case-workspace");
  await expect(page.getByText("Sign in to continue")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await caseSelect.selectOption({ label: CASE_TITLE });
  await page.getByRole("button", { name: "Case assessment from your documents" }).click();
  await expect(panel.getByRole("button", { name: "Parent view", exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByText("Produce the signed warrant and the date it was served on the Respondent")).toBeVisible();
  await panel.getByRole("button", { name: "Professional brief", exact: true }).click();
  await expect(panel.locator("blockquote").first()).toContainText("No warrant was produced");
  expect(backend.modelCalls).toBe(1);
  expect(backend.ledger.reserved).toHaveLength(1);
  expect(backend.ledger.finalized).toHaveLength(1);

  await switchIdentity(page, E2E_OTHER_UID, "other.e2e@example.test", E2E_OTHER_SESSION);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Parent Case-Action Workspace" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(CASE_TITLE)).toHaveCount(0);

  const otherFetch = await page.evaluate(async ([m]) => {
    const headers = { Authorization: "Bearer e2e:e2e-synthetic-other" };
    const get = async (p: string) => { const r = await fetch(p, { headers }); return { status: r.status, body: await r.text() }; };
    return {
      docs: await get(`/api/workspace/cases/${m}/documents`),
      items: await get(`/api/workspace/cases/${m}/items`),
      assessment: await get(`/api/workspace/cases/${m}/assessment`),
    };
  }, [matter!.id]);
  for (const r of [otherFetch.docs, otherFetch.items, otherFetch.assessment]) {
    expect([403, 404]).toContain(r.status);
    expect(r.body).not.toContain("No warrant");
    expect(r.body).not.toContain("March 4");
  }
});

test("two tabs with a pending analysis: sign-out/account switch blocks delayed completion and lets the original user resume without duplicate charge", async ({ context, page }) => {
  const backend = new E2EBackend();
  const reportA = syntheticReport(
    "synthetic-affidavit.txt",
    "Delayed Account A completion must never render or persist for Account B.",
    "The worker stated they attended on March 4, 2026.",
  );
  let analyzePosts = 0;
  let capturedJobId = "";
  let releaseDelayedPost!: () => void;
  const delayedPostGate = new Promise<void>(resolve => { releaseDelayedPost = resolve; });
  let delayedPostArrived!: () => void;
  const delayedPostSeen = new Promise<void>(resolve => { delayedPostArrived = resolve; });
  let jobPollCount = 0;

  // Context-level routing covers both Tab 1 and Tab 2 against the same disposable in-memory backend.
  await context.route("**/api/**", async route => {
    const req = route.request();
    const url = new URL(req.url());
    const auth = req.headers()["authorization"] || "";

    if (url.pathname === "/api/analyze" && req.method() === "POST") {
      analyzePosts += 1;
      const body = JSON.parse(req.postData() || "{}") as { analysisId?: string };
      capturedJobId = body.analysisId || `delayed-job-${analyzePosts}`;
      delayedPostArrived();
      await delayedPostGate;
      return fulfillJson(route, 200, reportA);
    }

    if (url.pathname.startsWith("/api/analyze/job/") && req.method() === "GET") {
      jobPollCount += 1;
      if (auth !== `Bearer e2e:${E2E_UID}`) {
        return fulfillJson(route, 403, { error: "Forbidden", code: "FORBIDDEN" });
      }
      return fulfillJson(route, 200, { status: "completed", jobId: capturedJobId, report: reportA });
    }

    return dispatchBackend(route, backend);
  });

  await seedOwner(page);
  await page.goto("/document-analyzer");
  const picker = page.locator('input[type="file"][accept*=".txt"]');
  await expect(picker).toBeAttached({ timeout: 30_000 });

  // Tab 1 starts an analysis whose HTTP completion will arrive late.
  await picker.setInputFiles(AFFIDAVIT);
  await delayedPostSeen;
  expect(analyzePosts).toBe(1);

  // Tab 2 opens in the same browser context, signs out Account A, and switches to Account B.
  const tab2 = await context.newPage();
  await tab2.goto("/document-analyzer");
  await expect(tab2.getByRole("button", { name: "Sign Out" })).toBeVisible({ timeout: 30_000 });
  await tab2.getByRole("button", { name: "Sign Out" }).click();

  // Tab 1 receives the cross-tab auth change immediately and locks behind the sign-in gate.
  await expect(page.getByRole("heading", { name: "Sign in to continue" })).toBeVisible({ timeout: 15_000 });

  // Tab 2 signs in as Account B in the same shared browser (Sign Out redirects Tab 2 to /).
  await switchIdentity(tab2, E2E_OTHER_UID, "other.e2e@example.test", E2E_OTHER_SESSION);
  await tab2.goto("/document-analyzer");
  await tab2.getByRole("button", { name: "Sign in with Google" }).click();
  await expect(tab2.locator('input[type="file"][accept*=".txt"]')).toBeAttached({ timeout: 30_000 });

  // Tab 1 remounts for Account B cleanly before Account A's delayed completion arrives.
  await expect(picker).toBeAttached({ timeout: 15_000 });

  // Release Account A's delayed HTTP 200 completion while Account B is active in both tabs.
  releaseDelayedPost();
  await page.waitForTimeout(400);

  // Account B must never see Account A's delayed report in UI or scoped localStorage.
  await expect(page.getByText("Delayed Account A completion must never render")).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 3, name: "synthetic-affidavit.txt" })).toHaveCount(0);
  const storageCheck = await page.evaluate(([uidA, uidB, jobId]) => ({
    ownerJobPointer: localStorage.getItem(`OPA_ACTIVE_ANALYZER_JOB_ID_${uidA}`),
    otherQuick: localStorage.getItem(`OPA_QUICK_REVIEW_SNAPSHOTS_${uidB}`) || "",
    otherProgress: localStorage.getItem(`OPA_DOC_ANALYZER_PROGRESS_${uidB}`) || "",
    expectedJobId: jobId,
  }), [E2E_UID, E2E_OTHER_UID, capturedJobId]);
  expect(storageCheck.ownerJobPointer).toBe(capturedJobId);
  expect(storageCheck.otherQuick).not.toContain("Delayed Account A completion");
  expect(storageCheck.otherProgress).not.toContain("synthetic-affidavit.txt");
  await tab2.close();

  // Original user (Account A) signs back in and resumes via GET /api/analyze/job/:jobId without duplicate POST/charge.
  await switchIdentity(page, E2E_UID, "e2e@example.test", E2E_SESSION);
  await page.reload();
  await expect(page.getByText("Delayed Account A completion must never render").first()).toBeVisible({ timeout: 30_000 });
  expect(analyzePosts).toBe(1);
  expect(jobPollCount).toBeGreaterThanOrEqual(1);
});

test("back/forward navigation after sign-out and account switch never reveals a cached report, and desktop/mobile navigation keep working", async ({ page }) => {
  const backend = new E2EBackend();
  const cachedMarker = "Account A private cached report marker";
  await page.route("**/api/**", async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname === "/api/analyze" && req.method() === "POST") {
      return fulfillJson(route, 200, syntheticReport(
        "synthetic-affidavit.txt",
        cachedMarker,
        "The worker stated they attended on March 4, 2026.",
      ));
    }
    return dispatchBackend(route, backend);
  });

  await seedOwner(page);
  await page.goto("/document-analyzer");
  const picker = page.locator('input[type="file"][accept*=".txt"]');
  await expect(picker).toBeAttached({ timeout: 30_000 });
  await picker.setInputFiles(AFFIDAVIT);
  await expect(page.getByText(cachedMarker).first()).toBeVisible({ timeout: 30_000 });

  // Sign out directly from /document-analyzer (redirects to /), then press Browser Back to the cached report route.
  const desktopNav = page.getByRole("navigation", { name: "Main navigation" });
  await page.getByRole("button", { name: "Sign Out" }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/document-analyzer$/);
  await expect(page.getByRole("heading", { name: "Sign in to continue" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(cachedMarker)).toHaveCount(0);

  // Switch to Account B, sign in, navigate forward/back: Account A's cached report must never reappear.
  await switchIdentity(page, E2E_OTHER_UID, "other.e2e@example.test", E2E_OTHER_SESSION);
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await expect(picker).toBeAttached({ timeout: 30_000 });
  await expect(page.getByText(cachedMarker)).toHaveCount(0);

  await page.goForward();
  await expect(page).toHaveURL(/\/$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/document-analyzer$/);
  await expect(page.getByText(cachedMarker)).toHaveCount(0);

  // Desktop navigation still opens and navigates cleanly after account switch.
  await desktopNav.getByRole("button", { name: "My Case" }).click();
  const binderLink = desktopNav.locator('a[href="/case-workspace"]').first();
  await expect(binderLink).toBeVisible();
  await binderLink.click();
  await expect(page).toHaveURL(/\/case-workspace$/);

  // Mobile navigation still opens and navigates cleanly after account switch.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Open navigation menu" }).click();
  const mobileNav = page.locator("#mobile-nav-panel");
  await expect(mobileNav).toBeVisible();
  await mobileNav.getByRole("link", { name: "Start Here" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(mobileNav).toBeHidden();
});
