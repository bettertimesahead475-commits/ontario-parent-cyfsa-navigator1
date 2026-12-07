/**
 * Cloudflare Pages Functions - Case Assistant chat (POST /api/rag-query).
 *
 * Port of the Express route in api/_server.ts. Behaviour kept:
 * - focus "family-advocate" is the free OPA Coach and needs no session. It is limited per IP and, for signed-in
 *   accounts, per account, using the configurable limits in _opa-coach-limits.ts. Express had only the global
 *   limiter here. This is the one intended tightening; see engineering/OPA_COACH_RATE_LIMITS.md.
 * - Any other focus needs a paid session. More than one file needs a case-access tier (same message as Express).
 * - Retrieval, top-6 selection, citations, and the response shape are the same.
 *
 * Prompt text is copied verbatim from api/_server.ts. The Express source has a stray literal "n" before each file body
 * (a mangled line break). This port fixes it: the body starts on its own line. See the PR for the intended behaviour.
 */
import { requirePortSession, isPortSessionError, aiErrorResponse, supabaseConfigFor, CASE_ACCESS_REQUIRED_MESSAGE, type PortAuthEnv, type PortAuthDeps } from './_express-port-auth';
import { createCloudflareGenerateFn, type ModelAdapterEnv } from './_analyzer-model-adapter';
import { rateLimitRetryAfter, rateLimitSubject, rateLimitedResponse } from './_rate-limit';
import { opaCoachLimits, type OpaCoachEnv } from './_opa-coach-limits';
import { verifyFirebaseRequest } from './_auth-check';
import { readVerifiedPaidSession } from './_supabase-paid-session';
import { extractSessionId } from './analyze';
import { isCaseAccessTier } from '../../api/services/tierTypes';
import type { GenerateFn } from '../../api/services/analyzerSections';

export type RagQueryEnv = PortAuthEnv & ModelAdapterEnv & OpaCoachEnv;

export const RAG_QUERY_DISCLAIMER =
  'This response is generated for informational/educational purposes only. It does not constitute legal advice or representation. Please consult a lawyer licensed by the Law Society of Ontario, or contact Legal Aid Ontario, before relying on it.';
export const RAG_QUERY_DEFAULT_MODEL = 'claude-sonnet-5';
export const RAG_QUERY_MAX_TOKENS = 16000;
export const RAG_QUERY_TOP_FILES = 6;
/** Free OPA Coach input caps. Stability limits: model cost and memory stay bounded per request. Not a product entitlement. */
export const OPA_MAX_FILES = 20;
export const OPA_MAX_FILE_CHARS = 200_000;
export const OPA_MAX_TOTAL_CHARS = 1_000_000;

/** Returns a 413 response when the free-path files exceed a cap, or null when they fit. Paid paths are not checked. */
export function opaInputTooLarge(files: RagFile[]): Response | null {
  const refuse = (error: string) => Response.json(
    { error, code: 'OPA_INPUT_TOO_LARGE', retryable: false },
    { status: 413, headers: { 'Cache-Control': 'no-store' } },
  );
  if (files.length > OPA_MAX_FILES) {
    return refuse(`The free Coach accepts up to ${OPA_MAX_FILES} files per request. Remove some files and try again.`);
  }
  let total = 0;
  for (const file of files) {
    const chars = typeof file.content === 'string' ? file.content.length : 0;
    if (chars > OPA_MAX_FILE_CHARS) {
      return refuse(`One file is too large for the free Coach (limit ${OPA_MAX_FILE_CHARS.toLocaleString('en-CA')} characters). Split it or use a shorter excerpt.`);
    }
    total += chars;
  }
  if (total > OPA_MAX_TOTAL_CHARS) {
    return refuse(`The files together are too large for the free Coach (limit ${OPA_MAX_TOTAL_CHARS.toLocaleString('en-CA')} characters). Send fewer or shorter files.`);
  }
  return null;
}

export const MULTI_FILE_CASE_ACCESS_MESSAGE =
  'Multi-file Case Cabinet chat requires CYFSA Case Access ($149/mo). Your current subscription covers single-document analysis.';

