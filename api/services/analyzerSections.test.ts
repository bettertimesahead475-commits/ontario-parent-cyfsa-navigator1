import { describe, expect, it, vi } from "vitest";
import { neutralizeDocumentTags, toStrList } from "./analyzerSections.js";
import { INTERNAL_CYFSA_SECTION_KEYS } from "../../shared/citationVerification";
import { BUNDLED_STATUTE_ENTRIES } from "../../src/utils/statuteReference";
import {
  runSectionedAnalysis,
  parseJsonObject,
  guardCitation,
  verifyQuoteAgainstSource,
  mergeVerification,
  buildSectionPrompt,
  UNVERIFIED_CITATION_NOTE,
  CANONICAL_DISCLAIMER,
  QUICK_SECTIONS,
  FORENSIC_SECTIONS,
  type GenerateFn,
} from "./analyzerSections.js";
import { AnalyzerError, redactDiagnostic } from "./analyzerErrors.js";
import { COMPLETE_ANALYSIS, VERIFICATION_RESULT, completeVerification, isVerificationRequest, requestedSection } from "../analyzerTestFixtures.js";

const DOC = "The worker states that a neighbour told me the child was left alone on March 3, 2026.";

function ok(obj: unknown, stopReason = "end_turn") {
  return { text: JSON.stringify(obj), usage: { input_tokens: 10, output_tokens: 5 }, model: "m", durationMs: 1, stopReason };
}

function responder(report: any = COMPLETE_ANALYSIS, verification: any = VERIFICATION_RESULT): GenerateFn {
  return vi.fn(async (params: any) => ok(isVerificationRequest(params) ? verification : report));
}

const base = (generate: GenerateFn, extra: Partial<Parameters<typeof runSectionedAnalysis>[0]> = {}) => ({
  mode: "fast" as const,
  documentText: DOC,
  primaryModel: "claude-sonnet-5",
  generate,
  deadlineAt: Date.now() + 200_000,
  requestId: "req_test",
  ...extra,
});

