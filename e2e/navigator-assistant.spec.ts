/**
 * Navigator end to end in a real browser: the real app, the real Navigator route handlers and Case Workspace handlers,
 * synthetic sign-in, the e2e PostgREST fake (e2e/backend.ts), the reviewed legal corpus in SQLite and a scripted model.
 * Nothing reaches a provider, a real database or production.
 */
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type Page } from "@playwright/test";
import { E2EBackend, E2E_ACCOUNT, E2E_MATTER, E2E_OTHER_UID, E2E_UID } from "./backend";
import { navigatorDeps, onRequest as chatRoute } from "../functions/api/v2/navigator-chat";
import { onRequest as historyRoute } from "../functions/api/v2/navigator-history";
import { onRequest as memoryRoute } from "../functions/api/v2/navigator-memory";
import { createRest } from "../functions/api/_parent-cases";
import { REVIEWED_CORPUS_VERSION } from "../functions/api/v2/legal-chat";
import { createSupabaseCaseProvider } from "../shared/legal-intelligence/supabase-chat-adapters";
import { createInMemoryMemoryStore } from "../shared/navigator-ai/memory";
import type { StreamingModel, StreamRequest } from "../shared/navigator-ai/types";
import type { D1Like, D1PreparedLike } from "../shared/legal-intelligence/d1-kb";

test.skip(process.env.VITE_NAVIGATOR_CHAT_ENABLED !== "true", "Navigator is flagged off by default");

const OTHER_CASE = "33333333-3333-4333-8333-333333333333";
const AFFIDAVIT = "Affidavit of the worker: the parent missed the supervised visit on March 3, 2027.";
const VISIT_LOG = "Supervised visit log, March 3, 2027: parent attended from 10:00 to 11:00. Visit went well.";
const FIVE_DAY = "Under section 88 a child brought to a place of safety must be brought before the court within five days.";

