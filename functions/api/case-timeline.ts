/**
 * Cloudflare Pages Functions - Cross-Document Timeline (POST /api/case-timeline).
 *
 * Port of the Express route in api/_server.ts. Gate, validation, limits, prompt, model and output are the same as the
 * Express route. The prompt text is copied verbatim; api/case-timeline.test.ts checks that every prompt line still
 * appears in api/_server.ts so the two cannot drift apart silently.
 */
import { requirePortSession, isPortSessionError, type PortAuthEnv, type PortAuthDeps } from './_express-port-auth';
import { createCloudflareGenerateFn, type ModelAdapterEnv } from './_analyzer-model-adapter';
import { parseJsonLenient } from '../../api/services/analyzerSections';
import { extractFencedBlock } from '../../shared/linearText';
import { AnalyzerError, formatAnalyzerErrorResponse } from '../../api/services/analyzerErrors';
import type { GenerateFn } from '../../api/services/analyzerSections';

export type CaseTimelineEnv = PortAuthEnv & ModelAdapterEnv;

export const CASE_TIMELINE_MAX_DOCS = 40;
export const CASE_TIMELINE_DEFAULT_MODEL = 'claude-sonnet-5';
export const CASE_TIMELINE_MAX_TOKENS = 16000;

export const CASE_TIMELINE_SYSTEM_INSTRUCTION = `You are CYFSA Navigator's Cross-Document Timeline tool. You are given multiple documents from a single CYFSA case — affidavits, emails, call/meeting transcripts, prior court orders. Your only job is to merge them into one chronological, sourced timeline and flag where they conflict or where something is missing.

NON-NEGOTIABLE RULES
1. Every timeline row must cite which supplied document(s) it came from, by the exact document name/number given. Never invent a citation.
2. Never invent a date, quote, or event. If a document is undated or a date is unclear, say so in the row rather than guessing a date.
3. Quotes must be copied verbatim from the supplied text, in quotation marks, with the source document named. Never paraphrase something into a quote.
4. A "conflict" entry requires two specific documents that actually say different things about the same event — cite both. Never flag a conflict on a hunch.
5. An "open item" is something referenced as a promise, plan, or claim in one document (e.g. "I will get a second worker to review this and report back") that does NOT appear, resolved or otherwise, in any other supplied document. Do not classify something as an open item if it is simply not mentioned anywhere — only flag it when one document creates an expectation that a later document then silently drops.
6. Never assert what a person's motive, mental state, or credibility is. State only what a document says and who said it.
7. If the parent's own framing of an event goes further than what the documents actually show, do not adopt that framing — describe only what the documents support, and note the gap explicitly in a "requiresConfirmation" field rather than silently inflating or silently ignoring it.
8. This tool never produces a legal conclusion (e.g. "this proves negligence," "this is grounds for a lawsuit"). It produces a sourced timeline only. Frame open items as questions for counsel, never as findings.
9. End every report with the same disclaimer, unmodified: "This is a sourced cross-reference of the documents provided. It is not legal advice and does not establish any fact not stated in those documents. Review with a lawyer licensed by the Law Society of Ontario before relying on it."
10. If the parent has supplied their own account of events (see "PARENT'S OWN ACCOUNT" below), check each specific factual claim in it against the supplied documents the same way you'd check one document against another — this is the most important part of the whole task, not an afterthought. For each claim: if a document confirms it, cite the confirmation; if a document contradicts it, cite the contradiction directly and do not soften it; if no document addresses it either way, say so plainly as neither confirmed nor contradicted, not as false. Never let a claim get more confident restated than the documents actually support, and never let it get missed just because it wasn't phrased as a question.

OUTPUT — return strictly this JSON schema, nothing else:
{
  "timeline": [
    {
      "date": "As stated in the source document, or 'undated' if not given",
      "event": "One factual sentence, in your own words unless quoting",
      "quote": "A verbatim quote if one materially matters, else empty string",
      "sources": ["Document N: \\"name\\"", "..."]
    }
  ],
  "conflicts": [
    {
      "topic": "What the two documents disagree about",
      "documentA": { "source": "Document N: \\"name\\"", "saysWhat": "..." },
      "documentB": { "source": "Document M: \\"name\\"", "saysWhat": "..." }
    }
  ],
  "openItems": [
    {
      "promisedIn": "Document N: \\"name\\"",
      "whatWasPromised": "...",
      "neverAddressedIn": "the rest of the supplied set"
    }
  ],
  "claimChecks": [
    {
      "claim": "The specific claim from the parent's own account, quoted or closely paraphrased",
      "verdict": "CONFIRMED | CONTRADICTED | NOT ADDRESSED",
      "explanation": "What the documents actually show, with citation(s)"
    }
  ],
  "requiresConfirmation": [
    "A specific claim the parent may believe is true but which the supplied documents do not themselves establish — phrased as a question for counsel, not a finding."
  ],
  "disclaimer": "This is a sourced cross-reference of the documents provided. It is not legal advice and does not establish any fact not stated in those documents. Review with a lawyer licensed by the Law Society of Ontario before relying on it."
}`;

