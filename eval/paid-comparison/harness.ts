// Paid comparison harness (engineering/reviews/paid-comparison-budget-20261128.md, section 6 controls).
// - One shared spend ledger for the whole comparison (withJobBudget + in-memory store): every call reserves its worst case
//   (input estimate + max_tokens at the rate card) before it is sent; a call that would pass the cap is never sent.
// - Pipelines are called directly, one run per arm: no queue, so no redelivery multiplier.
// - No cross-arm fallback: a failed arm is recorded as failed and the next arm starts on its own.
// - A budget refusal stops the whole comparison.
// - Results hold metrics only: no document text and no model output (control 5).
import { runSectionedAnalysis, type GenerateFn, type SectionRunOptions, type SectionRunResult } from "../../api/services/analyzerSections";
import { runConsolidatedForensic } from "../../api/services/consolidatedForensic";
import { withJobBudget } from "../../functions/api/_job-budget-generate";
import { createMemoryLedgerStore } from "../../functions/api/_job-usage-ledger";
import { committed } from "../../shared/analysisBudget";

export type MeasurementKind = "REAL" | "SIMULATED";
export type ArmId = "sectioned-standard" | "sectioned-compact" | "sectioned-compact-split" | "sectioned-compact-split-light" | "consolidated";

export const ARMS: Record<ArmId, { pipeline: "sectioned" | "consolidated"; outputProfile: "standard" | "compact"; description: string; maxConcurrency?: number; redFlagParts?: 2; chronologyParts?: 2; lightSections?: boolean }> = {
  "sectioned-standard": { pipeline: "sectioned", outputProfile: "standard", description: "Production today: 6 sections + Opus verification" },
  "sectioned-compact": { pipeline: "sectioned", outputProfile: "compact", description: "ANALYZER_FORENSIC_OUTPUT=compact" },
  "sectioned-compact-split": { pipeline: "sectioned", outputProfile: "compact", maxConcurrency: 6, redFlagParts: 2, chronologyParts: 2, description: "compact + red flags and chronology in two parts each (per-part verification) + FORENSIC_SECTION_CONCURRENCY=6" },
  "sectioned-compact-split-light": { pipeline: "sectioned", outputProfile: "compact", maxConcurrency: 6, redFlagParts: 2, chronologyParts: 2, lightSections: true, description: "compact-split + overview, chronology, guidance, timeline on claude-sonnet-5 (red flags, thresholds, verification on Opus)" },
  consolidated: { pipeline: "consolidated", outputProfile: "standard", description: "ANALYZER_FORENSIC_PIPELINE=consolidated" },
};

export interface CallRecord {
  arm: ArmId;
  stage: string;
  model: string;
  startMs: number;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  stopReason: string | null;
  outcome: "ok" | "error";
  errorCode?: string;
}

export interface ArmResult {
  arm: ArmId;
  /** 1-based repetition of this arm within the comparison (arms may be listed more than once). */
  repetition: number;
  kind: MeasurementKind;
  status: "completed" | "failed" | "budget_stopped" | "not_run";
  errorCode?: string;
  wallClockMs: number;
  calls: number;
  /** Cap minus committed spend (settled + open reservations) when the arm started. */
  capHeadroomUsdBeforeArm?: number;
  sectionTimingsMs?: Record<string, number>;
  usageByModel?: SectionRunResult["usageByModel"];
  quality?: QualityMetrics;
  /** Only with saveFindings (synthetic documents): what each finding is, so a lost finding can be identified. */
  findings?: FindingIdentity[];
}

export interface FindingIdentity { category: string; severity: string; classification: string; quote: string; legalReference: string; verdict: string | null; removed: boolean }

export function findingIdentities(report: Record<string, any>): FindingIdentity[] {
  const one = (f: any, removed: boolean): FindingIdentity => ({ category: String(f.category ?? ""), severity: String(f.severity ?? ""), classification: String(f.evidenceClassification ?? ""), quote: String(f.phraseDetected ?? "").slice(0, 160), legalReference: String(f.legalReference ?? "").slice(0, 80), verdict: f.forensicVerification?.verdict ?? (removed ? "UNSUPPORTED" : null), removed });
  const kept = Array.isArray(report.redFlags) ? report.redFlags.map((f: any) => one(f, false)) : [];
  const removed = Array.isArray(report.auditTrail?.unsupportedFindings) ? report.auditTrail.unsupportedFindings.map((f: any) => one(f, true)) : [];
  return [...kept, ...removed];
}

