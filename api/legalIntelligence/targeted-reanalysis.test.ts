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

import { runTargetedReanalysis, type TargetedReanalysisInput } from '../../functions/api/_targeted-reanalysis';
import type { CreditRpc } from '../../functions/api/_paid-credit-reservation';

const SESSION = '11111111-2222-4333-8444-555555555555';
const DOC = { id: 'doc-1', deleted: false, hasText: true, ownerAccountId: 'acct-a' };
const REQUEST = 'req-reanalysis-0001';

/** Minimal fake of the staging credit RPC, keyed by request id. */
function fakeRpc(opts: { reserve?: string; finalize?: string; release?: string } = {}) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const rpc: CreditRpc = async (name, args) => {
    calls.push({ name, args });
    if (name === 'paid_reserve_credit') {
      return opts.reserve === 'reserved' || opts.reserve === undefined
        ? { status: 'reserved', reservation_id: 'res-1' }
        : { status: opts.reserve };
    }
    if (name === 'paid_finalize_credit') return { status: opts.finalize ?? 'consumed' };
    if (name === 'paid_release_credit') return { status: opts.release ?? 'released' };
    throw new Error('unexpected rpc ' + name);
  };
  return { rpc, calls, names: () => calls.map((c) => c.name) };
}

const env = { STAGING_SUPABASE_URL: 'https://example.supabase.co', STAGING_SUPABASE_READ_KEY: 'k', STAGING_SUPABASE_SERVICE_ROLE_KEY: 'k' };

function input(over: Partial<TargetedReanalysisInput> = {}): TargetedReanalysisInput {
  return {
    env,
    verifiedFirebaseUid: 'uid-a',
    sessionId: SESSION,
    requestId: REQUEST,
    confirmed: true,
    document: DOC,
    callerAccountId: 'acct-a',
    rpc: fakeRpc().rpc,
    analyzeAndSave: vi.fn(async () => ({ versionId: 'v-2' })),
    ...over,
  };
}

beforeEach(() => vi.clearAllMocks());

describe('targeted reanalysis: confirmation and ownership come before any credit', () => {
  it('does nothing without the customer confirmation', async () => {
    const { rpc, calls } = fakeRpc();
    const analyzeAndSave = vi.fn(async () => ({ versionId: 'v' }));
    const out = await runTargetedReanalysis(input({ confirmed: false, rpc, analyzeAndSave }));
    expect(out).toEqual({ status: 'confirmation_required' });
    expect(calls).toHaveLength(0);
    expect(analyzeAndSave).not.toHaveBeenCalled();
  });

  it('refuses another account’s document with no credit touched', async () => {
    const { rpc, calls } = fakeRpc();
    const analyzeAndSave = vi.fn(async () => ({ versionId: 'v' }));
    const out = await runTargetedReanalysis(input({ callerAccountId: 'acct-b', rpc, analyzeAndSave }));
    expect(out).toEqual({ status: 'refused', reason: 'NOT_OWNER' });
    expect(calls).toHaveLength(0);
    expect(analyzeAndSave).not.toHaveBeenCalled();
  });

  it('refuses a deleted or text-less document', async () => {
    const { rpc, calls } = fakeRpc();
    expect(await runTargetedReanalysis(input({ document: { ...DOC, deleted: true }, rpc }))).toEqual({ status: 'refused', reason: 'DELETED' });
    expect(await runTargetedReanalysis(input({ document: { ...DOC, hasText: false }, rpc }))).toEqual({ status: 'refused', reason: 'NO_TEXT' });
    expect(calls).toHaveLength(0);
  });
});

describe('targeted reanalysis: paid path', () => {
  it('reserves, runs and saves a new version, then finalizes and delivers the version id', async () => {
    const { rpc, names } = fakeRpc();
    const analyzeAndSave = vi.fn(async () => ({ versionId: 'v-2' }));
    const out = await runTargetedReanalysis(input({ rpc, analyzeAndSave }));
    expect(out).toEqual({ status: 'delivered', versionId: 'v-2' });
    expect(analyzeAndSave).toHaveBeenCalledTimes(1);
    expect(analyzeAndSave).toHaveBeenCalledWith('doc-1', REQUEST);
    expect(names()).toEqual(['paid_reserve_credit', 'paid_finalize_credit']);
  });

  it('releases the reservation and never finalizes when the analysis throws', async () => {
    const { rpc, names, calls } = fakeRpc();
    const analyzeAndSave = vi.fn(async () => { throw new Error('model timeout'); });
    const out = await runTargetedReanalysis(input({ rpc, analyzeAndSave }));
    expect(out).toEqual({ status: 'failed' });
    expect(names()).toEqual(['paid_reserve_credit', 'paid_release_credit']);
    expect(calls[1].args).toMatchObject({ p_reservation_id: 'res-1', p_request: REQUEST });
  });

  it('releases rather than consuming a credit when the version cannot be saved', async () => {
    const { rpc, names } = fakeRpc();
    const analyzeAndSave = vi.fn(async () => { throw new Error('storage unavailable'); });
    const out = await runTargetedReanalysis(input({ rpc, analyzeAndSave }));
    expect(out.status).toBe('failed');
    expect(names()).not.toContain('paid_finalize_credit');
    expect(names()).toContain('paid_release_credit');
  });

  it('reports unavailable and does not deliver when finalization fails after the save', async () => {
    const { rpc } = fakeRpc({ finalize: 'unavailable' });
    const out = await runTargetedReanalysis(input({ rpc }));
    expect(out).toEqual({ status: 'unavailable' });
  });

  it('stops at the monthly or total limit without running the analyzer', async () => {
    const analyzeAndSave = vi.fn(async () => ({ versionId: 'v' }));
    const out = await runTargetedReanalysis(input({ rpc: fakeRpc({ reserve: 'limit' }).rpc, analyzeAndSave }));
    expect(out).toEqual({ status: 'limit' });
    expect(analyzeAndSave).not.toHaveBeenCalled();
  });
});

describe('targeted reanalysis: duplicate requests never charge or run twice', () => {
  it.each(['joined', 'consumed', 'in_progress'])('a request already %s runs the analyzer zero times', async (state) => {
    const analyzeAndSave = vi.fn(async () => ({ versionId: 'v' }));
    const out = await runTargetedReanalysis(input({ rpc: fakeRpc({ reserve: state }).rpc, analyzeAndSave }));
    expect(out).toEqual({ status: 'in_progress' });
    expect(analyzeAndSave).not.toHaveBeenCalled();
  });

  it('a retry after a delivered request reserves only through the idempotent key', async () => {
    const shared = fakeRpc();
    const analyzeAndSave = vi.fn(async () => ({ versionId: 'v-2' }));
    await runTargetedReanalysis(input({ rpc: shared.rpc, analyzeAndSave }));
    // The same request now reports 'consumed' at the RPC, as the database would.
    const retry = fakeRpc({ reserve: 'consumed' });
    const second = await runTargetedReanalysis(input({ rpc: retry.rpc, analyzeAndSave }));
    expect(second).toEqual({ status: 'in_progress' });
    expect(analyzeAndSave).toHaveBeenCalledTimes(1);
  });
});