describe("runSectionedAnalysis", () => {
  it("assembles a Quick report from four validated sections", async () => {
    const generate = responder();
    const progress: string[] = [];
    const { report, usageByModel } = await runSectionedAnalysis(
      base(generate, { onSectionComplete: (key, _v, done, total) => void progress.push(`${key}:${done}/${total}`) })
    );
    expect(generate).toHaveBeenCalledTimes(QUICK_SECTIONS.length);
    expect(progress).toHaveLength(4);
    expect(progress.map((p) => p.split(":")[1])).toEqual(["1/4", "2/4", "3/4", "4/4"]);
    expect(report.fileSummary).toContain("affidavit");
    expect(report.disclaimer).toBe(CANONICAL_DISCLAIMER); // fixed text, never the model's variant
    expect(report.thresholdAnalysis).toBeUndefined(); // Forensic-only section
    expect(usageByModel["claude-sonnet-5"]).toEqual({ input_tokens: 40, output_tokens: 20 });
  });

  it("recomputes the Evidence Strength Index as the sum of its clamped components", async () => {
    const report = {
      ...COMPLETE_ANALYSIS,
      evidenceStrengthIndex: {
        score: 99,
        components: { ...COMPLETE_ANALYSIS.evidenceStrengthIndex.components, firsthandKnowledge: { score: 500, max: 20 } },
      },
    };
    const { report: out } = await runSectionedAnalysis(base(responder(report)));
    expect(out.evidenceStrengthIndex.components.firsthandKnowledge.score).toBe(20);
    expect(out.evidenceStrengthIndex.score).toBe(20 + 8 + 7 + 8 + 6 + 5 + 4 + 2);
  });

  it("retries a truncated section once with a brevity correction, then succeeds", async () => {
    let redFlagCalls = 0;
    const generate: GenerateFn = vi.fn(async (params: any) => {
      if (requestedSection(params) === "Evidence findings") {
        redFlagCalls++;
        if (redFlagCalls === 1) return ok(COMPLETE_ANALYSIS, "max_tokens");
        expect(JSON.stringify(params.messages)).toContain("cut off because it was too long");
      }
      return ok(COMPLETE_ANALYSIS);
    });
    const { attempts } = await runSectionedAnalysis(base(generate));
    expect(redFlagCalls).toBe(2);
    expect(attempts.redFlags).toBe(2);
  });

  it("fails honestly with AI_RESPONSE_INVALID when a section is still cut off after its retry", async () => {
    const generate: GenerateFn = vi.fn(async (params: any) =>
      requestedSection(params) === "Evidence findings" ? ok(COMPLETE_ANALYSIS, "max_tokens") : ok(COMPLETE_ANALYSIS)
    );
    await expect(runSectionedAnalysis(base(generate))).rejects.toMatchObject({
      code: "AI_RESPONSE_INVALID",
      userMessage: expect.stringMatching(/incomplete/),
    });
  });

  it("retries a section that fails validation, telling the model what was wrong", async () => {
    let guidanceCalls = 0;
    const generate: GenerateFn = vi.fn(async (params: any) => {
      if (requestedSection(params) === "Preparation guidance and questions for counsel") {
        guidanceCalls++;
        if (guidanceCalls === 1) return ok({ ...COMPLETE_ANALYSIS, whatToVerify: [] });
        expect(JSON.stringify(params.messages)).toContain("whatToVerify is empty");
      }
      return ok(COMPLETE_ANALYSIS);
    });
    const { report } = await runSectionedAnalysis(base(generate));
    expect(guidanceCalls).toBe(2);
    expect(report.whatToVerify.length).toBeGreaterThan(0);
  });

  it("does not retry a permanent provider failure and keeps its classification", async () => {
    const permanent = new AnalyzerError("AI_PROVIDER_CONFIGURATION_ERROR", 503, "config", false);
    const generate: GenerateFn = vi.fn(async () => {
      throw permanent;
    });
    await expect(runSectionedAnalysis(base(generate))).rejects.toBe(permanent);
  });

  it("keeps a transient provider failure's classification after the retry is exhausted", async () => {
    const limited = new AnalyzerError("AI_RATE_LIMITED", 429, "rate limited", true);
    const generate: GenerateFn = vi.fn(async (params: any) => {
      if (requestedSection(params) === "Evidence findings") throw limited;
      return ok(COMPLETE_ANALYSIS);
    });
    await expect(runSectionedAnalysis(base(generate))).rejects.toBe(limited);
  });

  it("clamps every attempt's timeout to the analysis deadline and skips retries without budget", async () => {
    const now = 1_000_000;
    const timeouts: number[] = [];
    const generate: GenerateFn = vi.fn(async (params: any) => {
      timeouts.push(params.timeoutMs);
      return ok(COMPLETE_ANALYSIS, "max_tokens"); // force the retry path
    });
    await expect(
      runSectionedAnalysis(base(generate, { deadlineAt: now + 20_000, now: () => now }))
    ).rejects.toMatchObject({ code: "AI_RESPONSE_INVALID" });
    expect(timeouts.every((t) => t <= 17_000)).toBe(true);
    // 20 s left is below the retry budget, so each section ran exactly once.
    expect(generate).toHaveBeenCalledTimes(QUICK_SECTIONS.length);
  });

  it("runs Forensic sections on the primary model and verification on the verification model", async () => {
    const report = {
      ...COMPLETE_ANALYSIS,
      redFlags: [
        {
          id: "rf1",
          severity: "CRITICAL",
          category: "Hearsay",
          evidenceClassification: "HEARSAY",
          phraseDetected: "a neighbour told me",
          explanation: "Secondhand.",
          legalReference: "CYFSA s. 94(5)",
        },
      ],
    };
    const verification = {
      findings: [{ id: "rf1", verdict: "OVERSTATED", recommendedSeverity: "Affects Evidentiary Weight", note: "One hearsay source." }],
      thresholds: [],
      overallAssessment: "Calibrate severity.",
    };
    const generate: GenerateFn = vi.fn(async (params: any) => ok(isVerificationRequest(params) ? completeVerification(verification, params) : report));
    const { report: out, usageByModel } = await runSectionedAnalysis(
      base(generate, { mode: "full", verificationModel: "claude-opus-5" })
    );
    const calls = (generate as any).mock.calls;
    expect(calls).toHaveLength(FORENSIC_SECTIONS.length + 1);
    expect(calls.filter((c: any) => c[1] === "claude-opus-5").every((c: any) => isVerificationRequest(c[0]))).toBe(true);
    expect(out.redFlags[0].severity).toBe("Affects Evidentiary Weight");
    expect(out.redFlags[0].originalSeverity).toBe("CRITICAL");
    expect(out.redFlags[0].forensicVerification.verdict).toBe("OVERSTATED");
    expect(out.redFlags[0].legalReference).toContain(UNVERIFIED_CITATION_NOTE); // s.94(5) is not confirmed
    expect(out.redFlags[0].quoteVerified).toBe(true);
    expect(out.forensicVerification.status).toBe("completed");
    expect(usageByModel["claude-opus-5"]).toBeDefined();
  });

  it("never puts a raw provider error into the customer's second-review reason", async () => {
    const leak = "upstream 500 for key sk-LIVESECRET123456 body: Sam Example was left alone";
    const generate = vi.fn(async (params: any) => {
      if (isVerificationRequest(params)) throw new Error(leak);
      return ok(requestedSection(params) ? COMPLETE_ANALYSIS : COMPLETE_ANALYSIS);
    }) as unknown as GenerateFn;
    const { report } = await runSectionedAnalysis(base(generate, { mode: "full", verificationModel: "claude-opus-5" }));
    expect(report.forensicVerification.status).toBe("incomplete");
    expect(report.forensicVerification.reason).not.toMatch(/sk-LIVESECRET|Sam Example|upstream/);
    expect(JSON.stringify(report)).not.toMatch(/sk-LIVESECRET|Sam Example was left alone/);
  });

  it("never puts a raw section provider error into the customer-facing failure", async () => {
    const leak = "socket hang up while sending sk-LIVESECRET123456 with document text";
    const generate = vi.fn(async () => {
      throw new Error(leak);
    }) as unknown as GenerateFn;
    const err = await runSectionedAnalysis(base(generate)).catch((e) => e);
    expect(err).toBeInstanceOf(AnalyzerError);
    expect(err.userMessage).not.toMatch(/sk-LIVESECRET|socket hang up|document text/);
  });

  it("labels verification incomplete instead of claiming it, when there is no time left for it", async () => {
    let t = 0;
    const generate = responder();
    const { report } = await runSectionedAnalysis(
      base(generate, {
        mode: "full",
        verificationModel: "claude-opus-5",
        deadlineAt: 200_000,
        now: () => t,
        onSectionComplete: () => {
          t = 190_000; // sections finished with only 10 s left
        },
      })
    );
    expect(report.forensicVerification.status).toBe("incomplete");
    expect(report.forensicVerification.reason).toMatch(/not been second-reviewed/);
  });
});