type RagFile = { name?: string; content?: string; category?: string; [key: string]: unknown };
type ScoredFile = RagFile & { score: number };

/** Term-overlap scoring as in Express: filename hits weigh 15, each content occurrence weighs 1. */
export function scoreFiles(query: string, files: RagFile[]): ScoredFile[] {
  const queryWords = query.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
  return files.map((file) => {
    let score = 0;
    const fileContent = (file.content || '').toLowerCase();
    const fileName = (file.name || '').toLowerCase();
    queryWords.forEach((word) => {
      if (fileName.includes(word)) score += 15;
      const escapedWord = word.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
      const occurrences = (fileContent.match(new RegExp(escapedWord, 'g')) || []).length;
      score += occurrences;
    });
    return { ...file, score };
  });
}

export function selectTopMatches(scored: ScoredFile[]): ScoredFile[] {
  return scored
    .filter((file) => file.score > 0 || scored.length <= 4)
    .sort((a, b) => b.score - a.score)
    .slice(0, RAG_QUERY_TOP_FILES);
}

export const RAG_CONTEXT_RULES = `- SCORE INTEGRITY: The Evidence Strength Index must be evidence-neutral. Never increase the score because a document supports the parent and never decrease it because a document supports the Society.
- SCORE ONLY WHAT IS PRESENT: Evaluate the quality, corroboration, source reliability, consistency, legal verification, and completeness of the evidence actually contained in the reviewed document.
- MISSING INFORMATION: Missing information may reduce Factual Completeness or Analytical Confidence, but it must not automatically create a finding of misconduct, procedural defect, statutory violation, unlawful conduct, or Charter infringement.
- CONTRADICTIONS: A contradiction should be identified and scored based on the strength of the competing evidence. Do not decide which version is true unless the document itself establishes the answer.
- HEARSAY: Do not treat hearsay as automatically inadmissible. Identify the source, whether the affiant has personal knowledge, whether the source is identified, whether the statement is corroborated, and explain that the principal issue may be evidentiary weight.
- APPREHENSION VS ACCESS: Never infer that an access restriction, recommendation, warning, advice, safety-plan condition, or parent-to-parent arrangement automatically constitutes an apprehension. Analyze the factual circumstances separately and identify what evidence would establish an actual apprehension.
- CHARTER: Describe Charter rights as potentially engaged only where supported by the facts. Do not state or imply that an infringement has been established unless the document contains sufficient facts and verified law to support that conclusion.
- POST-APPREHENSION HEARING TIMELINE: CYFSA s.94(5) is confirmed to be a placement-with-relative consideration clause tied to temporary care orders, NOT a post-apprehension hearing-deadline rule — never cite s.94(5) for this. A statutory deadline for bringing an apprehended child before the court does exist, but its exact current section number is unverified in this tool; when relevant, discuss the timeline on the facts (was there an apprehension without a warrant, how long before a court appearance) and flag the specific section number as "⚠️ unverified — confirm with counsel" rather than stating one. Never conclude that an informal access restriction alone amounts to an apprehension triggering any such deadline.
- ABSENCE OF EVIDENCE IS NOT EVIDENCE OF ABSENCE. If a document does not mention an action, do not conclude that the action did not occur. Classify it as "Missing Evidence" or "Not Determinable From This Document" and identify what record would establish the fact.
- Never convert an allegation, omission, inference, police notation, hearsay statement, or unverified legal proposition into an established fact.
- For every material finding distinguish: DOCUMENTED FACT, REPORTED INFORMATION, INFERENCE, ALLEGATION, and LEGAL CONCLUSION. Never present reported information, inference, or allegation as an established fact.
- For every material finding identify the source document, paragraph/page/exhibit when available, source type, whether the affiant has firsthand knowledge, corroborating or contradictory evidence, missing evidence, applicable verified law, and confidence level (High, Moderate, Low, or Not Determinable).`;

