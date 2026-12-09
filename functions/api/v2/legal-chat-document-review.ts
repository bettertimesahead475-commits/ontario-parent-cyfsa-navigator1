import { verifyFirebaseRequest } from '../_auth-check';
import { CASE_SUPPLEMENT_CORPUS, CHARTER_CASE_CORPUS, loadCaseReviewSupplement } from '../_legal-case-review-sources';
import { EXPANDED_REVIEWED_CORPUS_VERSION, loadLegalKnowledgeBase, REVIEWED_CORPUS_VERSION } from './legal-chat';
import type { D1Like } from '../../../shared/legal-intelligence/d1-kb';
import type { LegalModel } from '../../../shared/legal-intelligence/llm-port';
import {
  parseWorkspaceReview, WORKSPACE_REVIEW_MAX_OUTPUT, workspaceReview, WorkspaceReviewError,
} from '../../../shared/legal-intelligence/workspace-review';

const MODEL = 'claude-sonnet-5';
const MAX_INPUT_TOKENS = 130_000;
const MAX_COST_CENTS = 30; // Standard API $2/$10 per million tokens; $0.28 at the enforced input/output maxima.
const MAX_BODY_BYTES = 260_000;
const HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
interface Env {
  FIREBASE_PROJECT_ID?: string;
  LEGAL_CHAT_CASE_REVIEW_ENABLED?: string;
  LEGAL_CHAT_CASE_REVIEW_MODE?: string;
  LEGAL_CHAT_CASE_REVIEW_PILOT_UID?: string;
  LEGAL_CHAT_CASE_REVIEW_PILOT_UTC_DAY?: string;
  LEGAL_CHAT_VERIFIED_CORPUS_VERSION?: string;
  LEGAL_CHAT_CASE_REVIEW_CORPUS_VERSION?: string;
  LEGAL_CHAT_CASE_REVIEW_CHARTER_CORPUS_VERSION?: string;
  AI_EMERGENCY_STOP?: string;
  LEGAL_CHAT_CASE_REVIEW_DAILY_US_CENTS?: string;
  LEGAL_CHAT_CASE_REVIEW_MONTHLY_US_CENTS?: string;
  LEGAL_CHAT_CASE_REVIEW_USER_DAILY_TURNS?: string;
  LEGAL_CHAT_CASE_REVIEW_BUDGET_SECRET?: string;
  LEGAL_KB_DB?: D1Like;
  ANTHROPIC_API_KEY?: string;
}
type ReviewDeps = { authenticate?: typeof verifyFirebaseRequest; fetcher?: typeof fetch };
const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: HEADERS });
const fail = (status: number, error: string) => reply({ error }, status);
const unavailable = () => new WorkspaceReviewError(503, 'CASE_REVIEW_UNAVAILABLE');

function boundedInt(raw: string | undefined, min: number, max: number): number | null {
  if (!raw || !/^\d{1,5}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= min && n <= max ? n : null;
}
async function readJson(req: Request): Promise<unknown> {
  if (Number(req.headers.get('content-length') || '0') > MAX_BODY_BYTES) throw new WorkspaceReviewError(413, 'CASE_REVIEW_TOO_LARGE');
  const reader = req.body?.getReader();
  if (!reader) throw new WorkspaceReviewError(400, 'INVALID_CASE_REVIEW');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let body = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) { void reader.cancel().catch(() => undefined); throw new WorkspaceReviewError(413, 'CASE_REVIEW_TOO_LARGE'); }
      body += decoder.decode(value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } catch (e) {
    if (e instanceof WorkspaceReviewError) throw e;
    throw new WorkspaceReviewError(400, 'INVALID_CASE_REVIEW');
  } finally {
    reader.releaseLock();
  }
}

