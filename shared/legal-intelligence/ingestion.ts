// TypeScript port of the pure parts of legal-intelligence-engine/src/kb/ingestion.py.
// Learning-queue writes and promotions move to D1 and are not ported here. This module has
// the source-authority check and the promotion decision, which are the rules that keep
// unverified material out of the authoritative KB.
// Behaviour is pinned by fixtures/ingestion.golden.json, exported from the Python engine.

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
 * Substring test against the allow-list, matching the Python engine exactly.
 * Note: this is a substring check, so it is weaker than a hostname check (for example,
 * "https://example.com/ontario.ca" passes). Changing it is a behaviour change and needs a
 * fixture update, so it is not done in this port.
 */
export function isAuthoritativeUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return ALLOWED_OFFICIAL_DOMAINS.some((d) => lower.includes(d));
}