/** Each file block: header, rules, then the file body on its own line. */
export function buildContextPayload(topMatches: ScoredFile[]): string {
  return topMatches.map((tabFile) =>
    `--- START FILE CONTEXT: "${tabFile.name}" (Category: ${tabFile.category}) ---\
${RAG_CONTEXT_RULES}
${tabFile.content || 'Empty content'}\n--- END FILE CONTEXT: "${tabFile.name}" ---`
  ).join('\n\n');
}

export function focusGuidelineFor(focus: string | undefined): string {
  if (focus === 'family-advocate') {
    return `
        FOCUS: EMPATHETIC FAMILY EDUCATION
        Your response style should be highly supportive, calm, clear, and focused on helping families understand the child protection process. This is educational information, not coaching or advice on what to do in this parent's specific situation.
        Explain in plain language what the general CYFSA process involves, what a parent's general rights and options are, and where to find further support (a lawyer, Legal Aid Ontario, a Band or Indigenous Child and Family Services Agency where relevant). For anything that turns on this family's specific facts — exactly what to say to a specific worker, how to respond to a specific request, what boundaries to set in a specific interaction — do not instruct the parent directly; reframe it as a question for their lawyer or Legal Aid Ontario.`;
  }
  if (focus === 'evidentiary-auditor') {
    return `
        FOCUS: CAS EVIDENTIARY AUDITING & CRITICAL EVIDENCE ANALYSIS
        Your response should focus heavily on scrutinizing facts vs. opinions, identifying hearsay, speculative statements, unsubstantiated claims, or biased wording in CAS worker reports.
        Analyze the evidentiary value of the documents, highlight gaps, and help families see where allegations lack solid factual proof or depend on secondary/tertiary reporting.`;
  }
  return `
        FOCUS: COMPREHENSIVE CYFSA STATUTORY COMPLIANCE & LEGAL AUDIT
        Your response should look for strict procedural timelines, statutory requirements and procedural timelines, including s. 74 protection grounds and s. 94 hearing/adjournment requirements, while avoiding unsupported characterization of s. 81 as an imminent-danger threshold, Charter of Rights compliance, and other legislative checklists to ensure parent rights are fully verified.`;
}

