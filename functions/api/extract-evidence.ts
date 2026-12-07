/**
 * Cloudflare Pages Functions - Evidence log extraction (POST /api/extract-evidence).
 *
 * Port of the Express route in api/_server.ts. The access rule is the Express allowFreeToolUse rule, ported in
 * _express-port-auth.ts: a paid session passes, otherwise one free use per tool per email. The free counter uses the
 * same free_tool_usage table and unique (email, tool) key as Express, so existing usage is respected.
 *
 * Prompt text is copied verbatim from api/_server.ts (api/extract-evidence.test.ts checks it).
 */
import { allowFreeToolUse, aiErrorResponse, type PortAuthEnv, type PortAuthDeps } from './_express-port-auth';
import { createCloudflareGenerateFn, type ModelAdapterEnv } from './_analyzer-model-adapter';
import { parseJsonLenient } from '../../api/services/analyzerSections';
import { extractFencedBlock } from '../../shared/linearText';
import { AnalyzerError } from '../../api/services/analyzerErrors';
import type { GenerateFn } from '../../api/services/analyzerSections';

export type ExtractEvidenceEnv = PortAuthEnv & ModelAdapterEnv;

export const EXTRACT_EVIDENCE_MODEL = 'claude-sonnet-5';
export const EXTRACT_EVIDENCE_MAX_TOKENS = 16000;

export function buildEvidenceSystemInstruction(todayIso: string): string {
  return `You are an expert CYFSA Ontario case analyst assistant powered by Claude specializing in extracting structured evidence audit records from a parent's voice recording or text dictation narrative.
         Your goal is to parse the raw spoken or written narrative into a structured evidentiary journal log entry aligned with Ontario's Child, Youth and Family Services Act (CYFSA) standards.

         Be precise. Distinguish direct first-hand facts from hearsay.
         The current date is ${todayIso}. Use YYYY-MM-DD format for dates. If the user mentions "yesterday", "today", "Friday", etc., calculate relative to ${todayIso}. If no date is mentioned or inferable, default to "${todayIso}".
         End every report with the disclaimer field, unmodified.
         IMPORTANT: Output ONLY the correct JSON structure. Do not output markdown block wrappers unless it is robustly formatted in \`\`\`json ... \`\`\` code blocks. Do not include introductory or concluding conversational prose.`;
}

export function buildEvidencePromptText(narrativeText: string): string {
  return `
        RAW VOICE DICTATION / TEXT NARRATIVE FROM PARENT:
        "${narrativeText}"

        Analyze the narrative above and extract the structural details to generate a formatted evidence log template.
        Your response must STRICTLY match the following JSON schema:
        {
          "date": "YYYY-MM-DD format based on narrative",
          "involvedWorkers": "Names of CAS caseworkers, police officers, or supervisors mentioned, e.g. 'Sarah Finch' or 'Supervisor Miller'",
          "whatHappened": "A concise, objective summary of the direct factual observations and actions that occurred during this visit or call.",
          "statementsMade": "Explicit quotes or spoken statements made by the worker, supervisor, or parent during the interaction.",
          "hearsayFlag": "Must be exactly one of: 'Direct Evidence', 'Hearsay (Worker told me)', or 'Double Hearsay (Worker said another said)'. If the narrative recounts what a worker claimed that a neighbor or third-party said, this constitutes Hearsay or Double Hearsay.",
          "audioPhotoLog": "Suggested trace name for any media or logs described, or a logical description of proof (e.g. 'Thermostat photograph, parent audio recording, door cam footage').",
          "questionsForCounsel": "A highly relevant, strategic question that the parent should ask their family defense lawyer regarding the statutory rules or legal validity of this specific interaction.",
          "disclaimer": "This document is generated for informational/educational purposes only. It does not constitute legal advice or representation. Please consult a lawyer licensed by the Law Society of Ontario, or contact Legal Aid Ontario, before relying on any conclusion in this report."
        }
      `;
}

export interface ExtractEvidenceDeps extends PortAuthDeps {
  generate?: GenerateFn;
  consumeFreeUse?: (key: string, tool: string) => Promise<'granted' | 'used'>;
  now?: () => Date;
}

/** Same extractor as the Express route: whole text, fenced block, then the outermost braces. */
function extractJson(text: string): unknown {
  const trimmed = text.trim();
  try { return parseJsonLenient(trimmed); } catch { /* next */ }
  const fenced = extractFencedBlock(trimmed, { trimTrailingWhitespace: true });
  if (fenced !== null) {
    try { return parseJsonLenient(fenced.trim()); } catch { /* next */ }
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try { return parseJsonLenient(trimmed.substring(start, end + 1)); } catch { /* fall through */ }
  }
  throw new AnalyzerError(
    'AI_RESPONSE_INVALID',
    422,
    'The AI analysis response could not be formatted cleanly. Please retry analysis.',
    true,
  );
}

export async function handleExtractEvidence(request: Request, env: ExtractEvidenceEnv, deps: ExtractEvidenceDeps = {}): Promise<Response> {
  const fetcher = deps.fetcher || fetch;
  const access = await allowFreeToolUse(request, env, 'extract-evidence', {
    ...deps,
    fetcher,
    consumeFreeUse: deps.consumeFreeUse,
  });
  if (access instanceof Response) return access;

  try {
    let body: { narrativeText?: unknown } | null;
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: 'Invalid JSON request body.', code: 'INVALID_REQUEST_BODY' }, { status: 400 });
    }
    const narrativeText = body?.narrativeText;
    if (!narrativeText || typeof narrativeText !== 'string' || narrativeText.trim() === '') {
      return Response.json({ error: 'Narrative text is required for AI information extraction.' }, { status: 400 });
    }

    const todayIso = (deps.now ? deps.now() : new Date()).toISOString().slice(0, 10);
    const generate = deps.generate || createCloudflareGenerateFn(env, fetcher, 'general');
    const response = await generate(
      {
        system: buildEvidenceSystemInstruction(todayIso),
        messages: [{ role: 'user', content: [{ type: 'text', text: buildEvidencePromptText(narrativeText) }] }],
        max_tokens: EXTRACT_EVIDENCE_MAX_TOKENS,
      },
      EXTRACT_EVIDENCE_MODEL,
    );

    if (!response.text) {
      throw new Error('No parsed data returned by AI model.');
    }
    return Response.json(extractJson(response.text), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return aiErrorResponse(error);
  }
}

export const onRequestPost = async (context: { request: Request; env: ExtractEvidenceEnv }): Promise<Response> =>
  handleExtractEvidence(context.request, context.env);
