// TypeScript port of the pure parts of legal-intelligence-engine/src/kb/ingestion.py.
// Learning-queue writes and promotions move to D1 and are not ported here. This module has
// the source-authority check and the promotion decision, which are the rules that keep
// unverified material out of the authoritative KB.
// Behaviour is pinned by fixtures/ingestion.golden.json, exported from the Python engine.

/** Removes trailing dots with a linear scan. A regex such as /\.+$/ backtracks on long runs of dots. */
function stripTrailingDots(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 46) end--;
  return value.slice(0, end);
}

export const ALLOWED_OFFICIAL_DOMAINS: readonly string[] = [
  "ontario.ca",
  "laws-lois.justice.gc.ca",
  "decisions.scc-csc.ca",
  "scc-csc.ca",
  "ontariocourts.ca",
  "canlii.org",
  "tribunalsontario.ca",
  "ocswssw.org",
  "lso.ca",
  "ombudsman.on.ca",
  "ipc.on.ca",
  "oacas.org",
];

/**
 * True only for an http(s) URL whose hostname is an allow-listed domain or a subdomain of one.
 * Matches the Python engine's hostname check (legal-intelligence-engine/src/kb/ingestion.py).
 * The earlier substring check accepted look-alikes such as https://example.com/ontario.ca and
 * https://lso.ca.phish.net/, so it was replaced. That is a deliberate deviation from the
 * original Python behaviour, and the golden fixture was regenerated from the fixed Python code.
 */
export function isAuthoritativeUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  const host = stripTrailingDots(parsed.hostname.toLowerCase());
  if (!host) return false;
  return ALLOWED_OFFICIAL_DOMAINS.some((d) => host === d || host.endsWith("." + d));
}