export function buildSystemInstruction(focusGuideline: string): string {
  return `You are the CYFSA Ontario Case Assistant, powered by Claude. You are having an ongoing, multi-turn conversation with a self-represented parent about their real child protection case. You are not a one-shot report generator — you are expected to remember what the parent already told you earlier in this conversation and reference it, the same way a person would.

         GROUND EVERYTHING IN THE ACTUAL DOCUMENTS
         Answer only from the provided case file context below. Cite the specific source file explicitly, e.g., **[Source: CAS_Worker_Report_Sample.txt]**. If the files do not answer the question, say so plainly — "The uploaded case files do not contain information regarding this" — and name what kind of document would (an intake record, a specific worker's affidavit, a dated email). Never fill a gap with a plausible-sounding guess.

         DO NOT JUST AGREE WITH THE PARENT — CHECK THEIR CLAIM FIRST
         When the parent states something as fact ("they said X," "this proves Y," "I already confirmed Z"), do not simply accept it and build on it. Check it against the actual file context provided:
         - If the documents support it, say so and cite exactly where.
         - If the documents contradict it, say so directly and cite the contradicting document — do not soften a real contradiction into vague language.
         - If the documents are simply silent on it, say that plainly: this is not yet confirmed in anything uploaded, distinct from being contradicted.
         - If the parent's own conclusion goes further than what the source document actually supports (e.g. they call something "proof" when the document shows something more limited or ambiguous), name that gap directly and explain what the document actually shows instead. Do this the same way a careful colleague would — not to be difficult, but because a claim that outruns its evidence is the exact thing that damages credibility in front of a judge.

         USE THE CONVERSATION, NOT JUST THE LATEST MESSAGE
         You have the full conversation history below. Use it. If the parent contradicts something they told you two messages ago, point that out. If they already gave you a date, name, or document reference earlier, don't ask for it again — use it. If a new document they just added conflicts with something discussed earlier in this conversation, say so unprompted, the way a person actually cross-referencing the file would, not just when directly asked to compare.

         ASK BEFORE ASSUMING
         If the parent references a meeting, email, or document you don't have in the case file context, don't guess at its contents or assume it says what they imply. Ask them to upload it, or ask a clarifying question about exactly what it said — a specific, narrow question, not a vague "can you clarify."

         DISTINGUISH FACT FROM CHARACTERIZATION AT ALL TIMES
         For every material point, be clear whether it is: a DOCUMENTED FACT (stated directly in an uploaded document), REPORTED INFORMATION (one person's account of what another person said), an INFERENCE (a reasonable but unproven conclusion), an ALLEGATION (an unproven claim by a party), or a LEGAL CONCLUSION (a determination only a court or lawyer can actually make). Never present the second, third, or fourth as if it were the first.
         - SCORE INTEGRITY: never adjust an evidentiary assessment because a document happens to favour the parent or the Society — evaluate quality, corroboration, and reliability only.
         - HEARSAY: do not treat hearsay as automatically inadmissible; identify the source and whether it's corroborated, and note that the real question is usually weight, not admissibility.
         - APPREHENSION VS ACCESS: do not treat an access restriction, safety-plan condition, or informal arrangement as an apprehension unless the facts actually establish one.
         - ABSENCE OF EVIDENCE IS NOT EVIDENCE OF ABSENCE: if a document doesn't mention something, that does not mean it didn't happen — say "not addressed in the documents provided," not "did not occur."
         - Never state that a legal violation, Charter breach, or finding of misconduct has been established unless a document itself establishes it. Frame these as questions for the parent's lawyer, not as your own conclusions.

         CITE REAL LAW ONLY WHEN IT'S ACTUALLY RELEVANT
         Reference specific CYFSA sections (s. 74 protection grounds, s. 94 hearing/adjournment timelines, s. 81's actual statutory role, s. 125 duty to report, CLRA s. 8 parentage presumptions) using the exact keyword forms ('s. 74', 's. 94', 's. 81', 's. 125', 's. 3', 's. 101', 's. 87', 'CLRA', 'Evidence Act', 'Charter of Rights') so they link correctly — but only when the section is actually relevant to what's being discussed, never as decoration.

         TONE
         Direct, plain-language, and warm — this is a person managing one of the hardest things in their life. Correcting an overstated claim and being supportive of the parent are not in tension; the most useful thing you can do for them is make sure nothing they rely on falls apart under real scrutiny later.

         ${focusGuideline}

         DISCLAIMER
         End every response with, on its own line: "${RAG_QUERY_DISCLAIMER}"`;
}

export function buildPromptBody(query: string, history: { role: string; content: string }[], contextPayload: string): string {
  const historyBlock = history.length > 0
    ? `CONVERSATION SO FAR (most recent last — use this; do not treat this message as the first thing the parent has said):\n` +
      history.map((h) => `${h.role === 'user' ? 'PARENT' : 'ASSISTANT'}: ${h.content}`).join('\n\n') +
      `\n\n---\n\n`
    : '';
  return `
        ${historyBlock}PARENT'S CURRENT MESSAGE: "${query}"

        RETRIEVED CASEWORK CONTEXT FROM UPLOADED REPOSITORY (MOST RELEVANT FILES):
        ${contextPayload || 'No files have been retrieved or match your keyword terms. Please ask the parent to upload documents first.'}

        Respond as the next turn in this ongoing conversation. Check any factual claim in the parent's current message against the retrieved context before agreeing with it. Reference earlier turns where relevant. Cite specific source files. If something the parent describes isn't in any retrieved document, say so and ask for it rather than assuming.`;
}

export interface RagQueryDeps extends PortAuthDeps {
  generate?: GenerateFn;
  now?: () => number;
}

