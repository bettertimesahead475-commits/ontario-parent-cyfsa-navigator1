/**
 * Deterministic offline session-recovery browser regressions (synthetic users, mocked provider/queue only).
 * Covers:
 *  1. Refresh during a pending queued analysis + network interruption + reconnect + report selection + no duplicate POST/charge
 *  2. Expired sign-in (401 SIGN_IN_REQUIRED) during pending analysis + cross-account shared-browser isolation + re-sign-in recovery
 *  3. Reopening a completed two-document Final Report after network drop, sign-out/re-sign-in, and reload + cross-account isolation
 */
import { expect, test, type Page } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { E2EBackend, E2E_OTHER_SESSION, E2E_OTHER_UID, E2E_SESSION, E2E_UID } from "./backend";

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const AFFIDAVIT = path.join(FIXTURES, "synthetic-affidavit.txt");
const SECOND = path.join(FIXTURES, "synthetic-second-record.txt");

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
        return route.fulfill({
          status: 202,
          contentType: "application/json",
          body: JSON.stringify({
            jobId: analysisId,
            status: "queued",
            pollUrl: `/api/analyze/job/${analysisId}`,
          }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(doc1Report),
      });
    }

    const jobMatch = /^\/api\/analyze\/job\/([^/]+)$/.exec(pathname);
    if (jobMatch && req.method() === "GET") {
      const jobId = decodeURIComponent(jobMatch[1]);
      jobPolls.push({ jobId, auth: req.headers()["authorization"] || "" });
      pollAttempt++;
      if (pollAttempt === 1) {
        // Still queued before reload so the reload happens mid-analysis.
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ jobId, status: "queued", percent: 20, message: "Waiting for analyzer worker." }),
        });
      }
      if (pollAttempt === 2) {
        // Network interruption right after reload.
        return route.abort("failed");
      }
      if (pollAttempt === 3) {
        // Transient retryable server outage before reconnect completes.
        return route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ code: "JOB_STATUS_UNAVAILABLE", error: "Temporary outage", retryable: true }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ jobId, status: "completed", percent: 100, report: doc2Report }),
      });
    }

    const reply = await backend.dispatch(new Request(req.url(), {
      method: req.method(), headers: req.headers(), body: req.postData() ?? undefined,
    }));
    await route.fulfill({ status: reply.status, headers: Object.fromEntries(reply.headers), body: Buffer.from(await reply.arrayBuffer()) });
  });

  await page.goto("/document-analyzer");
  const picker = page.locator('input[type="file"][accept*=".txt"]');

  // 1. Upload first document (completes immediately).
  await picker.setInputFiles(AFFIDAVIT);
  await expect(page.getByText("First document summary: affidavit review completed.").first()).toBeVisible({ timeout: 30_000 });
  expect(analyzePosts).toHaveLength(1);

  // 2. Upload second document (accepted as 202 queued job).
  await picker.setInputFiles(SECOND);
  await expect.poll(() => queuedJobId, { timeout: 30_000 }).not.toBe("");
  await expect.poll(() => jobPolls.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);

  // 3. Switch selection back to document 1, then refresh during document 2's pending analysis.
  await page.getByText("synthetic-affidavit.txt", { exact: true }).first().click();
  await page.reload();

  // 4. After network interruption + transient 503, polling recovers document 2's report and selects document 2.
  await expect(page.getByText("Second document summary: March 4 warrant record recovered after reload.").first()).toBeVisible({ timeout: 45_000 });
  await expect(page.getByRole("heading", { level: 3, name: "synthetic-second-record.txt" })).toBeVisible();
  await expect(page.locator("#report-overview-card").getByRole("heading", { level: 4, name: "synthetic-second-record.txt" })).toBeVisible();

  // 5. Verify no duplicate POST /api/analyze occurred (strictly 1 for doc 1 + 1 for doc 2).
  expect(analyzePosts).toHaveLength(2);
  expect(analyzePosts.filter(p => p.analysisId === queuedJobId)).toHaveLength(1);
  expect(jobPolls.length).toBeGreaterThanOrEqual(4);
  expect(jobPolls.every(p => p.jobId === queuedJobId)).toBe(true);

  // 6. Selecting document 1 again displays document 1's own report cleanly.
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
      const analysisId = String(body.analysisId || req.headers()["x-analysis-id"] || "");
      analyzePosts.push(analysisId);
      queuedJobId = analysisId;
      return route.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({
          jobId: analysisId,
          status: "queued",
          pollUrl: `/api/analyze/job/${analysisId}`,
        }),
      });
    }

    const jobMatch = /^\/api\/analyze\/job\/([^/]+)$/.exec(pathname);
    if (jobMatch && req.method() === "GET") {
      const jobId = decodeURIComponent(jobMatch[1]);
      const auth = req.headers()["authorization"] || "";
      jobPolls.push({ jobId, auth });
      if (auth !== `Bearer e2e:${E2E_UID}`) {
        return route.fulfill({
          status: 403,
          contentType: "application/json",
          body: JSON.stringify({ code: "FORBIDDEN", error: "Access denied. You cannot access another user's analysis job." }),
        });
      }
      if (authExpired) {
        return route.fulfill({
          status: 401,
          contentType: "application/json",
          body: JSON.stringify({ code: "SIGN_IN_REQUIRED", error: "Please sign in again to see this analysis." }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ jobId, status: "completed", percent: 100, report: ownerReport }),
      });
    }

    const reply = await backend.dispatch(new Request(req.url(), {
      method: req.method(), headers: req.headers(), body: req.postData() ?? undefined,
    }));
    await route.fulfill({ status: reply.status, headers: Object.fromEntries(reply.headers), body: Buffer.from(await reply.arrayBuffer()) });
  });

  await page.goto("/document-analyzer");
  await page.locator('input[type="file"][accept*=".txt"]').setInputFiles(AFFIDAVIT);

  // 1. Expired sign-in (401 SIGN_IN_REQUIRED) pauses recovery cleanly and offers Sign in to continue.
  await expect(page.getByRole("button", { name: "Sign in to continue" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/Your analysis is saved and was not started again/)).toBeVisible();
  expect(analyzePosts).toHaveLength(1);
  expect(queuedJobId).toBeTruthy();

  // 2. Shared-browser cross-account check: Account B signs in on the same browser.
  await page.evaluate(([otherUid, otherSession]) => {
    localStorage.setItem("e2e_identity", JSON.stringify({ uid: otherUid, email: "other.e2e@example.test" }));
    localStorage.setItem(`ps_session_token_${otherUid}`, otherSession);
  }, [E2E_OTHER_UID, E2E_OTHER_SESSION] as const);
  await page.reload();

  await expect(page.getByRole("heading", { name: /Ontario Child Welfare File Organizer/ })).toBeVisible({ timeout: 30_000 });
  // Account B must NEVER poll Account A's job, never see Account A's document/error, and never delete Account A's saved job pointer.
  await expect(page.getByText("synthetic-affidavit.txt")).toHaveCount(0);
  await expect(page.getByText(/Access denied/)).toHaveCount(0);
  expect(jobPolls.some(p => p.auth === `Bearer e2e:${E2E_OTHER_UID}`)).toBe(false);
  const ownerJobStillStored = await page.evaluate(uid => localStorage.getItem(`OPA_ACTIVE_ANALYZER_JOB_ID_${uid}`), E2E_UID);
  expect(ownerJobStillStored).toBe(queuedJobId);

  // 3. Account A signs back in with a valid token and recovers the completed report with 0 duplicate POSTs.
  authExpired = false;
  await page.evaluate(ownerUid => {
    localStorage.setItem("e2e_identity", JSON.stringify({ uid: ownerUid, email: "owner.e2e@example.test" }));
  }, E2E_UID);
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
    const isAssessmentPost = req.method() === "POST" && pathname.endsWith("/assessment");
    const reply = await backend.dispatch(new Request(req.url(), {
      method: req.method(), headers: req.headers(), body: req.postData() ?? undefined,
    }));
    if (isAssessmentPost && dropFirstAssessmentResponse && reply.ok) {
      dropFirstAssessmentResponse = false;
      return route.abort("connectionreset");
    }
    await route.fulfill({ status: reply.status, headers: Object.fromEntries(reply.headers), body: Buffer.from(await reply.arrayBuffer()) });
  });

  // 1. Create a case and attach two synthetic documents.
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

  // 2. Generate two-document Final Report; first response drops on network reset, retry reuses saved report with 1 credit only.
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

  // 3. Sign out, reload, sign back in, and reopen the completed two-document Final Report with zero additional credit charges.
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

  // 4. Cross-account isolation: another account on the same browser cannot see the case or fetch its report.
  await page.evaluate(([otherUid, otherSession]) => {
    localStorage.setItem("e2e_identity", JSON.stringify({ uid: otherUid, email: "other.e2e@example.test" }));
    localStorage.setItem(`ps_session_token_${otherUid}`, otherSession);
  }, [E2E_OTHER_UID, E2E_OTHER_SESSION] as const);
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
