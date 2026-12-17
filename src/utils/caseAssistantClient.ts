/**
 * Browser side of the Case Assistant: gathers the parent's own analysed documents from this device, asks the
 * assistant, and saves an entry the parent confirmed into their case workspace.
 */
import {
  ASSISTANT_LIMITS,
  findingsFromAnalysisReport,
  looksLikeUnreadableText,
  type AssistantFinding,
  type AssistantSource,
  type AssistantSuggestion,
} from "../../shared/caseAssistant";
import { documentKeyFor, looksLikeRawFile } from "./caseWorkspace/syncClient";

export interface DeviceDocument { key: string; name: string; text: string; analysed: boolean }
export interface DeviceMaterial { documents: DeviceDocument[]; findings: AssistantFinding[]; unreadable: string[] }

/**
 * Reads the analyzer's saved file list (organizedFiles) and keeps only readable extracted text and the analysis
 * results each file already has. Raw file bytes are never sent.
 */
export function deviceMaterialFrom(organizedFiles: unknown): DeviceMaterial {
  const documents: DeviceDocument[] = [];
  const findings: AssistantFinding[] = [];
  const unreadable: string[] = [];
  if (!Array.isArray(organizedFiles)) return { documents, findings, unreadable };
  let total = 0;
  for (const f of organizedFiles) {
    if (!f || typeof f !== "object") continue;
    const name = typeof f.name === "string" && f.name.trim() ? f.name.trim().slice(0, 255) : "Untitled document";
    const content = typeof f.content === "string" ? f.content : "";
    if (!content.trim() || looksLikeRawFile(content) || looksLikeUnreadableText(content)) {
      unreadable.push(name);
      continue;
    }
    const key = documentKeyFor(content);
    const report = f.analysisReport && typeof f.analysisReport === "object" ? f.analysisReport : null;
    if (findings.length < ASSISTANT_LIMITS.deviceFindings) {
      findings.push(...findingsFromAnalysisReport(report, { key, name }).slice(0, ASSISTANT_LIMITS.deviceFindings - findings.length));
    }
    if (documents.length >= ASSISTANT_LIMITS.deviceDocuments) continue;
    const text = content.slice(0, ASSISTANT_LIMITS.documentChars);
    if (total + text.length > ASSISTANT_LIMITS.totalDocumentChars) continue;
    total += text.length;
    documents.push({ key, name, text, analysed: !!report });
  }
  return { documents, findings, unreadable };
}

/**
 * Leaves out of a case question every device file that this browser filed under a different case, with its findings.
 * Files filed under no case, and files the Binder does not know, stay. With no case chosen nothing is left out.
 */
export function withoutOtherCases(
  material: DeviceMaterial,
  filed: ReadonlyArray<{ caseId: string | null; filename: string; extractedText: string }>,
  caseId: string | null,
): DeviceMaterial {
  if (!caseId) return material;
  const elsewhere = filed.filter((r) => r.caseId !== null && r.caseId !== caseId);
  if (!elsewhere.length) return material;
  const here = new Set(filed.filter((r) => r.caseId === null || r.caseId === caseId).map((r) => r.filename));
  const otherKeys = new Set(elsewhere.filter((r) => r.extractedText.trim()).map((r) => documentKeyFor(r.extractedText)));
  const otherNames = new Set(elsewhere.map((r) => r.filename).filter((name) => !here.has(name)));
  const dropped = new Set(material.documents.filter((d) => otherKeys.has(d.key) || otherNames.has(d.name)).map((d) => d.key));
  for (const key of otherKeys) dropped.add(key);
  return {
    documents: material.documents.filter((d) => !dropped.has(d.key)),
    findings: material.findings.filter((f) => !(f.documentKey && dropped.has(f.documentKey)) && !(f.documentName && otherNames.has(f.documentName))),
    unreadable: material.unreadable,
  };
}

export interface AssistantAnswer {
  answer: string;
  sources: AssistantSource[];
  suggestions: AssistantSuggestion[];
  grounded: boolean;
  documentCount: number;
  findingCount: number;
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

async function readJson(res: Response): Promise<any> {
  try { return await res.json(); } catch { return null; }
}

/** Plain words for the errors a parent can meet. Never mentions keys, providers or settings. */
export function assistantErrorMessage(status: number, body: any): string {
  if (status === 429 && body?.code === "ASSISTANT_DAILY_LIMIT" && typeof body?.error === "string") return body.error;
  if (status === 429) return "You've asked a lot of questions in a short time. Please wait a few minutes and try again.";
  if (status === 401 || body?.code === "SIGN_IN_REQUIRED") return typeof body?.error === "string" && /sign in/i.test(body.error) ? body.error : "Please sign in again to use your case with the assistant.";
  if (status === 404) return "That case could not be found on your account. Choose another case and try again.";
  if (status === 413) return typeof body?.error === "string" ? body.error : "That is too much text for one question.";
  if (typeof body?.error === "string" && status < 500) return body.error;
  return "The assistant could not answer just now. Please try again in a moment.";
}

export async function askCaseAssistant(
  fetcher: Fetch,
  input: { query: string; history: { role: "user" | "assistant"; content: string }[]; caseId: string | null; material: DeviceMaterial },
): Promise<AssistantAnswer> {
  const res = await fetcher("/api/case-assistant", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      query: input.query,
      history: input.history.slice(-ASSISTANT_LIMITS.historyTurns),
      caseId: input.caseId,
      documents: input.material.documents.map(({ key, name, text }) => ({ key, name, text })),
      findings: input.material.findings.map((f) => ({
        kind: f.kind, title: f.title, description: f.description, quote: f.quote, verified: f.verified,
        page: f.page, date: f.date, documentKey: f.documentKey, documentName: f.documentName,
      })),
    }),
  });
  const body = await readJson(res);
  if (!res.ok || typeof body?.answer !== "string") throw new Error(assistantErrorMessage(res.status, body));
  return {
    answer: body.answer,
    sources: Array.isArray(body.sources) ? body.sources : [],
    suggestions: Array.isArray(body.suggestions) ? body.suggestions : [],
    grounded: body.grounded === true,
    documentCount: Number(body.documentCount) || 0,
    findingCount: Number(body.findingCount) || 0,
  };
}

export async function saveSuggestionToCase(fetcher: Fetch, caseId: string, s: AssistantSuggestion): Promise<{ duplicate: boolean }> {
  const res = await fetcher(`/api/workspace/cases/${encodeURIComponent(caseId)}/items`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      kind: s.kind, title: s.title, details: s.details, quote: s.quote, date: s.date,
      page: s.page, documentKey: s.documentKey, documentName: s.documentName,
    }),
  });
  const body = await readJson(res);
  if (!res.ok || !body?.item?.id) {
    if (res.status === 429) throw new Error("Please wait a moment before saving more.");
    if (res.status === 401) throw new Error("Please sign in again to save to your case.");
    throw new Error("This could not be saved just now. Please try again.");
  }
  return { duplicate: body.duplicate === true };
}

/** Splits an answer into text and [S#] citation markers, for rendering citations as buttons. */
export function splitCitations(text: string): Array<{ type: "text"; value: string } | { type: "cite"; id: string }> {
  const out: Array<{ type: "text"; value: string } | { type: "cite"; id: string }> = [];
  let last = 0;
  for (const m of text.matchAll(/\[(S\d{1,3})\]/g)) {
    if (m.index! > last) out.push({ type: "text", value: text.slice(last, m.index) });
    out.push({ type: "cite", id: m[1] });
    last = m.index! + m[0].length;
  }
  if (last < text.length) out.push({ type: "text", value: text.slice(last) });
  return out;
}