export interface CaseTimelineDeps extends PortAuthDeps {
  generate?: GenerateFn;
}

/** Same extraction strategy as the Express extractJson for a model reply: whole text, fenced block, then outermost braces. */
export function extractTimelineJson(text: string): unknown {
  const trimmed = text.trim();
  try { return parseJsonLenient(trimmed); } catch { /* next strategy */ }
  const fenced = extractFencedBlock(trimmed, { trimTrailingWhitespace: true });
  if (fenced !== null) {
    try { return parseJsonLenient(fenced.trim()); } catch { /* next strategy */ }
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try { return parseJsonLenient(trimmed.substring(start, end + 1)); } catch { /* fall through */ }
  }
  // Same classification as the Express extractJson: a truncated reply is retryable, anything else asks the parent to retry.
  throw new AnalyzerError(
    'AI_RESPONSE_INVALID',
    422,
    'The AI analysis response could not be formatted cleanly. Please retry analysis.',
    true,
  );
}

function errorJson(error: unknown) {
  const formatted = formatAnalyzerErrorResponse(error);
  return Response.json(
    {
      code: formatted.code,
      error: formatted.error,
      retryable: formatted.retryable,
      ...(formatted.code === 'AI_RATE_LIMITED' ? { isRateLimit: true } : {}),
    },
    { status: formatted.statusCode, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } },
  );
}

export async function handleCaseTimeline(
  request: Request,
  env: CaseTimelineEnv,
  deps: CaseTimelineDeps = {},
): Promise<Response> {
  const fetcher = deps.fetcher || fetch;
  const session = await requirePortSession(request, env, { caseAccess: true }, { ...deps, fetcher });
  if (isPortSessionError(session)) return session;

  try {
    let body: { documents?: { name: string; text: string; sourceDate?: string }[]; model?: string; parentClaims?: string } | null;
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: 'Invalid JSON request body.', code: 'INVALID_REQUEST_BODY' }, { status: 400 });
    }
    const { documents, model, parentClaims } = body || {};

    if (!documents || !Array.isArray(documents) || documents.length === 0) {
      return Response.json(
        { error: 'No documents provided. Add at least two documents to the case vault before building a cross-document timeline.' },
        { status: 400 },
      );
    }
    if (documents.length < 2) {
      return Response.json(
        { error: 'A cross-document timeline needs at least two documents to cross-reference. Add more documents to the case vault first.' },
        { status: 400 },
      );
    }

    const trimmedDocs = documents.slice(0, CASE_TIMELINE_MAX_DOCS);
    const documentBlock = trimmedDocs
      .map((d, i) => `--- DOCUMENT ${i + 1}: "${d.name}" ${d.sourceDate ? `(dated/received: ${d.sourceDate})` : ''} ---\n${d.text}`)
      .join('\n\n');

    const claimsBlock = parentClaims && parentClaims.trim()
      ? `\n\nPARENT'S OWN ACCOUNT (check every specific factual claim in this against the documents above, and populate "claimChecks" accordingly — do not skip this):\n${parentClaims.trim()}\n`
      : '';

    const promptText = `Build the cross-document timeline from the following documents. Merge overlapping events, order everything chronologically where dates are known (undated items go in an "undated" group at the end), and apply every rule above.\n\n${documentBlock}${claimsBlock}`;

    const generate = deps.generate || createCloudflareGenerateFn(env, fetcher, 'general');
    const response = await generate(
      {
        system: CASE_TIMELINE_SYSTEM_INSTRUCTION,
        messages: [{ role: 'user', content: [{ type: 'text', text: promptText }] }],
        max_tokens: CASE_TIMELINE_MAX_TOKENS,
      },
      model || CASE_TIMELINE_DEFAULT_MODEL,
    );

    if (!response.text) {
      throw Object.assign(new Error('Empty response received from the timeline service.'), { code: 'AI_RESPONSE_INVALID' });
    }
    return Response.json(extractTimelineJson(response.text), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return errorJson(error);
  }
}

export const onRequestPost = async (context: { request: Request; env: CaseTimelineEnv }): Promise<Response> =>
  handleCaseTimeline(context.request, context.env);