describe("deterministic guards", () => {
  it("parses a JSON object out of fenced or chatty model text, and rejects a cut-off one", () => {
    expect(parseJsonObject('```json\n{"a": {"b": "}"}}\n```')).toEqual({ a: { b: "}" } });
    expect(parseJsonObject('Here you go: {"x": 1} thanks')).toEqual({ x: 1 });
    expect(parseJsonObject('{"redFlags": [{"id": "rf1"')).toBeNull();
    expect(parseJsonObject("no json")).toBeNull();
  });

  it("matches only the sections whose text is in the bundled internal reference", () => {
    expect([...INTERNAL_CYFSA_SECTION_KEYS].sort()).toEqual(Object.keys(BUNDLED_STATUTE_ENTRIES).sort());
  });

  it("marks citations outside the internal reference or with contradicted propositions as unverified", () => {
    expect(guardCitation("CYFSA 2017, Section 74").status).toBe("UNVERIFIED");
    expect(guardCitation("CYFSA s. 74(2)").status).toBe("INTERNAL_REFERENCE_MATCH");
    expect(guardCitation("CYFSA s. 74(2)(a)").status).toBe("INTERNAL_REFERENCE_MATCH");
    expect(guardCitation("CYFSA, S.O. 2017, c. 14, s. 94(1)").status).toBe("INTERNAL_REFERENCE_MATCH");
    const s81 = guardCitation("CYFSA s. 81(7)");
    expect(s81.status).toBe("INTERNAL_REFERENCE_MATCH");
    expect(guardCitation("CYFSA s. 94(5)").status).toBe("UNVERIFIED");
    expect(guardCitation("CYFSA s. 125(1)").status).toBe("INTERNAL_REFERENCE_MATCH");
    expect(guardCitation("CYFSA ss. 74(2) and 125(1)").status).toBe("INTERNAL_REFERENCE_MATCH");
    expect(guardCitation("CYFSA s. 74(2), 94(5)").status).toBe("UNVERIFIED");
    expect(guardCitation("CYFSA ss. 74(2) and 94(1)").status).toBe("INTERNAL_REFERENCE_MATCH");
    expect(guardCitation("CYFSA ss. 94(1) and (5)").status).toBe("UNVERIFIED");
    expect(guardCitation("CYFSA ss. 94(1) and (2)").status).toBe("INTERNAL_REFERENCE_MATCH");
    expect(guardCitation("CYFSA s. 94(1) and (2) of the Regulation").status).toBe("UNVERIFIED");
    expect(guardCitation("CYFSA s. 94(1) of O. Reg. 1/18").status).toBe("UNVERIFIED");
    expect(guardCitation("CYFSA s. 94(1), R.R.O. 1990, Reg. 1").status).toBe("UNVERIFIED");
    expect(guardCitation("CYFSA s. 94(1) of O. Reg 1/18").status).toBe("UNVERIFIED");
    expect(guardCitation("CYFSA s. 74(2)-(4)").status).toBe("UNVERIFIED");
    expect(guardCitation("CYFSA s. 74(2) and subs. 94(5)").status).toBe("UNVERIFIED");
    expect(guardCitation("CYFSA subsection 94(5)").status).toBe("UNVERIFIED");
    expect(
      guardCitation("CYFSA s. 94(6)(c)", {
        proposition: "CAS has a universal duty to fund and pay for all private therapy and services.",
      }).status
    ).toBe("UNVERIFIED");
    expect(
      guardCitation("CYFSA, S.O. 2017, c. 14, Sched. 1, s. 81(1) & s. 81(7)", {
        proposition:
          "Under s. 81(1), the society applies to court for a protection hearing, while s. 81(7) governs warrantless apprehension where delay would result in an immediate substantial risk.",
      }).status
    ).toBe("INTERNAL_REFERENCE_MATCH");
    expect(
      guardCitation("CYFSA, S.O. 2017, c. 14, Sched. 1, s. 81(1) & s. 81(7)", {
        proposition: "Both s. 81(1) and s. 81(7) authorize warrantless apprehension of a child.",
      }).status
    ).toBe("UNVERIFIED");
    expect(
      guardCitation("CYFSA s. 102(1)", {
        proposition: "The court may grant a custody order under s. 102(1) instead of a supervision order under s. 101(1), para. 1.",
      }).status
    ).toBe("INTERNAL_REFERENCE_MATCH");
    expect(
      guardCitation("CYFSA s. 102(1)", {
        proposition: "Instead of s. 101(1), CYFSA s. 102(1) authorizes a supervision order.",
      }).status
    ).toBe("UNVERIFIED");
    expect(s81.text).not.toContain(UNVERIFIED_CITATION_NOTE);
    expect(guardCitation("CLRA s. 8(1)").status).toBe("UNVERIFIED");
    expect(guardCitation(UNVERIFIED_CITATION_NOTE).text).toBe(UNVERIFIED_CITATION_NOTE); // not doubled
  });

  it("only treats a quotation as verified when it is in the source", () => {
    expect(verifyQuoteAgainstSource(DOC, "a neighbour told me")).toBe("EXACT");
    expect(verifyQuoteAgainstSource(DOC, "a  neighbour\ntold me")).toBe("NORMALIZED_WHITESPACE");
    expect(verifyQuoteAgainstSource("He said “left alone”.", 'He said "left alone".')).toBe("CASE_OR_PUNCTUATION_VARIANT");
    expect(verifyQuoteAgainstSource(DOC, "the parent admitted neglect")).toBe("ABSENT");
  });

  it("removes a misquoted or unsupported finding from the published report", () => {
    const report: any = {
      redFlags: [
        { id: "rf1", severity: "Affects Evidentiary Weight", phraseDetected: "kept" },
        { id: "rf2", severity: "Affects Evidentiary Weight", phraseDetected: "quote not in document" },
        { id: "rf3", severity: "Affects Evidentiary Weight", phraseDetected: "unsupported claim" },
        { id: "rf4", severity: "Worth Raising With Counsel", phraseDetected: "needs records" },
      ],
    };
    mergeVerification(report, {
      findings: [
        { id: "rf1", verdict: "SUPPORTED" },
        { id: "rf2", verdict: "MISQUOTED", note: "The quoted sentence is not in the document." },
        { id: "rf3", verdict: "UNSUPPORTED", note: "The document does not say this." },
        { id: "rf4", verdict: "NEEDS_CONTEXT", note: "Needs the school records." },
      ],
    }, "opus");
    expect(report.redFlags.map((f: any) => f.id)).toEqual(["rf1", "rf4"]);
    expect(report.redFlags[1].reconciledStatus).toBe("NEEDS_CONTEXT");
    expect(report.redFlags[1].reconciliationNote).toBe("Needs the school records.");
    expect(report.auditTrail.unsupportedFindings.map((f: any) => f.reconciledStatus)).toEqual(["MISQUOTED_REMOVED", "UNSUPPORTED_REMOVED"]);
  });

  it("never raises severity through verification", () => {
    const report: any = { redFlags: [{ id: "rf1", severity: "Affects Evidentiary Weight" }] };
    mergeVerification(report, { findings: [{ id: "rf1", verdict: "SUPPORTED", recommendedSeverity: "CRITICAL" }] }, "opus");
    expect(report.redFlags[0].severity).toBe("Affects Evidentiary Weight");
  });

  it("puts only the requested section's keys in the prompt and the document inside delimiters", () => {
    const prompt = buildSectionPrompt("guidance", "fast", DOC);
    expect(prompt).toContain('"whatToVerify"');
    expect(prompt).not.toContain('"redFlags"');
    expect(prompt).toContain(`<document>\nDOCUMENT TEXT CONTENT:\n${DOC}\n</document>`);
  });
});

