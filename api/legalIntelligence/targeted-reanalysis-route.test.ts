import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../functions/api/_supabase-paid-session', () => ({
  readVerifiedPaidSession: vi.fn(async () => ({
    status: 'verified',
    session: {
      sessionId: '11111111-2222-4333-8444-555555555555',
      ownerUid: 'uid-a',
      tier: 'Pro',
      issuedAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
  })),
}));

import { handleTargetedReanalysis, type ReanalysisRouteDeps } from '../../functions/api/_targeted-reanalysis-route';

const DOC_ID = '66666666-6666-4666-8666-666666666666';
const SESSION = '11111111-2222-4333-8444-555555555555';
const ACCOUNT = '55555555-5555-4555-8555-555555555555';

function makeDeps(over: Partial<ReanalysisRouteDeps> & { rpcStatus?: string; modelText?: string } = {}) {
  const rpcCalls: string[] = [];
  const restCalls: string[] = [];
  const modelCalls: number[] = [];
  const deps: ReanalysisRouteDeps = {
    env: {
      DOCUMENT_REANALYSIS_ENABLED: 'true',
      ANALYZER_ENABLED: 'true',
      STAGING_SUPABASE_URL: 'https://example.supabase.co',
      STAGING_SUPABASE_READ_KEY: 'k',
      STAGING_SUPABASE_SERVICE_ROLE_KEY: 'k',
    },
    verifyUid: async () => 'uid-a',
    accountIdFor: async () => ACCOUNT,
    loadDocument: async () => ({ id: DOC_ID, deleted: false, hasText: true, ownerAccountId: ACCOUNT, text: 'Visit on 2026-01-05.' }),
    isMatterReviewer: async () => false,
    rpc: async (name) => {
      rpcCalls.push(name);
      if (name === 'paid_reserve_credit') return (over.rpcStatus ?? 'reserved') === 'reserved'
        ? { status: 'reserved', reservation_id: 'res-1' }
        : { status: over.rpcStatus as string };
      if (name === 'paid_finalize_credit') return { status: 'consumed' };
      return { status: 'released' };
    },
    rest: async (method, path) => {
      restCalls.push(`${method} ${path.split('?')[0]}`);
      if (method === 'GET') return [];
      return [{ id: 'ver-1', version_no: 1 }];
    },
    model: async () => {
      modelCalls.push(1);
      return over.modelText ?? '{"summary":"Visit noted on 2026-01-05.","points":[]}';
    },
    buildPrompt: (text) => ({ system: 'sys', user: text }),
    ...over,
  };
  return { deps, rpcCalls, restCalls, modelCalls };
}

function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request('https://example.test/api/document-reanalysis', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-PS-Session': SESSION, ...headers },
    body: JSON.stringify(body),
  });
}

const good = { documentId: DOC_ID, requestId: 'req-reanalysis-0001', confirmed: true };

beforeEach(() => vi.clearAllMocks());

