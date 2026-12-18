import { describe, expect, it, vi } from "vitest";
import {
  askCaseAssistant,
  assistantErrorMessage,
  deviceMaterialFrom,
  saveSuggestionToCase,
  splitCitations,
  withoutOtherCases,
} from "./caseAssistantClient";
import {
  buildAssistantContext,
  parseAssistantReply,
  splitIntoPassages,
  type AssistantDocument,
} from "../../shared/caseAssistant";

const affidavit = [
  "[Page 1]",
  "1. I have been assigned to this file since 3 March 2026.",
  "",
  "[Page 3]",
  "6. On 5 March 2026 Child A was taken to a place of safety. No warrant was produced to the Respondent.",
  "",
  "[Page 5]",
  "12. On 12 March 2026 the Society held a case conference. The minutes of that conference are not attached.",
].join("\n");

const doc: AssistantDocument = { key: "doc-0000abcd", name: "Affidavit (synthetic)", text: affidavit, origin: "device" };

describe("device material", () => {
  it("keeps readable analysed text and skips raw file bytes", () => {
    const m = deviceMaterialFrom([
      { name: "Affidavit.pdf", content: affidavit, analysisReport: { whatToAskALawyer: ["Why was there no warrant?"] } },
      { name: "Scan.pdf", content: "JVBERi0xLjcKJeLjz9MK" + "A".repeat(200) },
      { name: "Empty.txt", content: "" },
      null,
    ]);
    expect(m.documents.map(d => d.name)).toEqual(["Affidavit.pdf"]);
    expect(m.documents[0].key).toMatch(/^doc-[0-9a-f]{8}$/);
    expect(m.documents[0].analysed).toBe(true);
    expect(m.unreadable).toEqual(["Scan.pdf", "Empty.txt"]);
    expect(m.findings.length).toBeGreaterThan(0);
    expect(deviceMaterialFrom("nonsense").documents).toEqual([]);
  });
});

describe("files filed to another case on this device", () => {
  const other = "Case note (synthetic). Northfield access visit on 2 April 2026.";
  const loose = "Unfiled synthetic note.";
  const m = deviceMaterialFrom([
    { name: "Affidavit.txt", content: affidavit, analysisReport: { whatToAskALawyer: ["Why was there no warrant?"] } },
    { name: "Northfield note.txt", content: other, analysisReport: { whatToAskALawyer: ["Who attended the visit?"] } },
    { name: "Loose.txt", content: loose },
  ]);
  const filed = [
    { caseId: "case-a", filename: "Affidavit.txt", extractedText: affidavit },
    { caseId: "case-b", filename: "Northfield note.txt", extractedText: other },
    { caseId: null, filename: "Loose.txt", extractedText: loose },
  ];

  it("leaves out the other case's file and its findings, and keeps this case's and unfiled files", () => {
    const a = withoutOtherCases(m, filed, "case-a");
    expect(a.documents.map(d => d.name)).toEqual(["Affidavit.txt", "Loose.txt"]);
    expect(a.findings.every(f => f.documentName !== "Northfield note.txt")).toBe(true);
    expect(a.findings.length).toBeGreaterThan(0);
    const b = withoutOtherCases(m, filed, "case-b");
    expect(b.documents.map(d => d.name)).toEqual(["Northfield note.txt", "Loose.txt"]);
  });

  it("matches by file name when the saved text differs, unless this case has a file of that name too", () => {
    const renamed = [{ caseId: "case-b", filename: "Affidavit.txt", extractedText: "different text" }];
    expect(withoutOtherCases(m, renamed, "case-a").documents.map(d => d.name)).not.toContain("Affidavit.txt");
    const both = [...renamed, { caseId: "case-a", filename: "Affidavit.txt", extractedText: "also different" }];
    expect(withoutOtherCases(m, both, "case-a").documents.map(d => d.name)).toContain("Affidavit.txt");
  });

  it("changes nothing with no case chosen or nothing filed elsewhere", () => {
    expect(withoutOtherCases(m, filed, null)).toBe(m);
    expect(withoutOtherCases(m, [], "case-a")).toBe(m);
  });
});

