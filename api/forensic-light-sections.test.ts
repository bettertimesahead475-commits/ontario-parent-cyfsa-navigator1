import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LIGHT_SECTION_KEYS, modelForSection, runSectionedAnalysis } from "./services/analyzerSections";
import { forensicSectionModels } from "../functions/api/analyze";
import { COMPLETE_ANALYSIS, VERIFICATION_RESULT, completeVerification, isVerificationRequest } from "./analyzerTestFixtures";

describe("ANALYZER_FORENSIC_LIGHT_SECTIONS: a lighter model only where legal reasoning is not the task", () => {
  it("only overview, chronology, guidance and timeline may be light; red flags and thresholds never are", () => {
    expect([...LIGHT_SECTION_KEYS].sort()).toEqual(["chronology", "guidance", "overview", "timeline"]);
    const opts: any = { primaryModel: "claude-opus-5", sectionModels: { redFlags: "claude-sonnet-5", thresholds: "claude-sonnet-5", chronology: "claude-sonnet-5" } };
    expect(modelForSection(opts, "redFlags")).toBe("claude-opus-5");
    expect(modelForSection(opts, "thresholds")).toBe("claude-opus-5");
    expect(modelForSection(opts, "chronology")).toBe("claude-sonnet-5");
  });

  it("parses the setting strictly: unknown and non-light names are ignored; unset means all Opus", () => {
    expect(forensicSectionModels(undefined, "claude-sonnet-5")).toEqual({});
    expect(forensicSectionModels(" chronology, redFlags ,thresholds,guidance,bogus", "claude-sonnet-5")).toEqual({ chronology: "claude-sonnet-5", guidance: "claude-sonnet-5" });
  });

  it("runs the light sections on the light model, everything else and verification on Opus, and attributes usage per model", async () => {
    const calls: { stage: string; model: string }[] = [];
    const generate = async (params: any, model: string) => {
      calls.push({ stage: params.stage, model });
      const body = isVerificationRequest(params) ? completeVerification(VERIFICATION_RESULT as any, params) : COMPLETE_ANALYSIS;
      return { text: JSON.stringify(body), usage: { input_tokens: 10, output_tokens: 5 }, model, durationMs: 0, stopReason: "end_turn" };
    };
    const run = await runSectionedAnalysis({ mode: "full", documentText: "Synthetic affidavit text.", primaryModel: "claude-opus-5", verificationModel: "claude-opus-5", requestId: "light", deadlineAt: Date.now() + 60_000, generate: generate as any, sectionModels: { chronology: "claude-sonnet-5", overview: "claude-sonnet-5" } });
    const modelOf = (stage: string) => calls.find((c) => c.stage === stage)?.model;
    expect(modelOf("section:chronology")).toBe("claude-sonnet-5");
    expect(modelOf("section:overview")).toBe("claude-sonnet-5");
    for (const stage of ["section:redFlags", "section:thresholds", "section:guidance", "section:timeline", "forensic_verification"]) expect(modelOf(stage)).toBe("claude-opus-5");
    expect(run.usageByModel["claude-sonnet-5"]).toEqual({ input_tokens: 20, output_tokens: 10 });
  });

  it("analyze.ts records the per-section models in the report metadata and in the checkpoint version", () => {
    const src = readFileSync("functions/api/analyze.ts", "utf8");
    expect(src).toContain("sectionModelsUsed: sectionModels");
    expect(src).toContain("...(m === 'full' && Object.keys(forensicConfig).length ? { forensicConfig } : {})");
    // The consolidated pipeline ignores per-section models, so none are applied or recorded there.
    expect(src).toContain("isForensic && env.ANALYZER_FORENSIC_PIPELINE !== 'consolidated' ? forensicSectionModels(");
  });
});