describe("diagnostic redaction", () => {
  it("removes keys, bearer tokens, and email addresses from log text", () => {
    const out = redactDiagnostic("sk-ABCDEFGH12345 Bearer abc.def token=xyz parent@example.com");
    expect(out).not.toMatch(/sk-ABCDEFGH|abc\.def|xyz|parent@example/);
  });
  it.each([
    ["Stripe live key", "sk_live_51HxAbCdEfGhIj"],
    ["AWS access key", "AKIAIOSFODNN7EXAMPLE"],
    ["GitHub token", "ghp_abcdefghijklmnopqrstuvwxyz0123"],
    ["Slack token", "xoxb-1234567890-abcdefghij"],
    ["bare JWT", "eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZSJ9.abcSIGNATURE"],
    ["quoted apiKey with spaces", '{"apiKey": "abc def ghi"}'],
    ["password value", '{"password":"hunter2"}'],
    ["key in a URL", "https://api.example.test/v1?key=mySecretValue123"],
    ["Basic credential", "Authorization: Basic dXNlcjpwYXNzd29yZA=="],
  ])("removes a %s from log text", (_label, secret) => {
    const out = redactDiagnostic(`upstream said ${secret} here`);
    expect(out).not.toMatch(/sk_live_51|AKIAIOSFODNN7|ghp_abc|xoxb-|eyJhbGci|abc def|hunter2|mySecretValue|dXNlcjpwYXNz/);
  });
});

