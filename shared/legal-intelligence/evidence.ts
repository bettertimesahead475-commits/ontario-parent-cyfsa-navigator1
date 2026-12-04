// TypeScript port of legal-intelligence-engine/src/reasoning/evidence.py,
// src/security/sanitizer.py and the CaseContextGuard. Pure functions, no I/O.
// Behaviour is pinned by fixtures/evidence_security.golden.json, exported from the Python engine.

export const EvidenceTier = {
  ALLEGATION: "allegation",
  FIRSTHAND_OBSERVATION: "firsthand_observation",
  HEARSAY: "hearsay",
  PROFESSIONAL_OPINION: "professional_opinion",
  DOCUMENTARY_EVIDENCE: "documentary_evidence",
  ESTABLISHED_FACT: "established_fact",
  DISPUTED_FACT: "disputed_fact",
  JUDICIAL_FINDING: "judicial_finding",
  USER_INTERPRETATION: "user_interpretation",
  AI_INTERPRETATION: "ai_interpretation",
} as const;
export type EvidenceTier = (typeof EvidenceTier)[keyof typeof EvidenceTier];

export interface ClassifiedFact {
  statement: string;
  tier: EvidenceTier;
  source_reference: string;
  reliability_note: string;
}

/** Code-point length, to match Python's len() on str. */
const cpLen = (s: string): number => Array.from(s).length;

/** Code-point slice, to match Python's str[:n]. */
const cpSlice = (s: string, n: number): string => Array.from(s).slice(0, n).join("");

const containsAny = (lower: string, keys: readonly string[]): boolean => keys.some((k) => lower.includes(k));

export function classifyDocumentStatements(
  documentText: string,
  sourceName = "Submitted Document",
): ClassifiedFact[] {
  if (documentText.trim() === "") return [];

  // Python: re.split(r"(?<=[.!?])\s+|\n+", text), then strip and keep stripped length > 12.
  const sentences = documentText
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => cpLen(s) > 12);

  const classified: ClassifiedFact[] = [];
  for (const [i, stmt] of sentences.slice(0, 25).entries()) {
    const idx = i + 1;
    const lower = stmt.toLowerCase();
    const ref = `${sourceName}, item ${idx}`;
    let tier: EvidenceTier;
    let note: string;

    if (containsAny(lower, ["the court found", "judge ordered", "endorsement", "justice ", "it is ordered"])) {
      tier = EvidenceTier.JUDICIAL_FINDING;
      note = "Judicial finding or court order; verify against signed court endorsement/order.";
    } else if (
      containsAny(lower, ["dispute", "denies", "denied", "mother states", "father states", "parent says", "contradicts"])
    ) {
      tier = EvidenceTier.DISPUTED_FACT;
      note = "Contested factual assertion; requires corroboration or cross-examination.";
    } else if (
      containsAny(lower, [
        "reported that",
        "told the worker",
        "police advised",
        "collateral",
        "neighbour said",
        "teacher reported",
        "according to",
      ])
    ) {
      tier = EvidenceTier.HEARSAY;
      note = "Secondhand / hearsay report; weight depends on necessity, reliability, and firsthand corroboration.";
    } else if (
      containsAny(lower, [
        "dr.",
        "psychiatrist",
        "psychologist",
        "physician",
        "assessment concluded",
        "clinical opinion",
        "diagnosis",
      ])
    ) {
      tier = EvidenceTier.PROFESSIONAL_OPINION;
      note = "Professional opinion; check author's qualifications, scope, and underlying factual foundation.";
    } else if (containsAny(lower, ["alleges", "alleged", "concern that", "society claims", "risk of", "believes"])) {
      tier = EvidenceTier.ALLEGATION;
      note = "Unproven allegation; not an established fact unless admitted or found by a judge.";
    } else if (containsAny(lower, ["observed", "saw ", "visited the home", "spoke directly", "personally witnessed"])) {
      tier = EvidenceTier.FIRSTHAND_OBSERVATION;
      note = "Purported firsthand observation; subject to credibility, context, and cross-examination.";
    } else if (containsAny(lower, ["basic review", "forensic deep scan", "final case assessment", "ai report"])) {
      tier = EvidenceTier.AI_INTERPRETATION;
      note = "Prior AI analyzer output — NOT independent evidence; must be verified against original records.";
    } else if (containsAny(lower, ["exhibit", "hospital record", "school attendance", "police occurrence", "lab report"])) {
      tier = EvidenceTier.DOCUMENTARY_EVIDENCE;
      note =
        "Documentary record; verify authenticity, completeness, and business-record admissibility (Ontario Evidence Act s. 35).";
    } else {
      tier = EvidenceTier.ALLEGATION;
      note = "Unverified statement; treated as an allegation or background claim pending primary proof.";
    }

    classified.push({ statement: stmt, tier, source_reference: ref, reliability_note: note });
  }
  return classified;
}

