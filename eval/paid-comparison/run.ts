// PAID. Do not run without the owner's written approval of the ceiling.
// Usage (owner-approved only):
//   PAID_COMPARISON_AUTHORIZED=approved-usd-<cap> ANTHROPIC_API_KEY=... \
//   npx tsx eval/paid-comparison/run.ts --doc <synthetic.txt> --out <path outside the repo>.json --cap <USD> \
//     [--arms sectioned-standard,sectioned-compact,consolidated] [--model claude-opus-5]
// The document must be synthetic (no customer data). Results contain metrics only, labelled REAL.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createCloudflareGenerateFn } from "../../functions/api/_analyzer-model-adapter";
import { ARMS, assertAuthorized, runComparison, type ArmId } from "./harness";

export function parseArgs(argv: string[]): { doc: string; out: string; cap: number; arms: ArmId[]; model: string; syntheticConfirmed: boolean; saveFindings: boolean } {
  const get = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
  const arms = (get("arms") ?? "sectioned-standard,sectioned-compact,consolidated").split(",").map((a) => a.trim()) as ArmId[];
  for (const a of arms) if (!(a in ARMS)) throw new Error(`Unknown arm ${a}`);
  const repeat = Math.max(1, Math.min(3, Math.floor(Number(get("repeat") ?? 1)) || 1));
  // Repetitions are interleaved (A B C A B C) so slow periods at the provider do not fall on one arm.
  const ordered = Array.from({ length: repeat }, () => arms).flat();
  return { doc: get("doc") ?? "", out: get("out") ?? "", cap: Number(get("cap")), arms: ordered, model: get("model") ?? "claude-opus-5", syntheticConfirmed: argv.includes("--synthetic-document"), saveFindings: argv.includes("--save-findings") };
}

/** Results and documents stay out of the repository (control 5). */
export function assertOutsideRepo(file: string, repoRoot: string): void {
  const rel = path.relative(path.resolve(repoRoot), path.resolve(file));
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) throw new Error("Refused: --out must be outside the repository.");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  assertAuthorized(process.env, args.cap);
  if (!args.syntheticConfirmed) throw new Error("Refused: pass --synthetic-document to confirm the document is synthetic.");
  if (!args.doc || !args.out) throw new Error("Refused: --doc and --out are required.");
  assertOutsideRepo(args.out, process.cwd());
  const documentText = readFileSync(args.doc, "utf8");
  const generate = createCloudflareGenerateFn({ ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, ANTHROPIC_API_URL: process.env.ANTHROPIC_API_URL });
  const result = await runComparison({ kind: "REAL", arms: args.arms, documentText, generate, model: args.model, capUsd: args.cap, saveFindings: args.saveFindings && args.syntheticConfirmed });
  writeFileSync(args.out, JSON.stringify({ ...result, documentChars: documentText.length, model: args.model, ranAt: new Date().toISOString() }, null, 2));
  console.log(JSON.stringify({ kind: result.kind, spentUsd: result.spentUsd, capUsd: result.capUsd, arms: result.arms.map((a) => ({ arm: a.arm, status: a.status, wallClockMs: a.wallClockMs, calls: a.calls })) }));
}

if (process.argv[1] && /paid-comparison[\\/]run\.ts$/.test(process.argv[1])) {
  main().catch((e) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
}
