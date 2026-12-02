import { classifyCitation, resolveBundledCyfsaKey } from "../../shared/citationVerification";
// The bundled statute text (verbatim quotations and notes) now lives in one shared module. See that file for the
// source and the consolidation-period caveat. A citation with no entry there has no text in the app, and the screen says so.
import { BUNDLED_STATUTE_ENTRIES, type BundledStatuteEntry } from "../../shared/cyfsaBundledText";
export { BUNDLED_STATUTE_ENTRIES, STATUTE_ROOT_URL } from "../../shared/cyfsaBundledText";
export type { BundledStatuteEntry } from "../../shared/cyfsaBundledText";

/**
 * Maps a citation to a bundled entry. Only a citation the shared classifier matches to the internal reference text
 * (a CYFSA citation naming a single verified section or a verified clause pinpoint within a bundled section) returns
 * an entry. Other Acts, regulations, mixed citations and unlisted sections return null, so their text is never shown
 * as if it were the CYFSA's.
 */
export function findBundledStatute(citation: string): BundledStatuteEntry | null {
  const c = classifyCitation(citation);
  if (c.status !== "INTERNAL_REFERENCE_MATCH" || c.sections.length !== 1) return null;
  const resolvedKey = resolveBundledCyfsaKey(c.sections[0]);
  if (!resolvedKey) return null;
  return BUNDLED_STATUTE_ENTRIES[resolvedKey] ?? null;
}

export interface StatuteDetails {
  title: string;
  subtitle: string;
  /** Verbatim bundled text, or null when the app holds none for this citation. */
  exactText: string | null;
  explanation: string;
}

export function statuteDetailsFor(citation: string): StatuteDetails {
  const entry = findBundledStatute(citation);
  if (entry) {
    return { title: entry.citation, subtitle: entry.heading, exactText: entry.text, explanation: entry.note };
  }
  return {
    title: citation,
    subtitle: "No bundled text",
    exactText: null,
    explanation: "The app holds no text for this citation, so it has not been checked against the statute. Confirm it with counsel.",
  };
}