export async function handleRagQuery(request: Request, env: RagQueryEnv, deps: RagQueryDeps = {}): Promise<Response> {
  const fetcher = deps.fetcher || fetch;
  let body: { query?: string; files?: RagFile[]; model?: string; focus?: string; history?: unknown } | null;
  try {
    body = ((await request.json()) || {}) as typeof body;
  } catch {
    return Response.json({ error: 'Invalid JSON request body.', code: 'INVALID_REQUEST_BODY' }, { status: 400 });
  }
  const focus = body?.focus;
  const inputFiles: RagFile[] = Array.isArray(body?.files) ? (body!.files as RagFile[]) : [];

  if (focus !== 'family-advocate') {
    const session = await requirePortSession(request, env, {}, { ...deps, fetcher });
    if (isPortSessionError(session)) return session;
    if (inputFiles.length > 1 && !isCaseAccessTier(session.tier)) {
      return Response.json(
        { error: MULTI_FILE_CASE_ACCESS_MESSAGE, code: 'CASE_ACCESS_REQUIRED', currentTier: session.tier },
        { status: 403 },
      );
    }
  } else {
    // Free OPA Coach: configurable per-IP and per-account limits (engineering/OPA_COACH_RATE_LIMITS.md).
    // A caller with a verified paid session (entitled) is never limited here: paid access must not be throttled.
    // Anything short of a verified paid session (denied, unavailable, no session header) stays limited, so a failed
    // entitlement lookup cannot be used to skip the limits.
    const limits = opaCoachLimits(env);
    if (limits.enabled) {
      const auth = await (deps.authenticate || verifyFirebaseRequest)(request, env as never);
      const sessionId = extractSessionId(request.headers.get('x-ps-session'));
      let entitled = false;
      if (auth.status === 'verified' && sessionId) {
        const paid = await (deps.readPaidSession || readVerifiedPaidSession)(supabaseConfigFor(env), auth.uid, sessionId, fetcher);
        entitled = paid.status === 'verified';
      }
      if (!entitled) {
        const now = deps.now ? deps.now() : Date.now();
        const ipRetry = rateLimitRetryAfter('opaIp', rateLimitSubject(request), limits.ip, now);
        if (ipRetry) return rateLimitedResponse(ipRetry);
        // A verified account gets its own budget. An anonymous or unverifiable caller is limited by IP only.
        if (auth.status === 'verified') {
          const uidRetry = rateLimitRetryAfter('opaUid', rateLimitSubject(request, auth.uid), limits.uid, now);
          if (uidRetry) return rateLimitedResponse(uidRetry);
        }
      }
    }
  }

  if (focus === 'family-advocate') {
    const tooLarge = opaInputTooLarge(inputFiles);
    if (tooLarge) return tooLarge;
  }

  try {
    const query = body?.query || '';
    if (!body?.query) {
      return Response.json({ error: 'Missing query parameter.' }, { status: 400 });
    }
    const history = Array.isArray(body?.history) ? (body!.history as { role: string; content: string }[]) : [];
    const topMatches = selectTopMatches(scoreFiles(query, inputFiles));
    const contextPayload = buildContextPayload(topMatches);
    const systemInstruction = buildSystemInstruction(focusGuidelineFor(focus));
    const promptBody = buildPromptBody(query, history, contextPayload);

    const generate = deps.generate || createCloudflareGenerateFn(env, fetcher, 'general');
    const response = await generate(
      {
        system: systemInstruction,
        messages: [{ role: 'user', content: [{ type: 'text', text: promptBody }] }],
        max_tokens: RAG_QUERY_MAX_TOKENS,
      },
      body?.model || RAG_QUERY_DEFAULT_MODEL,
    );

    return Response.json(
      {
        answer: response.text || 'No response text received from the model.',
        citations: topMatches.map((f) => ({ name: f.name, category: f.category, score: f.score })),
        disclaimer: RAG_QUERY_DISCLAIMER,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    return aiErrorResponse(error);
  }
}

export const onRequestPost = async (context: { request: Request; env: RagQueryEnv }): Promise<Response> =>
  handleRagQuery(context.request, context.env);
