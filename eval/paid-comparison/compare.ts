// Offline: reads a saved comparison result (outside the repository) and compares findings arm by arm with the
// finding-level comparator. No network, no provider, no cost.
//   npx tsx eval/paid-comparison/compare.ts ../paid-comparison-stage2.json
import { readFileSync } from "node:fs";
import type { ArmResult, ComparisonResult } from "./harness";
import { compareFindings, materialOmissions } from "./finding-compare";

export interface PairSummary {
  baseline: string;
  candidate: string;
  matched: number;
  materialOmissions: { category: string; severity: string; quote: string }[];
  additions: number;
  severityChanges: number;
  supportedToOverstated: number;
  legalReferenceChanges: number;
  wallClockMs: { baseline: number; candidate: number };
}

const label = (a: ArmResult) => `${a.arm}#${a.repetition}`;

/**
 * Pairs every candidate arm with the baseline arm of the same repetition, and the baseline with itself across
 * repetitions (the noise floor: what a re-run of the same configuration changes).
 */
export function summarize(result: ComparisonResult, baselineArm = "sectioned-standard"): PairSummary[] {
  const done = result.arms.filter((a) => a.status === "completed" && Array.isArray(a.findings));
  const pair = (b: ArmResult, c: ArmResult): PairSummary => {
    const diff = compareFindings(b.findings!, c.findings!);
    return {
      baseline: label(b), candidate: label(c), matched: diff.matched,
      materialOmissions: materialOmissions(diff).map((f) => ({ category: f.category, severity: f.severity, quote: f.quote })),
      additions: diff.additions.length, severityChanges: diff.severityChanges.length,
      supportedToOverstated: diff.supportedToOverstated, legalReferenceChanges: diff.legalReferenceChanges.length,
      wallClockMs: { baseline: b.wallClockMs, candidate: c.wallClockMs },
    };
  };
  const out: PairSummary[] = [];
  const baselines = done.filter((a) => a.arm === baselineArm);
  for (const c of done.filter((a) => a.arm !== baselineArm)) {
    const b = baselines.find((x) => x.repetition === c.repetition) ?? baselines[0];
    if (b) out.push(pair(b, c));
  }
  for (let i = 1; i < baselines.length; i++) out.push(pair(baselines[0], baselines[i]));
  return out;
}

if (process.argv[1] && /paid-comparison[\/]compare\.ts$/.test(process.argv[1])) {
  const file = process.argv[2];
  if (!file) { console.error("Usage: compare.ts <results.json>"); process.exit(1); }
  const result = JSON.parse(readFileSync(file, "utf8")) as ComparisonResult;
  console.log(JSON.stringify({ kind: result.kind, spentUsd: result.spentUsd, pairs: summarize(result) }, null, 2));
}
