/**
 * One availability gate for every Legal Assistant entry point (navigation, route, case workspace, pricing).
 *
 * The client flag only decides whether entry points are shown. The page itself is the Case Assistant
 * (POST /api/case-assistant), and the server still decides whether an answer is possible: it needs the AI key, and
 * its daily message caps (CASE_ASSISTANT_DAILY_LIMIT, CASE_ASSISTANT_GUEST_DAILY_LIMIT) can switch it off.
 *
 * Read at call time, not at module load, so tests can change the flag.
 */
export const LEGAL_ASSISTANT_PATH = "/legal-chat";

export const LEGAL_ASSISTANT_PRICING_LINE =
  "Legal Assistant: an AI you can talk to about anything, which uses your analysed documents and Ontario law when they help and shows where each answer comes from.";

export function isLegalAssistantEnabled(flag: unknown = import.meta.env.VITE_LEGAL_CHAT_ENABLED): boolean {
  return flag === "true";
}

/** A top-level navigation group, shown only when the assistant is enabled. Empty otherwise, so nothing is hidden behind a dead link. */
export function legalAssistantNavGroup(enabled: boolean): Array<{ name: string; path: string; children: Array<{ name: string; path: string }> }> {
  return enabled
    ? [{ name: "Legal Assistant", path: LEGAL_ASSISTANT_PATH, children: [{ name: "Legal Assistant", path: LEGAL_ASSISTANT_PATH }] }]
    : [];
}
