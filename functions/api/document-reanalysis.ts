/**
 * POST /api/document-reanalysis (Cloudflare Pages Function).
 *
 * Off by default: returns 404 unless DOCUMENT_REANALYSIS_ENABLED is exactly "true". The flag is checked before any
 * dependency is built, so a disabled route touches no database, object store or model. Every other gate lives in
 * handleTargetedReanalysis: analyzer flag, verified sign-in, confirmation, ownership, audience, then the paid credit.
 */
import { verifyFirebaseRequest } from './_auth-check';
import { createRest, type CaseEnv } from './_parent-cases';
import { supabaseObjectStore } from './_case-documents';
import type { ModelAdapterEnv } from './_analyzer-model-adapter';
import { createStagingCreditRpc } from './_staging-credit-rpc';
import { handleTargetedReanalysis, type ReanalysisRouteDeps } from './_targeted-reanalysis-route';
import {
  accountIdFor,
  buildReanalysisPrompt,
  isMatterReviewer,
  loadDocument,
  productionGenerate,
  reanalysisModel,
} from './_reanalysis-adapters';

interface Env extends CaseEnv, ModelAdapterEnv {
  DOCUMENT_REANALYSIS_ENABLED?: string;
  ANALYZER_ENABLED?: string;
}

const DEFAULT_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

export function buildReanalysisDeps(env: Env, fetcher: typeof fetch): ReanalysisRouteDeps {
  const rest = createRest(env, fetcher);
  const objects = supabaseObjectStore(env, fetcher);
  const restCall = (method: 'GET' | 'POST', path: string) => rest(method, path);
  return {
    env,
    verifyUid: async (request) => {
      const identity = await verifyFirebaseRequest(request, env as never);
      return identity.status === 'verified' ? identity.uid : null;
    },
    accountIdFor: (uid) => accountIdFor(restCall, uid),
    loadDocument: (documentId) => loadDocument(restCall, objects, documentId),
    isMatterReviewer: async (uid, documentId) => {
      const doc = await loadDocument(restCall, objects, documentId);
      return doc ? isMatterReviewer(restCall, uid, doc) : false;
    },
    rpc: createStagingCreditRpc(env, fetcher),
    rest: (method, path, body, prefer) => rest(method as 'GET' | 'POST', path, body, prefer),
    model: reanalysisModel(productionGenerate(env, fetcher)),
    buildPrompt: buildReanalysisPrompt,
  };
}

export const onRequestPost = async ({ request, env }: { request: Request; env: Env }): Promise<Response> => {
  if (env.DOCUMENT_REANALYSIS_ENABLED !== 'true') {
    return Response.json({ error: 'NOT_FOUND' }, { status: 404, headers: DEFAULT_HEADERS });
  }
  let deps: ReanalysisRouteDeps;
  try {
    deps = buildReanalysisDeps(env, fetch);
  } catch {
    return Response.json({ error: 'CASE_DATABASE_UNAVAILABLE' }, { status: 503, headers: DEFAULT_HEADERS });
  }
  return handleTargetedReanalysis(request, deps);
};

/** Other methods: hidden (404) while the flag is off, 405 when it is on. */
export const onRequest = async ({ env }: { request: Request; env: Env }): Promise<Response> => {
  if (env.DOCUMENT_REANALYSIS_ENABLED !== 'true') {
    return Response.json({ error: 'NOT_FOUND' }, { status: 404, headers: DEFAULT_HEADERS });
  }
  return Response.json({ error: 'METHOD_NOT_ALLOWED' }, { status: 405, headers: { ...DEFAULT_HEADERS, Allow: 'POST' } });
};
