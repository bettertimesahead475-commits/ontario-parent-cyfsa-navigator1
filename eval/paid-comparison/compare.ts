// Offline: reads a saved comparison result (outside the repository) and compares findings arm by arm with the
// finding-level comparator. No network, no provider, no cost.
//   npx tsx eval/paid-comparison/compare.ts ../paid-comparison-stage2.json
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

/**
 * Results live outside the repository, in its parent folder (the harness refuses to write them inside it). The input
 * must be a .json file there; the full comparison (with finding quotations) is written next to it, never logged.
 */
export function resolveResultsPath(arg: string, repoRoot: string): string {
  const base = path.resolve(repoRoot, "..");
  const full = path.resolve(base, path.basename(String(arg ?? "")));
  if (!full.startsWith(base + path.sep) || !full.endsWith(".json")) {
    throw new Error("Refused: give the results file name (a .json file in the repository's parent folder).");
  }
  return full;
}

const isEntryPoint = (() => {
  try { return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
})();
if (isEntryPoint) {
  const file = resolveResultsPath(process.argv[2], process.cwd());
  const result = JSON.parse(readFileSync(file, "utf8")) as ComparisonResult;
  const pairs = summarize(result);
  const out = file.slice(0, -".json".length) + ".compare.json";
  writeFileSync(out, JSON.stringify({ kind: result.kind, spentUsd: result.spentUsd, pairs }, null, 2));
  // Console: counts only, no finding text.
  console.log(JSON.stringify({
    kind: result.kind, spentUsd: result.spentUsd, written: path.basename(out),
    pairs: pairs.map((p) => ({ baseline: p.baseline, candidate: p.candidate, matched: p.matched, materialOmissions: p.materialOmissions.length, additions: p.additions, severityChanges: p.severityChanges, supportedToOverstated: p.supportedToOverstated, legalReferenceChanges: p.legalReferenceChanges, wallClockMs: p.wallClockMs })),
  }, null, 2));
}