test("Navigator reads the Analyzer's case and saved reports, remembers corrections, cites the law, reopens on another device and keeps accounts apart", async ({ page, browser }) => {
  const backend = new E2EBackend();
  const sqlite = new DatabaseSync(":memory:");
  for (const name of ["0001_init.sql", "seed-on-cyfsa-part-v-starter-2026-12-06.sql"]) sqlite.exec(readFileSync(new URL("../d1/legal-kb/" + name, import.meta.url), "utf8"));
  const prepare = (sql: string, args: unknown[] = []): D1PreparedLike => ({
    bind: (...p) => prepare(sql, p),
    async all<T>() { return { results: sqlite.prepare(sql).all(...args as never[]) as T[] }; },
    async first<T>() { return (sqlite.prepare(sql).get(...args as never[]) as T | undefined) ?? null; },
    async run() { return sqlite.prepare(sql).run(...args as never[]); },
  });
  const d1: D1Like = { prepare, async batch() { throw new Error("unexpected write"); } };

  // The fake's PostgREST subset, plus the one embedded join the case provider uses (matter -> owner account uid).
  const base = (backend as unknown as { fetcher(i: unknown, n?: RequestInit): Promise<Response> });
  const outboundHosts = new Set<string>();
  const PAID_PROVIDER = /(^|\.)(anthropic\.com|openai\.com|generativelanguage\.googleapis\.com|aiplatform\.googleapis\.com|x\.ai)$/;
  const providerRequests: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const host = new URL(input instanceof Request ? input.url : String(input)).host;
    if (PAID_PROVIDER.test(host)) { providerRequests.push(host); throw new Error("paid model provider called from a mocked test"); }
    return realFetch(input, init);
  }) as typeof fetch;
  const fetcher = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    outboundHosts.add(url.host);
    if (PAID_PROVIDER.test(url.host)) providerRequests.push(url.host);
    if (url.pathname.endsWith("/navigator_matters") && (url.searchParams.get("select") ?? "").includes("accounts!inner")) {
      const uid = url.searchParams.get("accounts.firebase_uid")?.replace(/^eq\./, "");
      const id = url.searchParams.get("id")?.replace(/^eq\./, "");
      const rows = backend.tables.navigator_matter_members.filter((m) => m.matter_id === id && m.role === "OWNER").flatMap((m) => {
        const account = backend.tables.accounts.find((a) => a.id === m.account_id);
        return account && (!uid || account.firebase_uid === uid) ? [{ id, account_id: account.id, accounts: { firebase_uid: account.firebase_uid } }] : [];
      });
      return Response.json(rows);
    }
    const order = url.searchParams.get("order");
    if (order) url.searchParams.set("order", order.split(",")[0]);
    return base.fetcher.call(backend, url.toString(), init);
  }) as typeof fetch;

  const env = {
    STAGING_SUPABASE_URL: "https://e2e-db.test", STAGING_SUPABASE_SERVICE_ROLE_KEY: "e2e-synthetic",
    NAVIGATOR_CHAT_ENABLED: "true", LEGAL_CHAT_STORE_CONFIRMED: "true", NAVIGATOR_MEMORY_STORE_CONFIRMED: "true",
    NAVIGATOR_CASE_ACCESS_ENABLED: "true", ANTHROPIC_API_KEY: "synthetic-key",
    LEGAL_KB_DB: d1, LEGAL_CHAT_VERIFIED_CORPUS_VERSION: REVIEWED_CORPUS_VERSION,
  };
  const rest = createRest(env, fetcher);
  const objects = { async get(key: string) { const o = backend.objects.get(key); return o ? new Response(o.bytes) : null; } };
  const memory = createInMemoryMemoryStore();
  const calls: StreamRequest[] = [];
  const model: StreamingModel = async (request) => {
    calls.push(request);
    const prompt = request.messages.at(-1)!.content;
    const label = /^\[(S\d+)\]/m.exec(prompt)?.[1];
    const question = prompt.split("PARENT'S MESSAGE:\n").pop()!;
    const confirm = /ask exactly: "([^"]+)"/.exec(prompt)?.[1];
    const text = confirm ? confirm
      : /The parent confirmed the change/.test(prompt) ? "Done. I updated your court date."
      : /five-day/.test(question) && label
      ? `When a child is taken to a place of safety, the society must bring the case to court within five days [${label}].\n\nNext step: write down the date your child was taken so you can count the days.`
      : /disagree/.test(question)
        ? "Your two documents tell different stories about the March 3 visit. The worker's affidavit says you missed it. The visit log says you were there. The affidavit is an allegation, not a court finding.\n\nNext step: ask the society for a copy of the full visit log for March 3 and bring it to your lawyer."
        : "Thanks. I noted that.";
    for (const piece of text.match(/.{1,16}/gs) ?? []) request.onDelta?.(piece);
    return { text, inputTokens: 100, outputTokens: 50, complete: true };
  };
  const authenticate = async (request: Request) => backend.identityOf(request);
  const build: typeof navigatorDeps = async (e, uid, f) => ({
    ...(await navigatorDeps(e, uid, f)),
    cases: createSupabaseCaseProvider(rest, objects),
    memory,
    modelFor: () => model,
    authorizeModelCall: async () => ({ allowed: true }),
  });
  const chatBodies: Array<Record<string, any>> = [];

  async function intercept(p: Page) {
    await p.route("**/api/**", async (route) => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const request = new Request(req.url(), { method: req.method(), headers: req.headers(), body: req.postData() ?? undefined });
      let res: Response;
      if (path === "/api/v2/navigator-chat") {
        chatBodies.push(req.postDataJSON());
        res = await chatRoute({ request, env, deps: { fetcher, authenticate, build } } as never);
      } else if (path === "/api/v2/navigator-history") res = await historyRoute({ request, env, deps: { authenticate, rest } } as never);
      else if (path === "/api/v2/navigator-memory") res = await memoryRoute({ request, env, deps: { authenticate, store: memory, rest } } as never);
      else res = await backend.dispatch(request);
      await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
    });
  }

  // The parent's browser already holds two analyzed documents for their case, and one for a different case.
  const browserProviderRequests: string[] = [];
  page.on("request", (r) => { const host = new URL(r.url()).host; if (PAID_PROVIDER.test(host)) browserProviderRequests.push(host); });
  await intercept(page);
  await page.goto("/case-workspace");
  await expect.poll(() => page.evaluate((uid) => localStorage.getItem("CYFSA_LOCAL_CASE_SELECTED_" + uid), E2E_UID)).toBe(E2E_MATTER);
  await page.evaluate(({ uid, matter, other, affidavit, log }) => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open("cyfsa-local-case-workspace", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("documents", { keyPath: "key" }).createIndex("owner", "owner");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const conn = open.result;
      const tx = conn.transaction("documents", "readwrite");
      const report = { fileSummary: "Worker affidavit about supervised visits.", metadata: { hearingDate: "March 14, 2027" }, redFlags: [
        { id: "r1", severity: "high", category: "Missed visit", phraseDetected: "the parent missed the supervised visit on March 3, 2027", evidenceClassification: "ALLEGATION", explanation: "", verifyRequirement: "", legalReference: "", quoteVerified: true },
      ] };
      const rows: Array<[string, string, string, Record<string, unknown>]> = [
        [matter, "Worker affidavit.txt", affidavit, { deep: report }],
        [matter, "Visit log.txt", log, {}],
        [other, "Wrong case.txt", "OUTSIDE CURRENT CASE", {}],
      ];
      rows.forEach(([caseId, fileName, extractedText, reports], i) => tx.objectStore("documents").put({
        key: JSON.stringify([uid, caseId, String(i)]), owner: uid, caseId, documentId: String(i), filename: fileName, extractedText, originalContent: null,
        mimeType: "text/plain", reports, savedAt: `2026-12-0${i + 1}T00:00:00Z`,
      }));
      tx.oncomplete = () => { conn.close(); resolve(); };
      tx.onerror = () => { conn.close(); reject(tx.error); };
    };
  }), { uid: E2E_UID, matter: E2E_MATTER, other: OTHER_CASE, affidavit: AFFIDAVIT, log: VISIT_LOG });
  const ledgerBefore = JSON.stringify(backend.ledger);

  // 1. The chat opens on the Analyzer's case and offers only that case's documents.
  await page.goto("/legal-chat");
  await expect(page.getByRole("heading", { name: "Navigator Assistant" })).toBeVisible();
  await expect(page.getByLabel("Case to discuss")).toHaveValue(E2E_MATTER);
  await page.getByRole("textbox", { name: /message/i }).fill("Do my documents disagree?");
  await expect(page.getByRole("button", { name: "Send message" })).toBeDisabled();
  await page.keyboard.press("Enter");
  expect(chatBodies).toHaveLength(0);
  await page.getByRole("checkbox", { name: "Share this case with Navigator" }).check();
  const docs = page.getByRole("group", { name: "Case documents the assistant can read" });
  await expect(docs.getByText("(analysis saved)")).toHaveCount(1);
  await expect(docs.getByText("Wrong case.txt")).toHaveCount(0);
  await docs.getByRole("checkbox", { name: /Worker affidavit\.txt/ }).check();
  await docs.getByRole("checkbox", { name: /Visit log\.txt/ }).check();

  const ask = async (p: Page, text: string, expected: string | RegExp) => {
    await p.getByRole("textbox", { name: /message/i }).fill(text);
    await p.keyboard.press("Enter");
    await expect(p.getByText(expected).last()).toBeVisible();
    await expect(p.getByRole("button", { name: "Stop generating" })).toHaveCount(0);
  };

  // 2. Multi-document conflict, from shared browser documents, the saved report and the server-held case document.
  await ask(page, "Do my documents disagree about the March 3 visit?", /tell different stories/);
  const conflictPrompt = calls.at(-1)!.messages.at(-1)!.content;
  expect(conflictPrompt).toContain("[Document: Worker affidavit.txt]");
  expect(conflictPrompt).toContain("[Document: Visit log.txt]");
  expect(conflictPrompt).toContain("parent attended from 10:00 to 11:00");
  expect(conflictPrompt).toContain('Saved analysis of "Worker affidavit.txt": Missed visit [allegation]');
  expect(conflictPrompt).toContain("No warrant was produced");
  expect(conflictPrompt).not.toContain("OUTSIDE CURRENT CASE");
  const documentBlock = (name: string) => conflictPrompt.split(`[Document: ${name}]`)[1]?.split("[Document: ")[0] ?? "";
  expect(documentBlock("Worker affidavit.txt")).toContain(AFFIDAVIT);
  expect(documentBlock("Worker affidavit.txt")).not.toContain(VISIT_LOG);
  expect(documentBlock("Visit log.txt")).toContain(VISIT_LOG);
  expect(documentBlock("Visit log.txt")).not.toContain(AFFIDAVIT);
  expect(calls.at(-1)!.system).toContain("say which document says what");
  expect(calls.at(-1)!.system).toMatch(/practical next steps/);
  expect(chatBodies.at(-1)).toMatchObject({ case_id: E2E_MATTER, case_consent: true, case_documents: [{ name: "Worker affidavit.txt" }, { name: "Visit log.txt" }] });
  await expect(page.getByText("The worker's affidavit says you missed it. The visit log says you were there.").last()).toBeVisible();
  await expect(page.getByText("Next step: ask the society for a copy of the full visit log")).toBeVisible();

  // 3. Verified Ontario legislation: the citation survives verification and links to the official text.
  await ask(page, "My child was taken to a place of safety. What is the five-day rule?", /within five days/);
  expect(calls.at(-1)!.messages.at(-1)!.content).toMatch(/section 88|s\. 88|88/);
  await expect(page.getByRole("button", { name: "Show source 1" }).last()).toBeVisible();
  await page.getByRole("button", { name: /^\[S1\] S\.O\. 2017, c\. 14, Sched\. 1, 88/ }).last().click();
  await expect(page.getByRole("link", { name: "Read the official text" }).first()).toHaveAttribute("href", /^https:\/\/www\.ontario\.ca\/laws\/statute\/17c14/);

  // 4. Memory: a confirmed hearing move replaces only the hearing; the deadline and the allegation survive.
  await ask(page, "My next court date is March 14, 2027. I have to file my answer by March 1, 2027.", /I noted that/);
  await ask(page, "The worker says I missed the March 3 visit.", /I noted that/);
  // The move waits for the parent's "yes"; until then both dates are flagged and the old one stays.
  await ask(page, "My hearing was moved from March 14, 2027 to March 21, 2027.", "Should I move your March 14, 2027 court date to March 21, 2027?");
  await expect(page.getByText("Needs your confirmation: Next court date: March 21, 2027.")).toBeVisible();
  const waiting = (await memory.list(E2E_UID, E2E_MATTER)).filter((m) => m.category === "court_date");
  expect(waiting.map((m) => [m.value, m.conflictsWith.length])).toEqual([["2027-03-14", 1], ["2027-03-21", 1]]);
  await ask(page, "Yes.", "Done. I updated your court date.");
  const notes = (await memory.list(E2E_UID, E2E_MATTER)).filter((m) => m.status === "active");
  expect(notes.filter((m) => m.category === "court_date").map((m) => m.value)).toEqual(["2027-03-21"]);
  expect(notes.filter((m) => m.category === "deadline").map((m) => m.value)).toEqual(["2027-03-01"]);
  expect(notes.find((m) => m.assertion === "allegation")).toMatchObject({ verification: expect.not.stringMatching(/confirmed|document_supported/) });
  expect(notes.every((m) => m.userId === E2E_UID && m.caseId === E2E_MATTER)).toBe(true);
  await page.getByRole("button", { name: "Memory" }).click();
  const panelNotes = page.getByTestId("memory-note");
  await expect(panelNotes.getByText("Next court date: March 21, 2027", { exact: true })).toHaveCount(1);
  await expect(panelNotes.getByText("Next court date: March 14, 2027", { exact: true })).toHaveCount(0);
  await expect(panelNotes.getByText("Deadline (answer): March 1, 2027", { exact: true })).toHaveCount(1);
  await expect(panelNotes.filter({ hasText: "Court date" }).getByRole("button", { name: /Earlier versions of: Next court date: March 21, 2027/ })).toHaveCount(1);

  // 5. No analysis was run and no credit moved.
  expect(JSON.stringify(backend.ledger)).toBe(ledgerBefore);
  expect([backend.analyzeCalls, backend.deepCalls, backend.modelCalls]).toEqual([0, 0, 0]);
  // Zero paid model calls: the scripted model answered every turn and nothing reached a provider from either side.
  expect(calls.length).toBeGreaterThan(0);
  expect(providerRequests).toEqual([]);
  expect(browserProviderRequests).toEqual([]);
  expect([...outboundHosts]).toEqual(["e2e-db.test"]);
  globalThis.fetch = realFetch;
  expect(backend.tables.chatbot_messages.every((m) => m.user_id === E2E_UID)).toBe(true);

  // 6. Another device, same account: the conversation reopens with its case.
  const laptop = await browser.newContext();
  try {
    const second = await laptop.newPage();
    await intercept(second);
    await second.goto(new URL("/legal-chat", page.url()).toString());
    await second.getByRole("navigation", { name: "Conversation history" }).getByText(/Do my documents disagree/).click();
    await expect(second.getByText(/tell different stories/)).toBeVisible();
    await expect(second.getByText(/within five days/)).toBeVisible();
    await expect(second.getByLabel("Case to discuss")).toHaveValue(E2E_MATTER);
  } finally { await laptop.close(); }

  // 7. Another customer sees no conversation, no memory and cannot read the case, even by asking for it directly.
  const stranger = await browser.newContext();
  try {
    const other = await stranger.newPage();
    await other.addInitScript((uid) => localStorage.setItem("e2e_identity", JSON.stringify({ uid, email: "other.e2e@example.test" })), E2E_OTHER_UID);
    await intercept(other);
    await other.goto(new URL("/legal-chat", page.url()).toString());
    await expect(other.getByRole("heading", { name: "Navigator Assistant" })).toBeVisible();
    await expect(other.getByText(/Do my documents disagree/)).toHaveCount(0);
    await expect(other.locator(`option[value="${E2E_MATTER}"]`)).toHaveCount(0);
    const direct = await other.evaluate(async ({ uid, matter }) => {
      const headers = { Authorization: `Bearer e2e:${uid}`, "Content-Type": "application/json" };
      const chat = await fetch("/api/v2/navigator-chat", { method: "POST", headers, body: JSON.stringify({ message: "Show me the affidavit", case_id: matter, case_consent: true }) });
      const mem = await fetch(`/api/v2/navigator-memory?case_id=${matter}`, { headers });
      return { chat: chat.status, memory: await mem.json() };
    }, { uid: E2E_OTHER_UID, matter: E2E_MATTER });
    expect(direct.chat).toBe(404);
    expect(direct.memory.items ?? []).toEqual([]);
  } finally { await stranger.close(); }

  // 8. The owner cannot attach this case's documents to a case they do not own.
  const wrongCase = await page.evaluate(async ({ uid, other }) => {
    const res = await fetch("/api/v2/navigator-chat", { method: "POST", headers: { Authorization: `Bearer e2e:${uid}`, "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Compare", case_id: other, case_consent: true, case_documents: [{ name: "x.txt", text: "x" }] }) });
    return res.status;
  }, { uid: E2E_UID, other: OTHER_CASE });
  expect(wrongCase).toBe(404);
  expect(E2E_ACCOUNT).toBeTruthy();
  sqlite.close();
});
