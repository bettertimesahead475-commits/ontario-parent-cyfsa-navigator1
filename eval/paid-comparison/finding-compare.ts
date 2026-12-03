/**
 * Finding-level comparison of two saved analyzer runs (Stage 2 protocol).
 *
 * Input: FindingIdentity arrays produced by the harness with --save-findings on SYNTHETIC documents only.
 * Pure function: no network, no provider, no cost. Compares what each arm found, not only how many.
 *
 * Reported dimensions:
 * - matched pairs (same category and normalised quote);
 * - material omissions: findings in the baseline arm with no match in the candidate arm;
 * - additions: findings only in the candidate arm;
 * - severity changes on matched pairs;
 * - verdict changes on matched pairs, with the direction of change (in particular SUPPORTED to OVERSTATED);
 * - legal-reference changes on matched pairs (citation integrity);
 * - removed (unsupported) findings on each side.
 */
import type { FindingIdentity } from "./harness";

export interface FindingDiff {
  baseline: number;
  candidate: number;
  matched: number;
  omissions: FindingIdentity[];
  additions: FindingIdentity[];
  severityChanges: { category: string; quote: string; from: string; to: string }[];
  verdictChanges: { category: string; quote: string; from: string | null; to: string | null }[];
  overstatedDelta: number;
  supportedToOverstated: number;
  legalReferenceChanges: { category: string; quote: string; from: string; to: string }[];
  removedBaseline: number;
  removedCandidate: number;
}

/** Normalises a quote for matching: case, whitespace, and punctuation are ignored. */
export function quoteKey(quote: string): string {
  return quote.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function keyOf(f: FindingIdentity): string {
  return `${f.category.toLowerCase()}|${quoteKey(f.quote)}`;
}

function count(list: FindingIdentity[], verdict: string): number {
  return list.filter((f) => f.verdict === verdict && !f.removed).length;
}

export function compareFindings(baseline: FindingIdentity[], candidate: FindingIdentity[]): FindingDiff {
  const candidateByKey = new Map<string, FindingIdentity[]>();
  for (const f of candidate) {
    const k = keyOf(f);
    candidateByKey.set(k, [...(candidateByKey.get(k) ?? []), f]);
  }
  const used = new Set<FindingIdentity>();
  const omissions: FindingIdentity[] = [];
  const severityChanges: FindingDiff["severityChanges"] = [];
  const verdictChanges: FindingDiff["verdictChanges"] = [];
  const legalReferenceChanges: FindingDiff["legalReferenceChanges"] = [];
  let matched = 0;

  for (const b of baseline) {
    const pool = candidateByKey.get(keyOf(b)) ?? [];
    const partner = pool.find((c) => !used.has(c));
    if (!partner) {
      omissions.push(b);
      continue;
    }
    used.add(partner);
    matched += 1;
    if (partner.severity !== b.severity) {
      severityChanges.push({ category: b.category, quote: b.quote, from: b.severity, to: partner.severity });
    }
    if (partner.verdict !== b.verdict) {
      verdictChanges.push({ category: b.category, quote: b.quote, from: b.verdict, to: partner.verdict });
    }
    if (partner.legalReference !== b.legalReference) {
      legalReferenceChanges.push({ category: b.category, quote: b.quote, from: b.legalReference, to: partner.legalReference });
    }
  }

  const additions = candidate.filter((c) => !used.has(c));
  return {
    baseline: baseline.length,
    candidate: candidate.length,
    matched,
    omissions,
    additions,
    severityChanges,
    verdictChanges,
    overstatedDelta: count(candidate, "OVERSTATED") - count(baseline, "OVERSTATED"),
    supportedToOverstated: verdictChanges.filter((v) => v.from === "SUPPORTED" && v.to === "OVERSTATED").length,
    legalReferenceChanges,
    removedBaseline: baseline.filter((f) => f.removed).length,
    removedCandidate: candidate.filter((f) => f.removed).length,
  };
}

/**
 * Material omission: a baseline finding with no candidate match, or whose severity dropped, or whose verdict moved to
 * UNSUPPORTED or MISQUOTED. These are the items Stage 2 must review by hand.
 */
export function materialOmissions(diff: FindingDiff): FindingIdentity[] {
  const downgraded = diff.severityChanges
    .filter((s) => s.from !== s.to)
    .map((s) => ({ category: s.category, quote: s.quote, severity: s.from, verdict: null, removed: false, classification: "", legalReference: "" }) as FindingIdentity);
  const droppedVerdict = diff.verdictChanges
    .filter((v) => v.to === "UNSUPPORTED" || v.to === "MISQUOTED")
    .map((v) => ({ category: v.category, quote: v.quote, severity: "", verdict: v.to, removed: false, classification: "", legalReference: "" }) as FindingIdentity);
  return [...diff.omissions, ...downgraded, ...droppedVerdict];
}