describe("grounding", () => {
  it("attributes passages to their page", () => {
    const passages = splitIntoPassages(doc);
    expect(passages.find(p => p.text.includes("No warrant"))?.page).toBe(3);
  });

  it("puts the passage that answers the question first", () => {
    const ctx = buildAssistantContext({ query: "was a warrant shown?", documents: [doc], findings: [] });
    expect(ctx.sources[0].text).toContain("No warrant was produced");
    expect(ctx.sources[0].page).toBe(3);
    expect(ctx.grounded).toBe(true);
  });

  it("keeps a quotation only when it is in the cited source's document", () => {
    const ctx = buildAssistantContext({ query: "case conference minutes", documents: [doc], findings: [] });
    const sid = ctx.sources[0].id;
    const raw = `Answer [${sid}].\n\n\`\`\`workspace-suggestions\n${JSON.stringify([
      { kind: "EVIDENCE_GAP", title: "Minutes missing", details: "Not attached.", sourceIds: [sid], quote: "The minutes of that conference are not attached." },
      { kind: "EVIDENCE_GAP", title: "Invented quote", details: "x", sourceIds: [sid], quote: "The worker admitted fault." },
    ])}\n\`\`\``;
    const parsed = parseAssistantReply(raw, ctx.sources, [doc]);
    expect(parsed.answer).toBe(`Answer [${sid}].`);
    expect(parsed.suggestions[0].quote).toBe("The minutes of that conference are not attached.");
    expect(parsed.suggestions[1].quote ?? "").toBe("");
  });
});

describe("client calls", () => {
  it("sends only text, never raw files, and returns the answer", async () => {
    const fetcher = vi.fn(async () => Response.json({ answer: "A [S1]", sources: [], suggestions: [], grounded: true, documentCount: 1, findingCount: 0 }));
    const material = deviceMaterialFrom([{ name: "A.txt", content: affidavit }]);
    const out = await askCaseAssistant(fetcher as any, { query: "q", history: [], caseId: null, material });
    expect(out.answer).toBe("A [S1]");
    const sent = JSON.parse((fetcher.mock.calls[0] as any)[1].body);
    expect(sent.documents[0]).toEqual({ key: material.documents[0].key, name: "A.txt", text: affidavit });
    expect(sent.caseId).toBeNull();
  });

  it("gives parents plain error messages", async () => {
    const fetcher = vi.fn(async () => Response.json({ error: "ANTHROPIC_API_KEY missing" }, { status: 500 }));
    await expect(askCaseAssistant(fetcher as any, { query: "q", history: [], caseId: null, material: deviceMaterialFrom([]) }))
      .rejects.toThrow("The assistant could not answer just now. Please try again in a moment.");
    expect(assistantErrorMessage(429, {})).toMatch(/wait a few minutes/);
    expect(assistantErrorMessage(401, {})).toMatch(/sign in/i);
  });

  it("saves a suggestion to the chosen case", async () => {
    const fetcher = vi.fn(async () => Response.json({ item: { id: "i1" }, duplicate: true }, { status: 201 }));
    const out = await saveSuggestionToCase(fetcher as any, "case-1", { kind: "QUESTION_FOR_LAWYER", label: "", title: "t", details: "d", quote: "", date: "", sourceIds: ["S1"], documentKey: null, documentName: null, page: null } as any);
    expect(out.duplicate).toBe(true);
    expect((fetcher.mock.calls[0] as any)[0]).toBe("/api/workspace/cases/case-1/items");
  });

  it("splits citations out of the answer text", () => {
    expect(splitCitations("A [S1] and [S12].")).toEqual([
      { type: "text", value: "A " }, { type: "cite", id: "S1" }, { type: "text", value: " and " }, { type: "cite", id: "S12" }, { type: "text", value: "." },
    ]);
  });
});