export interface QualityMetrics {
  redFlags: number;
  quotesVerified: number;
  verificationStatus: string | null;
  verdicts: Record<string, number>;
  removedByVerification: number;
  citationStatuses: Record<string, number>;
  thresholdCitationStatuses: Record<string, number>;
  timelineCitationStatuses: Record<string, number>;
  chronologyEntries: number;
  guidanceItems: number;
  thresholds: number;
  outputCharsBySection: Record<string, number>;
}

/** Deterministic, text-free quality signals. Scoring of substance is done by the human review, not here. */
export function qualityOf(report: Record<string, any>): QualityMetrics {
  const flags: any[] = Array.isArray(report.redFlags) ? report.redFlags : [];
  const removed: any[] = Array.isArray(report.auditTrail?.unsupportedFindings) ? report.auditTrail.unsupportedFindings : [];
  const count = (values: unknown[]) => values.reduce<Record<string, number>>((acc, v) => { const k = String(v ?? "none"); acc[k] = (acc[k] ?? 0) + 1; return acc; }, {});
  const len = (v: unknown) => (v === undefined ? 0 : JSON.stringify(v).length);
  return {
    redFlags: flags.length,
    quotesVerified: flags.filter((f) => f.quoteVerified === true).length,
    verificationStatus: report.forensicVerification?.status ?? null,
    // Findings verification judged UNSUPPORTED are moved out of redFlags into auditTrail.unsupportedFindings.
    verdicts: count([...flags.map((f) => f.forensicVerification?.verdict), ...removed.map(() => "UNSUPPORTED")]),
    removedByVerification: removed.length,
    citationStatuses: count(flags.map((f) => f.citationStatus)),
    thresholdCitationStatuses: count((Array.isArray(report.thresholdAnalysis) ? report.thresholdAnalysis : []).map((t: any) => t.citationStatus)),
    timelineCitationStatuses: count((Array.isArray(report.proceduralTimelineViolations) ? report.proceduralTimelineViolations : []).map((t: any) => t.citationStatus)),
    chronologyEntries: Array.isArray(report.chronology) ? report.chronology.length : 0,
    guidanceItems: ["whatToVerify", "whatToAskALawyer", "whatIsMissing", "lawyerCaseBrief"].reduce((n, k) => n + (Array.isArray(report[k]) ? report[k].length : 0), 0),
    thresholds: Array.isArray(report.thresholdAnalysis) ? report.thresholdAnalysis.length : 0,
    outputCharsBySection: {
      overview: len(report.fileSummary) + len(report.evidenceStrengthIndex),
      redFlags: len(report.redFlags),
      chronology: len(report.chronology) + len(report.contradictions),
      guidance: ["whatToVerify", "whatToAskALawyer", "whatIsMissing", "lawyerCaseBrief"].reduce((n, k) => n + len(report[k]), 0),
      thresholds: len(report.thresholdAnalysis),
      timeline: len(report.proceduralTimelineViolations) + len(report.charterAndHumanRightsIssues),
    },
  };
}

export interface ComparisonOptions {
  kind: MeasurementKind;
  arms: ArmId[];
  documentText: string;
  generate: GenerateFn;
  model: string;
  capUsd: number;
  /** Per-arm AI deadline, as production Forensic (default 180 s). */
  armDeadlineMs?: number;
  /** Record finding identities (quotes come from the document): synthetic documents only; never written to the repository. */
  saveFindings?: boolean;
  now?: () => number;
}

export interface ComparisonResult {
  kind: MeasurementKind;
  capUsd: number;
  spentUsd: number;
  inputTokens: number;
  outputTokens: number;
  stoppedByBudget: boolean;
  arms: ArmResult[];
  calls: CallRecord[];
}

/** Only the production Forensic model: its thinking can be disabled, so max_tokens is the true output bound. */
export const ALLOWED_MODELS = new Set(["claude-opus-5"]);

