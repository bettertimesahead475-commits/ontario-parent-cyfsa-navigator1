// Tests for the Gmail and Supabase adapters against a fake fetch: request shape, filters, and failure handling.
import { describe, expect, it, vi } from "vitest";
import { createGmailPort, fetchAccessToken } from "./gmail";
import { createSupabasePaymentDb } from "./supabase";
import { createAlertPort } from "./mail";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("gmail adapter", () => {
  it("exchanges the refresh token with the Google token endpoint", async () => {
    const fetchFn = vi.fn(async () => jsonResponse({ access_token: "at-1" }));
    const token = await fetchAccessToken({ clientId: "cid", clientSecret: "sec", refreshToken: "rt" }, fetchFn as unknown as typeof fetch);
    expect(token).toBe("at-1");
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://oauth2.googleapis.com/token");
    expect(String(init.body)).toContain("grant_type=refresh_token");
  });

  it("does not leak the response body when token refresh fails", async () => {
    const fetchFn = vi.fn(async () => jsonResponse({ error: "invalid_grant", detail: "secret-ish" }, 400));
    await expect(
      fetchAccessToken({ clientId: "c", clientSecret: "s", refreshToken: "r" }, fetchFn as unknown as typeof fetch),
    ).rejects.toThrow("HTTP 400");
  });

  it("lists messages with the sender query and a bearer token", async () => {
    const fetchFn = vi.fn(async () => jsonResponse({ messages: [{ id: "a" }] }));
    const gmail = createGmailPort("tok", fetchFn as unknown as typeof fetch);
    const refs = await gmail.listMessages("from:(interac.ca)", 50);
    expect(refs).toEqual([{ id: "a" }]);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("/users/me/messages?q=from%3A");
    expect(url).toContain("maxResults=50");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
  });

  it("throws on a non-2xx Gmail response so the per-message error path runs", async () => {
    const fetchFn = vi.fn(async () => jsonResponse({}, 500));
    const gmail = createGmailPort("tok", fetchFn as unknown as typeof fetch);
    await expect(gmail.getMessage("x")).rejects.toThrow("HTTP 500");
  });

  it("adds a label by POSTing addLabelIds to the modify endpoint", async () => {
    const fetchFn = vi.fn(async () => jsonResponse({}));
    const gmail = createGmailPort("tok", fetchFn as unknown as typeof fetch);
    await gmail.addLabel("m1", "L1");
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/messages\/m1\/modify$/);
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ addLabelIds: ["L1"] });
  });
});

describe("supabase payments adapter", () => {
  const creds = { url: "https://example.supabase.co/", serviceRoleKey: "svc" };

  it("throws on a failed duplicate read instead of reporting not-processed (fail closed)", async () => {
    const fetchFn = vi.fn(async () => jsonResponse({ message: "boom" }, 500));
    const db = createSupabasePaymentDb(creds, fetchFn as unknown as typeof fetch);
    await expect(db.isMessageProcessed("m1")).rejects.toThrow("HTTP 500");
    await expect(db.isStaleAlertRecorded("PS-1")).rejects.toThrow("HTTP 500");
  });

  it("reports a processed message when a row exists", async () => {
    const fetchFn = vi.fn(async () => jsonResponse([{ message_id: "m1" }]));
    const db = createSupabasePaymentDb(creds, fetchFn as unknown as typeof fetch);
    expect(await db.isMessageProcessed("m1")).toBe(true);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://example.supabase.co/rest/v1/gmail_processed_messages?select=message_id&message_id=eq.m1&limit=1");
    expect((init.headers as Record<string, string>).apikey).toBe("svc");
  });

  it("queries pending payments older than the cutoff with the same filters as the original", async () => {
    const fetchFn = vi.fn(async () => jsonResponse([]));
    const db = createSupabasePaymentDb(creds, fetchFn as unknown as typeof fetch);
    await db.listStalePendingPayments("2026-12-01T00:00:00.000Z");
    const [url] = fetchFn.mock.calls[0] as unknown as [string];
    expect(url).toContain("/rest/v1/payments?");
    expect(url).toContain("status=eq.pending");
    expect(url).toContain("submitted_at=lt.2026-12-01T00%3A00%3A00.000Z");
  });

  it("POSTs processed-message rows with return=minimal and does not throw on insert failure", async () => {
    const fetchFn = vi.fn(async () => jsonResponse({}, 409));
    const db = createSupabasePaymentDb(creds, fetchFn as unknown as typeof fetch);
    await expect(db.insertProcessedMessage({ message_id: "m1" })).resolves.toBeUndefined();
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Prefer).toBe("return=minimal");
  });
});

describe("alert port (shared Cloudflare Gmail sender)", () => {
  const cfg = { senderAddress: "sender@example.test", clientId: "cid", clientSecret: "sec", refreshToken: "rt", to: "admin@example.test" };

  it("returns false without calling the API when the sender is not configured", async () => {
    const fetchFn = vi.fn();
    const alerts = createAlertPort({ ...cfg, refreshToken: undefined }, fetchFn as unknown as typeof fetch);
    expect(await alerts.send("s", "t")).toBe(false);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("refreshes a send-scoped token and posts a raw RFC 2822 message to users.messages.send", async () => {
    const fetchFn = vi.fn(async (url: string) =>
      url.includes("oauth2") ? jsonResponse({ access_token: "at" }) : jsonResponse({ id: "gm-1" }),
    );
    const alerts = createAlertPort(cfg, fetchFn as unknown as typeof fetch);
    expect(await alerts.send("[CYFSA Navigator] test", "body")).toBe(true);
    const sendCall = fetchFn.mock.calls[1] as unknown as [string, RequestInit];
    expect(sendCall[0]).toBe("https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
    expect((sendCall[1].headers as Record<string, string>).Authorization).toBe("Bearer at");
    const raw = Buffer.from(JSON.parse(String(sendCall[1].body)).raw, "base64url").toString("utf8");
    expect(raw).toContain("To: admin@example.test");
    expect(raw).toContain("From: CYFSA Navigator <sender@example.test>");
  });

  it("returns false on a token error, a send error, or a network failure", async () => {
    const tokenFail = createAlertPort(cfg, (async () => jsonResponse({}, 400)) as unknown as typeof fetch);
    expect(await tokenFail.send("s", "t")).toBe(false);
    const sendFail = createAlertPort(cfg, (async (url: string) =>
      url.includes("oauth2") ? jsonResponse({ access_token: "at" }) : jsonResponse({}, 500)) as unknown as typeof fetch);
    expect(await sendFail.send("s", "t")).toBe(false);
    const down = createAlertPort(cfg, (async () => { throw new Error("network"); }) as unknown as typeof fetch);
    expect(await down.send("s", "t")).toBe(false);
  });
});
