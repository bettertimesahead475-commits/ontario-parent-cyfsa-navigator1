/** Browser acceptance for the actual legal starter UI and service; synthetic sign-in, no providers or production. */
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { loadLegalKnowledgeBase, REVIEWED_CORPUS_VERSION } from "../functions/api/v2/legal-chat";
import type { D1Like, D1PreparedLike } from "../shared/legal-intelligence/d1-kb";
import { handleLegalChat, type ChatbotStore, type ChatSessionRecord } from "../shared/legal-intelligence/chat-service";

const enabled = process.env.VITE_LEGAL_CHAT_ENABLED === "true" && process.env.VITE_LEGAL_CHAT_REVIEWED_STARTER === "true";
test.skip(!enabled, "requires the reviewed-starter build flags");

test("verified citation, readable restored history, and no cross-account history", async ({ page, browser }) => {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../d1/legal-kb/0001_init.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../d1/legal-kb/seed-on-cyfsa-part-v-starter-2026-12-06.sql", import.meta.url), "utf8"));
  const prepare = (sql: string, params: unknown[] = []): D1PreparedLike => ({
    bind: (...values) => prepare(sql, values),
    async all<T>() { return { results: db.prepare(sql).all(...params as never[]) as T[] }; },
    async first<T>() { return (db.prepare(sql).get(...params as never[]) as T | undefined) ?? null; },
    async run() { return db.prepare(sql).run(...params as never[]); },
  });
  const d1: D1Like = { prepare, async batch() { throw new Error("unexpected write"); } };
  const kb = await loadLegalKnowledgeBase({ LEGAL_KB_DB: d1, LEGAL_CHAT_VERIFIED_CORPUS_VERSION: REVIEWED_CORPUS_VERSION });
  if (!kb) throw new Error("Missing reviewed test knowledge base");
  type ChatRow = { id: string; title: string; caseId: string | null; updatedAt: string } & ChatSessionRecord;
  const sessions = new Map<string, ChatRow>();
  const messages: Array<Parameters<ChatbotStore["appendMessage"]>[0] & { id: string; createdAt: string }> = [];
  const store: ChatbotStore = {
    async getSession(id) { return sessions.get(id) ?? null; },
    async getLatestGeneralAssistantContent(id, uid) {
      const message = [...messages].reverse().find(m => m.sessionId === id && m.userId === uid);
      return message?.role === "assistant" ? message.content : null;
    },
    async createSession({ userId, caseId, title }) {
      const id = randomUUID();
      const session = { id, userId, caseId, title, updatedAt: "2026-12-06T00:00:00Z" };
      sessions.set(id, session);
      return session;
    },
    async appendMessage(message) { messages.push({ ...message, id: randomUUID(), createdAt: "2026-12-06T00:00:00Z" }); },
    async recordUsage(usage) { expect([usage.inputTokens, usage.outputTokens]).toEqual([0, 0]); },
  };

  async function intercept(p: typeof page) {
    await p.route("**/api/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const uid = /^Bearer e2e:(.+)$/.exec(request.headers().authorization ?? "")?.[1];
      if (url.pathname === "/api/v2/legal-chat") {
        const body = request.postDataJSON();
        expect(body).not.toHaveProperty("case_id");
        expect(body).not.toHaveProperty("document_text");
        const result = await handleLegalChat(uid ? { uid } : null, body, {
          ...kb!,
          today: "2026-12-06",
          cases: { async getCase() { throw new Error("unexpected case read"); } },
          store,
          reviewedSourcesOnly: true,
        });
        return route.fulfill({ status: result.status, json: result.body });
      }
      if (url.pathname === "/api/v2/legal-chat-history") {
        if (!uid) return route.fulfill({ status: 401, json: { error: "SIGN_IN_REQUIRED" } });
        const id = url.searchParams.get("session");
        if (id) {
          const session = sessions.get(id);
          if (!session || session.userId !== uid) return route.fulfill({ status: 404, json: { error: "NOT_FOUND" } });
          return route.fulfill({ json: { session, messages: messages.filter(m => m.sessionId === id && m.userId === uid) } });
        }
        return route.fulfill({ json: { sessions: [...sessions.values()].filter(s => s.userId === uid) } });
      }
      return route.fulfill({ json: {} });
    });
  }

  await intercept(page);
  await page.goto("/legal-chat");
  await expect(page.getByRole("heading", { name: "Legal assistant", exact: true })).toBeVisible();
  await expect(page.getByLabel("Case", { exact: true })).toHaveCount(0);
  await page.getByLabel("Your question").fill("When is the first hearing?");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(page.getByText(/^If Children’s Aid brought your child to a place of safety/)).toBeVisible();
  await expect(page.getByRole("link", { name: "official text" })).toHaveAttribute("href", "https://www.ontario.ca/laws/statute/17c14");

  await page.reload();
  await page.getByRole("button", { name: "When is the first hearing?", exact: true }).click();
  await expect(page.getByText(/^If Children’s Aid brought your child to a place of safety/)).toBeVisible();
  await expect(page.getByText(/parent_friendly_view/)).toHaveCount(0);
  await expect(page.getByText(/contact an Ontario child protection lawyer or duty counsel today/)).toBeVisible();
  await expect(page.getByRole("link", { name: "official text" })).toHaveAttribute("href", "https://www.ontario.ca/laws/statute/17c14");
  await page.getByLabel("Your question").fill("What if they missed it?");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(page.getByText(/It does not always mean a hearing must happen/)).toBeVisible();
  await expect(page.getByText(/Show those dates and any court papers/)).toBeVisible();
  await expect(page.getByRole("link", { name: "official text" })).toHaveCount(2);



  const newConversation = page.getByRole("button", { name: "New conversation", exact: true });
  await newConversation.click();
  await page.getByLabel("Your question").fill("WHAT ARE MY RIGHTS?");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(page.getByText(/the child’s parent can take part in the case/)).toBeVisible();
  await expect(page.getByText(/What has Children’s Aid done so far/)).toBeVisible();
  await expect(page.getByText(/Write down when Children’s Aid contacted you/)).toBeVisible();
  await expect(page.getByRole("link", { name: "official text" })).toHaveAttribute("href", "https://www.ontario.ca/laws/statute/17c14");
  await expect(page.getByText(/could not match your question/i)).toHaveCount(0);

  const otherContext = await browser.newContext();
  try {
    const other = await otherContext.newPage();
    await other.addInitScript(() => localStorage.setItem("e2e_identity", JSON.stringify({ uid: "another-local-user", email: "other@example.test" })));
    await intercept(other);
    await other.goto(new URL("/legal-chat", page.url()).toString());
    await expect(other.getByRole("heading", { name: "Legal assistant", exact: true })).toBeVisible();
    await expect(other.getByRole("button", { name: "When is the first hearing?", exact: true })).toHaveCount(0);
  } finally {
    await otherContext.close();
    db.close();
  }
});