export async function runComparison(opts: ComparisonOptions): Promise<ComparisonResult> {
  if (!ALLOWED_MODELS.has(opts.model)) throw new Error(`Refused: model ${opts.model} is not approved for the paid comparison.`);
  const now = opts.now ?? (() => Date.now());
  const owner = "paid-comparison";
  const store = createMemoryLedgerStore({ currentOwner: () => owner });
  const jobId = "paid-comparison";
  const limits = { maxDeliveries: 1, cumulativeDeadlineMs: 60 * 60 * 1000, maxInputTokens: 10_000_000, maxOutputTokens: 10_000_000, maxCostUsd: opts.capUsd };
  const budgeted = withJobBudget(opts.generate, { store, jobId, workerToken: owner, limits, now });
  const calls: CallRecord[] = [];
  const committedUsd = () => { const st = store.snapshot(jobId); return st ? committed(st).costUsd : 0; };
  const arms: ArmResult[] = [];
  let stoppedByBudget = false;

  const seenArms = new Map<ArmId, number>();
  for (const arm of opts.arms) {
    const repetition = (seenArms.get(arm) ?? 0) + 1;
    seenArms.set(arm, repetition);
    if (stoppedByBudget) { arms.push({ arm, repetition, kind: opts.kind, status: "not_run", wallClockMs: 0, calls: 0 }); continue; }
    const before = calls.length;
    let budgetRefused = false;
    const headroomUsd = opts.capUsd - committedUsd();
    const recording: GenerateFn = async (params, model) => {
      const startMs = now();
      try {
        const r = await budgeted({ ...params, retries: 0 }, model);
        calls.push({ arm, stage: params.stage ?? "unknown", model: r.model ?? model, startMs, durationMs: now() - startMs, inputTokens: r.usage?.input_tokens ?? null, outputTokens: r.usage?.output_tokens ?? null, stopReason: r.stopReason ?? null, outcome: "ok" });
        return r;
      } catch (error: any) {
        if (error?.code === "ANALYSIS_BUDGET_EXHAUSTED") budgetRefused = true;
        calls.push({ arm, stage: params.stage ?? "unknown", model, startMs, durationMs: now() - startMs, inputTokens: null, outputTokens: null, stopReason: null, outcome: "error", errorCode: error?.code ?? error?.name ?? "ERROR" });
        throw error;
      }
    };
    const spec = ARMS[arm];
    const runOpts: SectionRunOptions = {
      mode: "full", documentText: opts.documentText, primaryModel: opts.model, verificationModel: opts.model, generate: recording,
      deadlineAt: now() + (opts.armDeadlineMs ?? 180_000), requestId: `paid-comparison-${arm}`, maxConcurrency: spec.maxConcurrency ?? 3,
      ...(spec.redFlagParts ? { redFlagParts: spec.redFlagParts } : {}),
      ...(spec.chronologyParts ? { chronologyParts: spec.chronologyParts } : {}),
      ...(spec.lightSections ? { sectionModels: { overview: "claude-sonnet-5", chronology: "claude-sonnet-5", guidance: "claude-sonnet-5", timeline: "claude-sonnet-5" } } : {}),
      outputProfile: spec.outputProfile, skipComplianceMatrix: true,
    };
    const t0 = now();
    try {
      const run = spec.pipeline === "consolidated" ? await runConsolidatedForensic(runOpts) : await runSectionedAnalysis(runOpts);
      // A runner can absorb a refused call (verification returns "incomplete"), so a refusal anywhere stops the run.
      if (budgetRefused) stoppedByBudget = true;
      arms.push({ arm, repetition, kind: opts.kind, status: budgetRefused ? "budget_stopped" : "completed", wallClockMs: now() - t0, calls: calls.length - before, capHeadroomUsdBeforeArm: headroomUsd, sectionTimingsMs: run.sectionTimingsMs, usageByModel: run.usageByModel, quality: qualityOf(run.report), ...(opts.saveFindings ? { findings: findingIdentities(run.report) } : {}) });
    } catch (error: any) {
      const budget = error?.code === "ANALYSIS_BUDGET_EXHAUSTED" || budgetRefused;
      if (budget) stoppedByBudget = true;
      arms.push({ arm, repetition, kind: opts.kind, status: budget ? "budget_stopped" : "failed", errorCode: error?.code ?? error?.name ?? "ERROR", wallClockMs: now() - t0, calls: calls.length - before, capHeadroomUsdBeforeArm: headroomUsd });
    }
  }
  const state = store.snapshot(jobId);
  const spent = state ? committed(state) : { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  return { kind: opts.kind, capUsd: opts.capUsd, spentUsd: Math.round(spent.costUsd * 10_000) / 10_000, inputTokens: spent.inputTokens, outputTokens: spent.outputTokens, stoppedByBudget, arms, calls };
}

/**
 * Refuses unless the owner's authorisation names this exact ceiling: PAID_COMPARISON_AUTHORIZED=approved-usd-<cap>.
 * A typo or a stale approval for a different amount cannot start a paid run.
 */
export function assertAuthorized(env: Record<string, string | undefined>, capUsd: number): void {
  if (!Number.isFinite(capUsd) || capUsd <= 0 || capUsd > 50) throw new Error("Refused: the cap must be a positive number of USD, at most 50.");
  if (env.PAID_COMPARISON_AUTHORIZED !== `approved-usd-${capUsd}`) {
    throw new Error(`Refused: set PAID_COMPARISON_AUTHORIZED=approved-usd-${capUsd} only after the owner approves a USD ${capUsd} ceiling.`);
  }
  if (!env.ANTHROPIC_API_KEY) throw new Error("Refused: ANTHROPIC_API_KEY is not set.");
}
