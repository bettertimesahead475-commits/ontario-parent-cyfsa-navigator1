/**
 * One availability gate for every Legal Assistant entry point (navigation, route, case workspace, pricing).
 *
 * The client flag only decides whether entry points are shown. The server still decides whether an answer is
 * possible: it returns 404 while LEGAL_CHAT_ENABLED is off and 503 until its store and knowledge base are confirmed.
 * Turning the client flag on therefore does not by itself make the assistant answer.
 *
 * Read at call time, not at module load, so tests can change the flag.
 */
export const LEGAL_ASSISTANT_PATH = "/legal-chat";

export const LEGAL_ASSISTANT_PRICING_LINE =
  "Legal Assistant: answers with verified legal sources, and says when a source could not be verified.";

export function isLegalAssistantEnabled(flag: unknown = import.meta.env.VITE_LEGAL_CHAT_ENABLED): boolean {
  return flag === "true";
}

/** The conversational Navigator assistant replaces the Legal Assistant page at the same path when this flag is "true". */
export function isNavigatorAssistantEnabled(flag: unknown = import.meta.env.VITE_NAVIGATOR_CHAT_ENABLED): boolean {
  return flag === "true";
}

/** A top-level navigation group, shown only when the assistant is enabled. Empty otherwise, so nothing is hidden behind a dead link. */
export function legalAssistantNavGroup(enabled: boolean): Array<{ name: string; path: string; children: Array<{ name: string; path: string }> }> {
  return enabled
    ? [{ name: "Legal Assistant", path: LEGAL_ASSISTANT_PATH, children: [{ name: "Legal Assistant", path: LEGAL_ASSISTANT_PATH }] }]
    : [];
}
