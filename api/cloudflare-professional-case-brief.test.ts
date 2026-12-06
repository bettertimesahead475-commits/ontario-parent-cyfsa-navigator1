import { describe, it, expect, vi } from 'vitest';
import { handleProfessionalWorkspace } from '../functions/api/professional-workspace/[[path]]';
import { buildProfessionalCaseBrief } from '../shared/professional-case-brief';

// Offline double of the staging PostgREST surface. It proves request shapes and the grant gate, not live RLS.
const matter = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const env = { FIREBASE_PROJECT_ID: 'fixture', STAGING_SUPABASE_URL: 'https://fixture.supabase.co', STAGING_SUPABASE_SERVICE_ROLE_KEY: 'synthetic' };
const verified = async () => ({ status: 'verified' as const, uid: 'reviewer', email: null, emailVerified: true });

function fixture(opts: { reviewer?: boolean; grant?: boolean; failGrants?: boolean } = {}) {
  const { reviewer = true, grant = true, failGrants = false } = opts;
  const calls: Array<{ method: string; table: string; params: URLSearchParams }> = [];
  const fetcher = vi.fn(async (input: any, init?: RequestInit) => {
    const url = new URL(String(input));
    const table = url.pathname.split('/').pop() as string;
    calls.push({ method: init?.method ?? 'GET', table, params: url.searchParams });
    if (table === 'accounts') return Response.json([{ id: ACCOUNT, status: 'active' }]);
    if (table === 'navigator_matter_members') return Response.json(reviewer ? [{ role: 'REVIEWER' }] : []);
    if (table === 'navigator_matter_access_grants') return failGrants ? new Response('secret detail', { status: 500 }) : Response.json(grant ? [{ id: 'grant-1' }] : []);
    if (table === 'navigator_matters') return Response.json([{ id: matter, title: 'Synthetic matter', created_at: 'T0' }]);
    if (table === 'navigator_entities') return Response.json([{ id: 'e1', entity_type: 'PERSON', display_name: 'Synthetic worker', review_state: 'CONFIRMED' }]);
    if (table === 'navigator_events') return Response.json([{ id: 'ev1', description: 'Visit', date_original_text: '5 Jan', review_state: 'CONFIRMED' }]);
    if (table === 'navigator_claim_relationships') return Response.json([
      { id: 'r1', relationship_type: 'CONTRADICTION', source_claim_id: 'c1', target_claim_id: 'c2' },
      { id: 'r2', relationship_type: 'SUPPORT', source_claim_id: 'c1', target_claim_id: 'c3' },
    ]);
    if (table === 'navigator_evidence_items') return Response.json([{ id: 'x1', document_id: 'd1', quote_verification: 'EXACT', exact_quote: 'quote', normalized_statement: 'Statement' }, { id: 'x2', document_id: 'd1' }]);
    return Response.json([]);
  }) as unknown as typeof fetch;
  const call = (path: string, method = 'GET') => handleProfessionalWorkspace(
    new Request('https://preview.test/api/professional-workspace/' + path, { method }), env, { fetcher, authenticate: verified },
  );
  return { call, fetcher, calls };
}

describe('read-only Lawyer Case Brief for invited reviewers', () => {
  it('returns the brief to an invited reviewer with an accepted grant', async () => {
    const f = fixture();
    const r = await f.call(`matters/${matter}/outputs/case-brief`);
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toMatchObject({ matterId: matter, type: 'CASE_BRIEF', readOnly: true, title: 'Case Brief: Synthetic matter' });
    expect(body.sections.keyPeopleAndOrganizations[0]).toMatchObject({ name: 'Synthetic worker' });
    expect(body.sections.proceduralChronology[0]).toMatchObject({ description: 'Visit' });
    expect(body.sections.materialEvidence[0]).toMatchObject({ exactQuote: 'quote', sourceDocumentId: 'd1' });
    expect(body.sections.sourceIndex).toEqual(['d1']);
    expect(body.disclaimer).toBeTruthy();
  });

  it('refuses a reviewer without an accepted, unrevoked grant, and reads no brief data', async () => {
    const f = fixture({ grant: false });
    const r = await f.call(`matters/${matter}/outputs/case-brief`);
    expect(r.status).toBe(403);
    expect(f.calls.map((c) => c.table)).toEqual(['accounts', 'accounts', 'navigator_matter_members', 'navigator_matter_access_grants']);
  });

  it('refuses a caller who is not a REVIEWER of the matter', async () => {
    const f = fixture({ reviewer: false });
    expect((await f.call(`matters/${matter}/outputs/case-brief`)).status).toBe(403);
    expect(f.calls.some((c) => c.table === 'navigator_matters')).toBe(false);
  });

  it('fails closed when the grant check cannot be read, without leaking detail', async () => {
    const f = fixture({ failGrants: true });
    const r = await f.call(`matters/${matter}/outputs/case-brief`);
    expect(r.status).toBe(503);
    expect(JSON.stringify(await r.json())).not.toContain('secret detail');
  });

  it('reads only and excludes archived or rejected case requirements in the database query', async () => {
    const f = fixture();
    await f.call(`matters/${matter}/outputs/case-brief`);
    expect(f.calls.every((c) => c.method === 'GET')).toBe(true);
    const req = f.calls.find((c) => c.table === 'navigator_case_requirements');
    expect(req?.params.get('review_state')).toBe('not.in.("ARCHIVED","REJECTED")');
    expect(req?.params.get('matter_id')).toBe('eq.' + matter);
  });

  it('does not accept writes or exports on the brief route', async () => {
    const f = fixture();
    expect((await f.call(`matters/${matter}/outputs/case-brief`, 'POST')).status).toBe(405);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
});

describe('buildProfessionalCaseBrief', () => {
  const empty = { matter: null, entities: [], events: [], evidence: [], claims: [], relationships: [], gaps: [], legal: [], reviews: [], caseRequirements: [], caseActions: [], actionEvidenceLinks: [] };

  it('separates corroboration from potential inconsistencies and labels them neutrally', () => {
    const b = buildProfessionalCaseBrief(matter, { ...empty, relationships: [
      { id: 'a', relationship_type: 'CONTRADICTION', source_claim_id: 'c1', target_claim_id: 'c2' },
      { id: 'b', relationship_type: 'SUPPORT', source_claim_id: 'c1', target_claim_id: 'c3' },
    ] }, 'T');
    expect(b.sections.potentialInconsistencies.map((x) => x.id)).toEqual(['a']);
    expect(b.sections.potentialInconsistencies[0].neutralDescription).toBe('Potential inconsistency requiring review.');
    expect(b.sections.corroborationRelationships.map((x) => x.id)).toEqual(['b']);
  });

  it('does not invent a quote when verification failed', () => {
    const b = buildProfessionalCaseBrief(matter, { ...empty, evidence: [{ id: 'x', quote_verification: 'FAILED', exact_quote: 'should not show' }] }, 'T');
    expect(b.sections.materialEvidence[0].exactQuote).toBeNull();
  });

  it('defaults the title when the matter is missing', () => {
    const b = buildProfessionalCaseBrief(matter, empty, 'T');
    expect(b.title).toBe('Case Brief: Unknown Matter');
  });
});
