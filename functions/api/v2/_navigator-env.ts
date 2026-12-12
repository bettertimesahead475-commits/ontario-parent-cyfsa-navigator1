/**
 * Shared wiring for the Navigator assistant routes: flags, identity, providers and paid-call authorization.
 * Feature flag NAVIGATOR_CHAT_ENABLED must be exactly "true"; otherwise every Navigator route answers 404.
 */
import { verifyFirebaseRequest } from '../_auth-check';
import { createRest, type CaseEnv } from '../_parent-cases';
import { takeCapUnit } from '../_free-trial';
import { createStagingCreditRpc } from '../_staging-credit-rpc';
import type { D1Like } from '../../../shared/legal-intelligence/d1-kb';
import type { CapCounter } from '../../../shared/legal-intelligence/chat-budget';
import { authorizeNavigatorCall, type NavigatorBudgetEnv } from '../../../shared/navigator-ai/budget';
import type { ProviderId } from '../../../shared/navigator-ai/types';

export interface NavigatorEnv extends CaseEnv, NavigatorBudgetEnv {
  NAVIGATOR_CHAT_ENABLED?: string;
  /** Comma list of providers the owner approved for this data, e.g. "anthropic" or "anthropic,gemini". Default: anthropic. */
  NAVIGATOR_PROVIDERS?: string;
  ANTHROPIC_API_KEY?: string;
  OPENAI_API_KEY?: string;
  GEMINI_API_KEY?: string;
  NAVIGATOR_ROUTES_FAST?: string;
  NAVIGATOR_ROUTES_STANDARD?: string;
  NAVIGATOR_ROUTES_DEEP?: string;
  NAVIGATOR_RATE_CARD?: string;
  NAVIGATOR_MAX_TURN_COST_USD?: string;
  /** Same gate as legal chat: the chatbot tables are applied on a verified database. Off: ephemeral conversations. */
  LEGAL_CHAT_STORE_CONFIRMED?: string;
  /** "true" only after create_navigator_memory.sql is applied. Off: no memory reads or writes. */
  NAVIGATOR_MEMORY_STORE_CONFIRMED?: string;
  NAVIGATOR_SEMANTIC_MEMORY_ENABLED?: string;
  /** "true" lets the assistant read the caller's own Case Workspace documents and findings. */
  NAVIGATOR_CASE_ACCESS_ENABLED?: string;
  LEGAL_KB_DB?: D1Like;
  LEGAL_CHAT_VERIFIED_CORPUS_VERSION?: string;
  /** "openai" enables server text-to-speech. Unset: the browser's own voice is used. */
  NAVIGATOR_TTS_PROVIDER?: string;
  NAVIGATOR_TTS_MODEL?: string;
  NAVIGATOR_TTS_VOICE?: string;
}

export const NO_STORE_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

export const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...NO_STORE_HEADERS, ...extra } });

export const isNavigatorEnabled = (env: NavigatorEnv) => env.NAVIGATOR_CHAT_ENABLED === 'true';

export const notFound = () => json({ error: 'NOT_FOUND' }, 404);

export async function verifiedUid(request: Request, env: NavigatorEnv, authenticate = verifyFirebaseRequest): Promise<string | Response> {
  const identity = await authenticate(request, env as never);
  if (identity.status !== 'verified') return json({ error: 'SIGN_IN_REQUIRED', message: 'Please sign in.' }, identity.status === 'unavailable' ? 503 : 401);
  return identity.uid;
}

/** Providers that are both approved by the owner and have a server-side key. */
export function availableProviders(env: NavigatorEnv): Set<ProviderId> {
  const approved = new Set((env.NAVIGATOR_PROVIDERS ?? 'anthropic').split(',').map((p) => p.trim().toLowerCase()));
  const out = new Set<ProviderId>();
  if (approved.has('anthropic') && env.ANTHROPIC_API_KEY?.trim()) out.add('anthropic');
  if (approved.has('openai') && env.OPENAI_API_KEY?.trim()) out.add('openai');
  if (approved.has('gemini') && env.GEMINI_API_KEY?.trim()) out.add('gemini');
  return out;
}

export function tryRest(env: NavigatorEnv, fetcher: typeof fetch) {
  try {
    return createRest(env, fetcher);
  } catch {
    return null;
  }
}

/** Fail-closed paid-call authorization backed by the staging credit RPC counters. */
export function navigatorAuthorizer(env: NavigatorEnv, uid: string, fetcher: typeof fetch) {
  return () => {
    const rpc = createStagingCreditRpc(env as never, fetcher);
    const counter: CapCounter = (key, limit) => takeCapUnit(key, crypto.randomUUID(), limit, rpc);
    return authorizeNavigatorCall({ env, uid, counter });
  };
}
