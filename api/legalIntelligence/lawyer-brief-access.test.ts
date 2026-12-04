import { describe, expect, it } from 'vitest';
import type { CaseSnapshot } from '../../shared/legal-intelligence/chat-service';
import { createSupabaseCaseProvider, type RestCall } from '../../shared/legal-intelligence/supabase-chat-adapters';

const MATTER = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = '55555555-5555-4555-8555-555555555555';
const OWNER = { uid: 'uid-owner' };

type Opts = { matterOwnerUid?: string; members?: unknown[]; memberLookupFails?: boolean; report?: unknown };

function fakeRest(opts: Opts = {}) {
  const calls: string[] = [];
  const matters = opts.matterOwnerUid === 'none' ? [] : [{ id: MATTER, account_id: ACCOUNT, accounts: { firebase_uid: opts.matterOwnerUid ?? 'uid-owner' } }];
  const report = opts.report ?? { lawyerCaseBrief: ['Issue: notice timing. Verify against the order.'] };
  const rest: RestCall = async (_method, path) => {
    calls.push(path);
    if (path.startsWith('navigator_matters?')) {
      // Honour the filters the query names, so an owner or account mismatch cannot pass by accident.
      const uid = /accounts\.firebase_uid=eq\.([^&]+)/.exec(path)?.[1];
      const accountId = /(?:^|[?&])account_id=eq\.([^&]+)/.exec(path)?.[1];
      return matters.filter((m) => (uid === undefined || m.accounts.firebase_uid === uid) && (accountId === undefined || m.account_id === accountId));
    }
    if (path.startsWith('navigator_case_items')) return [];
    if (path.startsWith('navigator_case_assessments')) return [{ report }];
    if (path.startsWith('navigator_matter_members')) {
      if (opts.memberLookupFails) throw new Error('upstream down');
      // Honour the account and role filters, so only the caller's own REVIEWER row counts.
      const accountId = /account_id=eq\.([^&]+)/.exec(path)?.[1];
      const role = /role=eq\.([^&]+)/.exec(path)?.[1];
      return (opts.members ?? []).filter((m: any) =>
        (accountId === undefined || m.account_id === undefined || m.account_id === accountId) &&
        (role === undefined || m.role === role));
    }
    return [];
  };
  return { rest, calls };
}

const briefOf = (c: CaseSnapshot | null) => c?.analyzerFindings.filter((f) => f.origin === 'lawyer_case_brief') ?? [];

describe('Lawyer Case Brief access for the legal assistant', () => {
  it('returns brief points labelled as AI interpretation when the owner also holds REVIEWER on the matter', async () => {
    const { rest, calls } = fakeRest({ members: [{ role: 'REVIEWER' }] });
    const c = await createSupabaseCaseProvider(rest).getCase(MATTER, OWNER);
    const brief = briefOf(c);
    expect(brief).toHaveLength(1);
    expect(brief[0]).toMatchObject({ label: 'AI_INTERPRETATION', origin: 'lawyer_case_brief', documentId: null });
    expect(brief[0].summary).toContain('[Lawyer Case Brief]');
    const memberCall = calls.find((p) => p.startsWith('navigator_matter_members'));
    expect(memberCall).toContain('role=eq.REVIEWER');
    expect(memberCall).toContain(`account_id=eq.${ACCOUNT}`);
  });

  it('leaves the brief out when the only REVIEWER is on another account, even on the same matter', async () => {
    const { rest } = fakeRest({ members: [{ role: 'REVIEWER', account_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }] });
    expect(briefOf(await createSupabaseCaseProvider(rest).getCase(MATTER, OWNER))).toEqual([]);
  });

  it('leaves the brief out when the owner has no REVIEWER membership', async () => {
    const { rest } = fakeRest({ members: [] });
    expect(briefOf(await createSupabaseCaseProvider(rest).getCase(MATTER, OWNER))).toEqual([]);
  });

  it('leaves the brief out when the membership row has more than one match, failing closed', async () => {
    const { rest } = fakeRest({ members: [{ role: 'REVIEWER' }, { role: 'REVIEWER' }] });
    expect(briefOf(await createSupabaseCaseProvider(rest).getCase(MATTER, OWNER))).toEqual([]);
  });

  it('returns no case at all for a matter owned by another account, so the brief is never read', async () => {
    const { rest, calls } = fakeRest({ matterOwnerUid: 'none', members: [{ role: 'REVIEWER' }] });
    expect(await createSupabaseCaseProvider(rest).getCase(MATTER, { uid: 'uid-stranger' })).toBeNull();
    expect(calls.some((p) => p.startsWith('navigator_matter_members'))).toBe(false);
  });

  it('does not check membership when the report has no brief', async () => {
    const { rest, calls } = fakeRest({ report: { sections: {} } });
    await createSupabaseCaseProvider(rest).getCase(MATTER, OWNER);
    expect(calls.some((p) => p.startsWith('navigator_matter_members'))).toBe(false);
  });

  it('fails closed: a failed membership lookup rejects rather than returning the brief', async () => {
    const { rest } = fakeRest({ memberLookupFails: true });
    await expect(createSupabaseCaseProvider(rest).getCase(MATTER, OWNER)).rejects.toThrow('upstream down');
  });
});