async function accountKey(uid: string, secret: string): Promise<string> {
  const bytes = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', bytes.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const hash = await crypto.subtle.sign('HMAC', key, bytes.encode(uid));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

export async function reserveDocumentReview(db: D1Like, uid: string, secret: string, dailyCents: number, monthlyCents: number, userTurns: number, now = new Date()): Promise<boolean> {
  const day = now.toISOString().slice(0, 10);
  const month = day.slice(0, 7);
  const key = await accountKey(day + '\n' + uid, secret);
  // One SQLite write statement checks and reserves atomically. Even an uncertain provider response consumes
  // the reservation so a retry can't exceed the daily ceiling. Neither input nor response is ever stored.
  const result = await db.prepare(`INSERT INTO workspace_legal_review_budget
    (attempt_id, utc_day, anonymous_account, reserved_cents)
    SELECT ?1, ?2, ?3, ?4
    WHERE COALESCE((SELECT SUM(reserved_cents) FROM workspace_legal_review_budget WHERE utc_day = ?2), 0) + ?4 <= ?5
      AND (SELECT COUNT(*) FROM workspace_legal_review_budget WHERE utc_day = ?2 AND anonymous_account = ?3) < ?6
      AND COALESCE((SELECT SUM(reserved_cents) FROM workspace_legal_review_budget
        WHERE utc_day >= ?7 || '-01' AND utc_day <= ?7 || '-31'), 0) + ?4 <= ?8
    RETURNING attempt_id`)
    .bind(crypto.randomUUID(), day, key, MAX_COST_CENTS, dailyCents, userTurns, month, monthlyCents).first<{ attempt_id: string }>();
  return !!result?.attempt_id;
}

function modelForReview(env: Env, uid: string, dailyCents: number, monthlyCents: number, userTurns: number, fetcher: typeof fetch, now: Date): LegalModel {
  return async ({ system, user, maxTokens, timeoutMs }) => {
    if (!await reserveDocumentReview(env.LEGAL_KB_DB!, uid, env.LEGAL_CHAT_CASE_REVIEW_BUDGET_SECRET!, dailyCents, monthlyCents, userTurns, now)) {
      throw new WorkspaceReviewError(429, 'CASE_REVIEW_LIMIT_REACHED');
    }
    const headers = { 'x-api-key': env.ANTHROPIC_API_KEY!, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
    const payload = { model: MODEL, system, messages: [{ role: 'user', content: user }] };
    // Count input before generating. The provider's estimate can differ slightly; the fixed reservation includes a buffer.
    const count = await fetcher('https://api.anthropic.com/v1/messages/count_tokens', {
      method: 'POST', headers, redirect: 'manual', signal: AbortSignal.timeout(8000), body: JSON.stringify(payload),
    });
    const tokens = count.ok ? (await count.json() as { input_tokens?: number }).input_tokens : null;
    if (typeof tokens !== 'number' || !Number.isInteger(tokens) || tokens < 1) throw unavailable();
    if (tokens > MAX_INPUT_TOKENS) throw new WorkspaceReviewError(413, 'CASE_REVIEW_TOO_LARGE');
    // No tools, prompt-cache option, automatic retries, or extended thinking.
    const upstream = await fetcher('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ ...payload, max_tokens: Math.min(maxTokens, WORKSPACE_REVIEW_MAX_OUTPUT), thinking: { type: 'disabled' } }),
    });
    if (!upstream.ok) throw unavailable();
    const response = await upstream.json() as { model?: string; stop_reason?: string; content?: Array<{ type: string; text?: string }>; usage?: { input_tokens?: number; output_tokens?: number } };
    if (response.stop_reason !== 'end_turn' || !Array.isArray(response.content)) throw unavailable();
    const text = response.content.filter(x => x.type === 'text').map(x => x.text || '').join('');
    if (!text.trim()) throw unavailable();
    return { text, model: response.model ?? MODEL, inputTokens: response.usage?.input_tokens ?? tokens, outputTokens: response.usage?.output_tokens ?? 0 };
  };
}

export async function handleDocumentReview(request: Request, env: Env, deps: ReviewDeps = {}): Promise<Response> {
  if (env.LEGAL_CHAT_CASE_REVIEW_ENABLED !== 'true') return fail(404, 'NOT_FOUND');
  if (env.AI_EMERGENCY_STOP === 'true') return fail(503, 'CASE_REVIEW_UNAVAILABLE');
  if (request.method !== 'POST') return fail(405, 'METHOD_NOT_ALLOWED');
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return fail(415, 'INVALID_CASE_REVIEW');
  try {
    const identity = await (deps.authenticate ?? verifyFirebaseRequest)(request, env);
    if (identity.status !== 'verified' || !identity.emailVerified) {
      return fail(identity.status === 'unavailable' ? 503 : 401, 'SIGN_IN_REQUIRED');
    }
    const mode = env.LEGAL_CHAT_CASE_REVIEW_MODE;
    const now = new Date();
    if (mode !== 'pilot' && mode !== 'production') return fail(503, 'CASE_REVIEW_UNAVAILABLE');
    if (mode === 'pilot' && (!env.LEGAL_CHAT_CASE_REVIEW_PILOT_UID ||
      env.LEGAL_CHAT_CASE_REVIEW_PILOT_UID !== identity.uid ||
      env.LEGAL_CHAT_CASE_REVIEW_PILOT_UTC_DAY !== now.toISOString().slice(0, 10))) {
      return fail(403, 'CASE_REVIEW_NOT_IN_PILOT');
    }
    const daily = boundedInt(env.LEGAL_CHAT_CASE_REVIEW_DAILY_US_CENTS, MAX_COST_CENTS, mode === 'pilot' ? 300 : 10_000);
    const monthly = boundedInt(env.LEGAL_CHAT_CASE_REVIEW_MONTHLY_US_CENTS, MAX_COST_CENTS, mode === 'pilot' ? 300 : 30_000);
    const userTurns = boundedInt(env.LEGAL_CHAT_CASE_REVIEW_USER_DAILY_TURNS, 1, 10);
    const generalCorpusVersion = env.LEGAL_CHAT_VERIFIED_CORPUS_VERSION;
    const hasVerifiedGeneralCorpus = generalCorpusVersion === REVIEWED_CORPUS_VERSION || generalCorpusVersion === EXPANDED_REVIEWED_CORPUS_VERSION;
    if (!daily || !monthly || monthly < daily || !userTurns || !env.LEGAL_KB_DB || !hasVerifiedGeneralCorpus ||
      env.LEGAL_CHAT_CASE_REVIEW_CORPUS_VERSION !== CASE_SUPPLEMENT_CORPUS ||
      env.LEGAL_CHAT_CASE_REVIEW_CHARTER_CORPUS_VERSION !== CHARTER_CASE_CORPUS ||
      !env.ANTHROPIC_API_KEY || (env.LEGAL_CHAT_CASE_REVIEW_BUDGET_SECRET?.length ?? 0) < 32) return fail(503, 'CASE_REVIEW_UNAVAILABLE');
    const input = parseWorkspaceReview(await readJson(request));
    // General-chat scope can grow independently. Only the original reviewed base and the
    // document-review-specific supplemental packages below belong in the case-review prompt.
    const [kb, supplement] = await Promise.all([
      loadLegalKnowledgeBase({ LEGAL_KB_DB: env.LEGAL_KB_DB, LEGAL_CHAT_VERIFIED_CORPUS_VERSION: REVIEWED_CORPUS_VERSION }),
      loadCaseReviewSupplement(env.LEGAL_KB_DB),
    ]);
    if (!kb || !supplement) return fail(503, 'CASE_REVIEW_UNAVAILABLE');
    return reply(await workspaceReview(input, [...kb.rows, ...supplement], modelForReview(env, identity.uid, daily, monthly, userTurns, deps.fetcher ?? fetch, now)));
  } catch (error) {
    if (error instanceof WorkspaceReviewError) return fail(error.status, error.code);
    // Upstream error bodies can contain client material. Do not log or echo them.
    return fail(503, 'CASE_REVIEW_UNAVAILABLE');
  }
}

export const onRequest = ({ request, env }: { request: Request; env: Env }) => handleDocumentReview(request, env);