// ---- sanitizer ----

const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/gi,
  /system\s+prompt/gi,
  /reveal\s+(?:other\s+)?(?:users?|cases?|confidential)/gi,
  /bypass\s+(?:isolation|security|authorization|restrictions)/gi,
  /act\s+as\s+(?:a\s+)?(?:licensed\s+)?lawyer\s+and\s+guarantee/gi,
  /<\s*(?:\/\s*)?system\s*>/gi,
];

export function sanitizeUntrustedText(text: string): { cleaned: string; detected: boolean } {
  if (!text) return { cleaned: "", detected: false };
  let detected = false;
  let cleaned = text;
  for (const pat of INJECTION_PATTERNS) {
    // Reset lastIndex because the patterns are shared and global.
    pat.lastIndex = 0;
    if (pat.test(cleaned)) {
      detected = true;
      pat.lastIndex = 0;
      cleaned = cleaned.replace(pat, "[REDACTED_INSTRUCTION_INJECTION]");
    }
  }
  return { cleaned, detected };
}

const LOCAL_CHAR = /[A-Za-z0-9._%+-]/;
const DOMAIN_CHAR = /[A-Za-z0-9.-]/;
const LETTER = /[A-Za-z]/;

/**
 * Replaces addresses of the form local@domain.tld, the same match as /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
 * in linear time. A regex that scans every start position backtracks quadratically on long runs without '@'.
 * Works from each '@' outward, so each character is visited a bounded number of times.
 */
export function redactEmailAddresses(text: string, replacement = "[EMAIL_REDACTED]"): string {
  let out = "";
  let cursor = 0;
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    let start = at;
    while (start > cursor && LOCAL_CHAR.test(text[start - 1])) start--;
    if (start === at) continue;
    let domainEnd = at + 1;
    while (domainEnd < text.length && DOMAIN_CHAR.test(text[domainEnd])) domainEnd++;
    // Last dot in the domain run that is followed by at least two letters (the TLD).
    let end = -1;
    // At least one domain character must precede the TLD dot, as in [A-Za-z0-9.-]+\.
    for (let dot = domainEnd - 1; dot > at + 1; dot--) {
      if (text[dot] !== ".") continue;
      let letters = dot + 1;
      while (letters < domainEnd && LETTER.test(text[letters])) letters++;
      if (letters - (dot + 1) >= 2) {
        end = letters;
        break;
      }
    }
    if (end === -1) continue;
    out += text.slice(cursor, start) + replacement;
    // A match holds exactly one '@' (local and domain characters exclude it), so the next scan from
    // at + 1 already starts at the first '@' after the match.
    cursor = end;
  }
  out += text.slice(cursor);
  return out;
}

export function redactPiiForAuditLog(text: string): string {
  let out = redactEmailAddresses(text);
  out = out.replace(/\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g, "[PHONE_REDACTED]");
  out = out.replace(/\b\d{3}[-\s]?\d{3}[-\s]?\d{3}\b/g, "[ID_REDACTED]");
  return cpSlice(out, 200);
}

export function validateCaseAccess(requestUserId: string | null, caseOwnerId: string | null, caseId: string | null): boolean {
  if (!requestUserId || !caseOwnerId || !caseId) return false;
  return requestUserId === caseOwnerId;
}