// SonarCloud S8786 rewrites in analyzerSections.ts: each new form is compared with the pattern it replaced, then timed
// on input crafted against the old pattern (old timings, measured once in a scratch run, were seconds).
describe("S8786: linear document-tag, list-split and fence patterns", () => {
  const OLD_TAG = /<\s*\/?\s*document\s*>/gi;
  const oldNeutralize = (text: string) =>
    text.replace(OLD_TAG, (m) => String.fromCharCode(0x2039) + m.slice(1, -1) + String.fromCharCode(0x203a));

  it("neutralizeDocumentTags rewrites the same tags as before", () => {
    const samples = ["<document>", "</document>", "< / DOCUMENT >", "<\n/\tdocument\n>", "</ document>", "<//document>", "</docs>", "a</document>b<document >c", "< document/>"];
    for (const s of samples) expect(neutralizeDocumentTags(s), JSON.stringify(s)).toBe(oldNeutralize(s));
    const alphabet = ["<", ">", "/", " ", "\n", "document", "DOCUMENT", "doc", "x"];
    let seed = 7;
    for (let i = 0; i < 5000; i++) {
      let s = "";
      for (let j = 0; j < 8; j++) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; s += alphabet[seed % alphabet.length]; }
      expect(neutralizeDocumentTags(s), JSON.stringify(s)).toBe(oldNeutralize(s));
    }
  });

  it("neutralizeDocumentTags is linear on '<' followed by 50,000 spaces", () => {
    const attack = "<" + " ".repeat(50_000) + "x";
    const t0 = performance.now();
    expect(neutralizeDocumentTags(attack)).toBe(attack);
    expect(performance.now() - t0).toBeLessThan(100);
  });

  it("toStrList splits exactly as the former list-separator pattern did", () => {
    const oldSplit = (v: string) => v.split(/\r?\n|[•\-]\s+|\d+\.\s+/).map((s) => s.trim()).filter(Boolean);
    const samples = ["1. First 2. Second", "a\nb\r\nc", "• one • two", "- x - y", "10. ten 11.eleven", "v1.2 is 3. three", "123", "4.5. 6.  x"];
    for (const s of samples) expect(toStrList(s, 50), s).toEqual(oldSplit(s).length ? oldSplit(s) : [s.trim()]);
  });

  it("toStrList is linear on a 50,000-digit run", () => {
    const attack = "1".repeat(50_000) + " x";
    const t0 = performance.now();
    expect(toStrList(attack, 5)).toEqual([attack]);
    expect(performance.now() - t0).toBeLessThan(100);
  });

  it("parseJsonObject still reads fenced and unfenced JSON, and ignores an unclosed fence quickly", () => {
    expect(parseJsonObject('Result:\n```JSON\n{"a": 1}\n```')).toEqual({ a: 1 });
    expect(parseJsonObject('{"b": 2}')).toEqual({ b: 2 });
    const attack = "```" + " ".repeat(50_000) + "x";
    const t0 = performance.now();
    expect(parseJsonObject(attack)).toBeNull();
    expect(performance.now() - t0).toBeLessThan(100);
  });
});
