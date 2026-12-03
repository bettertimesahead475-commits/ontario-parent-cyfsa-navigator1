// Fetch-based Gmail REST client (replaces googleapis). Uses a refresh token stored as a Worker secret.
import type { GmailMessage, GmailPort } from "./types";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const GMAIL_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";

export interface GmailCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export function decodeBase64UrlToUtf8(data: string): string {
  const b64 = data.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder("utf-8").decode(bytes);
}

export async function fetchAccessToken(creds: GmailCredentials, fetchFn: typeof fetch = fetch): Promise<string> {
  const body = new URLSearchParams({
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    refresh_token: creds.refreshToken,
    grant_type: "refresh_token",
  });
  const res = await fetchFn(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) {
    // Do not include the response body: it can echo credential-related details.
    throw Object.assign(new Error(`Gmail token refresh failed (HTTP ${res.status}).`), { statusCode: 503 });
  }
  const json = (await res.json()) as { access_token?: string };
  if (!json.access_token) throw new Error("Gmail token refresh returned no access token.");
  return json.access_token;
}

export function createGmailPort(accessToken: string, fetchFn: typeof fetch = fetch): GmailPort {
  const call = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const res = await fetchFn(`${GMAIL_BASE}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    if (!res.ok) throw new Error(`Gmail API ${init.method || "GET"} ${path.split("?")[0]} failed (HTTP ${res.status}).`);
    return (await res.json()) as T;
  };

  return {
    async listMessages(query, maxResults) {
      const params = new URLSearchParams({ q: query, maxResults: String(maxResults) });
      const data = await call<{ messages?: { id: string }[] }>(`/messages?${params.toString()}`);
      return data.messages || [];
    },
    async getMessage(id) {
      return call<GmailMessage>(`/messages/${encodeURIComponent(id)}?format=full`);
    },
    async listLabels() {
      const data = await call<{ labels?: { id?: string; name?: string }[] }>("/labels");
      return data.labels || [];
    },
    async createLabel(name) {
      const created = await call<{ id?: string }>("/labels", {
        method: "POST",
        body: JSON.stringify({ name, labelListVisibility: "labelShow", messageListVisibility: "show" }),
      });
      if (!created.id) throw new Error("Gmail label create returned no id.");
      return created.id;
    },
    async addLabel(messageId, labelId) {
      await call(`/messages/${encodeURIComponent(messageId)}/modify`, {
        method: "POST",
        body: JSON.stringify({ addLabelIds: [labelId] }),
      });
    },
  };
}
