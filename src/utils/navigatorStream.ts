/**
 * Client for POST /api/v2/navigator-chat. Reads the server-sent event stream and hands each event to the caller.
 */
import { apiFetch } from "./api";
import { sseEvents } from "../../shared/navigator-ai/providers";
import type { NavigatorEvent } from "../../shared/navigator-ai/orchestrator";

export type { NavigatorEvent };

export interface NavigatorChatBody {
  message: string;
  session_id?: string | null;
  case_id?: string | null;
  case_consent?: boolean;
  regenerate?: boolean;
  edit?: boolean;
  voice?: boolean;
  history?: Array<{ role: "user" | "assistant"; content: string }>;
}

export type StreamOutcome =
  | { ok: true }
  | { ok: false; status: number; code: string; message: string };

export async function streamNavigatorChat(
  body: NavigatorChatBody,
  options: { signal: AbortSignal; onEvent: (e: NavigatorEvent) => void; fetcher?: typeof apiFetch },
): Promise<StreamOutcome> {
  const res = await (options.fetcher ?? apiFetch)("/api/v2/navigator-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify(body),
    signal: options.signal,
  });
  if (!res.ok || !res.body || !(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const err = await res.json().catch(() => null) as { error?: string; message?: string } | null;
    return { ok: false, status: res.status, code: err?.error ?? "REQUEST_FAILED", message: err?.message ?? (res.status === 404 ? "The assistant is not turned on yet." : "The assistant could not answer just now.") };
  }
  for await (const { data } of sseEvents(res.body)) {
    try {
      options.onEvent(JSON.parse(data) as NavigatorEvent);
    } catch { /* ignore a malformed record */ }
  }
  return { ok: true };
}