describe('reanalysis route: gates that stop before any credit or model call', () => {
  it('is hidden (404) until the feature flag is on', async () => {
    const { deps, rpcCalls, modelCalls } = makeDeps({ env: { ...makeDeps().deps.env, DOCUMENT_REANALYSIS_ENABLED: 'false' } });
    const res = await handleTargetedReanalysis(post(good), deps);
    expect(res.status).toBe(404);
    expect(rpcCalls).toHaveLength(0);
    expect(modelCalls).toHaveLength(0);
  });

  it('returns 503 when the analyzer is disabled', async () => {
    const { deps, rpcCalls } = makeDeps({ env: { ...makeDeps().deps.env, ANALYZER_ENABLED: 'false' } });
    expect((await handleTargetedReanalysis(post(good), deps)).status).toBe(503);
    expect(rpcCalls).toHaveLength(0);
  });

  it('requires a verified sign-in', async () => {
    const { deps, rpcCalls } = makeDeps({ verifyUid: async () => null });
    expect((await handleTargetedReanalysis(post(good), deps)).status).toBe(401);
    expect(rpcCalls).toHaveLength(0);
  });

  it('requires the customer confirmation', async () => {
    const { deps, rpcCalls, modelCalls } = makeDeps();
    expect((await handleTargetedReanalysis(post({ ...good, confirmed: false }), deps)).status).toBe(400);
    expect(rpcCalls).toHaveLength(0);
    expect(modelCalls).toHaveLength(0);
  });

  it('ignores any uid in the body; identity comes from the verified token only', async () => {
    const seenUids: string[] = [];
    const { deps } = makeDeps({ accountIdFor: async (uid) => { seenUids.push(uid); return ACCOUNT; } });
    await handleTargetedReanalysis(post({ ...good, uid: 'uid-attacker' }), deps);
    expect(seenUids).toEqual(['uid-a']);
  });

  it('refuses another account’s document with 404 and no credit touched', async () => {
    const { deps, rpcCalls, modelCalls } = makeDeps({
      loadDocument: async () => ({ id: DOC_ID, deleted: false, hasText: true, ownerAccountId: 'acct-other', text: 'x' }),
    });
    const res = await handleTargetedReanalysis(post(good), deps);
    expect(res.status).toBe(404);
    expect(rpcCalls).toHaveLength(0);
    expect(modelCalls).toHaveLength(0);
  });

  it('denies professional mode to a non-reviewer before any credit is touched', async () => {
    const { deps, rpcCalls, modelCalls } = makeDeps({ isMatterReviewer: async () => false });
    const res = await handleTargetedReanalysis(post({ ...good, audience: 'professional' }), deps);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'PROFESSIONAL_MODE_REQUIRES_REVIEWER' });
    expect(rpcCalls).toHaveLength(0);
    expect(modelCalls).toHaveLength(0);
  });

  it('rejects an unknown audience', async () => {
    const { deps, rpcCalls } = makeDeps();
    expect((await handleTargetedReanalysis(post({ ...good, audience: 'admin' }), deps)).status).toBe(400);
    expect(rpcCalls).toHaveLength(0);
  });

  it('requires the signed-in Pro session header', async () => {
    const { deps, rpcCalls } = makeDeps();
    const res = await handleTargetedReanalysis(post(good, { 'X-PS-Session': '' }), deps);
    expect(res.status).toBe(403);
    expect(rpcCalls).toHaveLength(0);
  });
});

describe('reanalysis route: paid path', () => {
  it('returns the saved version for the parent audience by default', async () => {
    const { deps, rpcCalls, restCalls } = makeDeps();
    const res = await handleTargetedReanalysis(post(good), deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'delivered', versionId: 'ver-1', audience: 'parent' });
    expect(rpcCalls).toEqual(['paid_reserve_credit', 'paid_finalize_credit']);
    expect(restCalls.some((c) => c.startsWith('POST') && c.includes('navigator_document_analysis_versions'))).toBe(true);
  });

  it('gives professional mode to a verified reviewer', async () => {
    const { deps } = makeDeps({ isMatterReviewer: async () => true });
    const res = await handleTargetedReanalysis(post({ ...good, audience: 'professional' }), deps);
    expect(await res.json()).toMatchObject({ status: 'delivered', audience: 'professional' });
  });

  it('a model answer that is not a JSON object releases the credit and saves nothing', async () => {
    const { deps, rpcCalls, restCalls } = makeDeps({ modelText: 'not json at all' });
    const res = await handleTargetedReanalysis(post(good), deps);
    expect(res.status).toBe(502);
    expect(rpcCalls).toEqual(['paid_reserve_credit', 'paid_release_credit']);
    expect(restCalls.some((c) => c.startsWith('POST'))).toBe(false);
  });

  it('a JSON array instead of an object is treated as invalid output', async () => {
    const { deps, rpcCalls } = makeDeps({ modelText: '[1,2,3]' });
    expect((await handleTargetedReanalysis(post(good), deps)).status).toBe(502);
    expect(rpcCalls).not.toContain('paid_finalize_credit');
  });

  it('a retried request that already consumed its credit runs the model zero more times', async () => {
    const { deps, modelCalls } = makeDeps({ rpcStatus: 'consumed' });
    const res = await handleTargetedReanalysis(post(good), deps);
    expect(res.status).toBe(409);
    expect(modelCalls).toHaveLength(0);
  });

  it('reports the limit with 402 and runs nothing', async () => {
    const { deps, modelCalls } = makeDeps({ rpcStatus: 'limit' });
    expect((await handleTargetedReanalysis(post(good), deps)).status).toBe(402);
    expect(modelCalls).toHaveLength(0);
  });
});
