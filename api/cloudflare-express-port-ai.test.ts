/**
 * Parity tests for rag-query, extract-evidence (free-use rule) and the per-IP AI cost limit. Each test pins the
 * Express behaviour it replaces. Nothing calls a provider, a database or Firebase: all are injected.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  handleRagQuery, scoreFiles, selectTopMatches, buildSystemInstruction, buildPromptBody, buildContextPayload,
  focusGuidelineFor, RAG_CONTEXT_RULES, RAG_QUERY_DISCLAIMER, MULTI_FILE_CASE_ACCESS_MESSAGE,
} from '../functions/api/rag-query';
import { handleExtractEvidence, buildEvidenceSystemInstruction, buildEvidencePromptText } from '../functions/api/extract-evidence';
import { handleSearchConnectors } from '../functions/api/search-connectors';
import { SESSION_REQUIRED_MESSAGE } from '../functions/api/_express-port-auth';

const expressSource = readFileSync(resolve(__dirname, './_server.ts'), 'utf8')
  .replace(/\\\\/g, '\\')
  .replace(/\\`/g, '`');
const SESSION_ID = '0f8e6f0e-2222-4a4b-9c3d-123456789abc';
const SESSION_HEADER = { 'x-ps-session': SESSION_ID };
let ipCounter = 0;
const freshIp = () => `test-ip-${Date.now()}-${++ipCounter}`;

const verified = () => async () => ({ status: 'verified' as const, uid: 'uid-9', email: 'Parent@Example.ca', emailVerified: true });
const denied = async () => ({ status: 'denied' as const });
const paid = (tier: string) => async () => ({ status: 'verified' as const, session: { tier } as never });
const noSession = async () => ({ status: 'denied' as const });

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('https://example.test/api/x', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const linesOf = (text: string) => text.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);

describe('rag-query: verbatim prompt parity', () => {
  it('context rules lines all appear in api/_server.ts', () => {
    for (const line of linesOf(RAG_CONTEXT_RULES)) {
      expect(expressSource.includes(line), `missing: ${line.slice(0, 70)}`).toBe(true);
    }
  });

  it('system instruction literal lines all appear in api/_server.ts (interpolated lines excluded)', () => {
    const text = buildSystemInstruction('FOCUS_PLACEHOLDER');
    for (const line of linesOf(text)) {
      if (line.includes('FOCUS_PLACEHOLDER') || line.includes(RAG_QUERY_DISCLAIMER)) continue;
      expect(expressSource.includes(line), `missing: ${line.slice(0, 70)}`).toBe(true);
    }
  });

  it('focus guidelines match Express wording', () => {
    for (const focus of ['family-advocate', 'evidentiary-auditor', undefined]) {
      for (const line of linesOf(focusGuidelineFor(focus))) {
        expect(expressSource.includes(line), `missing (${focus}): ${line.slice(0, 70)}`).toBe(true);
      }
    }
  });

  it('keeps the Express stray "n" before file bodies (documented defect, parity first)', () => {
    const payload = buildContextPayload([{ name: 'a.txt', category: 'c', content: 'BODY', score: 1 }]);
    expect(payload).toContain('\nnBODY\n--- END FILE CONTEXT: "a.txt" ---');
    expect(expressSource).toContain('n${tabFile.content || "Empty content"}');
  });
});

describe('rag-query: retrieval and citations', () => {
  it('weighs a filename hit at 15 and counts content occurrences', () => {
    const [scored] = scoreFiles('custody review', [{ name: 'Custody_Review.txt', content: 'review and review again' }]);
    // 'custody' and 'review' both hit the filename (15 each), and 'review' occurs twice in the content.
    expect(scored.score).toBe(15 + 15 + 2);
  });

  it('keeps at most six files and drops zero-score files once there are more than four', () => {
    const files = Array.from({ length: 8 }, (_, i) => ({ name: `f${i}.txt`, content: i < 7 ? 'matchterm' : 'none', score: 0 }));
    const top = selectTopMatches(scoreFiles('matchterm', files));
    expect(top).toHaveLength(6);
    expect(top.every((f) => f.score > 0)).toBe(true);
  });

  it('a prompt with no files uses the Express fallback sentence', () => {
    expect(buildPromptBody('hi', [], '')).toContain('No files have been retrieved or match your keyword terms.');
  });
});

describe('rag-query: gates', () => {
  it('family-advocate needs no session (free OPA Coach) and returns the Express response shape', async () => {
    const res = await handleRagQuery(post({ query: 'what is a hearing', focus: 'family-advocate', files: [] }, { 'cf-connecting-ip': freshIp() }), {}, {
      generate: async () => ({ text: 'Plain answer.', model: 'm', durationMs: 1 } as never),
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.answer).toBe('Plain answer.');
    expect(json.disclaimer).toBe(RAG_QUERY_DISCLAIMER);
    expect(Array.isArray(json.citations)).toBe(true);
  });

  it('any other focus needs a paid session: 402 SESSION_REQUIRED without one', async () => {
    const res = await handleRagQuery(post({ query: 'x', files: [] }), {}, { authenticate: verified() as never, readPaidSession: noSession as never });
    expect(res.status).toBe(402);
    expect((await res.json()).error).toBe(SESSION_REQUIRED_MESSAGE);
  });

  it('more than one file needs a case-access tier with the Express message', async () => {
    const res = await handleRagQuery(post({ query: 'x', files: [{ name: 'a' }, { name: 'b' }] }, SESSION_HEADER), {}, {
      authenticate: verified() as never, readPaidSession: paid('Basic') as never,
    });
    expect(res.status).toBe(403);
    const json = await res.json();
    expect(json.code).toBe('CASE_ACCESS_REQUIRED');
    expect(json.error).toBe(MULTI_FILE_CASE_ACCESS_MESSAGE);
    expect(json.currentTier).toBe('Basic');
  });

  it('a missing query returns 400 with the Express message', async () => {
    const res = await handleRagQuery(post({ focus: 'family-advocate' }, { 'cf-connecting-ip': freshIp() }), {});
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Missing query parameter.');
  });

  it('the ungated path is limited per IP: the 21st call in the window is refused with 429', async () => {
    const ip = freshIp();
    const ok = () => handleRagQuery(post({ query: 'q', focus: 'family-advocate' }, { 'cf-connecting-ip': ip }), {}, {
      generate: async () => ({ text: 'a', model: 'm', durationMs: 1 } as never),
    });
    for (let i = 0; i < 20; i++) expect((await ok()).status).toBe(200);
    const refused = await ok();
    expect(refused.status).toBe(429);
    expect(refused.headers.get('Retry-After')).toBeTruthy();
  });
});

describe('extract-evidence: free-use rule', () => {
  const body = { narrativeText: 'The worker called on Monday.' };
  const generateOk = async () => ({ text: '{"date":"2026-12-03"}', model: 'm', durationMs: 1 } as never);

  it('refuses an unauthenticated caller with 401 SIGN_IN_REQUIRED and the Express message', async () => {
    const res = await handleExtractEvidence(post(body), {}, { authenticate: denied as never });
    expect(res.status).toBe(401);
    const json = await res.json();
    expect(json.code).toBe('SIGN_IN_REQUIRED');
    expect(json.error).toBe('Please sign in to use this tool.');
  });

  it('a paid session bound to the caller passes without touching the free table', async () => {
    let consumed = 0;
    const res = await handleExtractEvidence(post(body, SESSION_HEADER), {}, {
      authenticate: verified() as never, readPaidSession: paid('Premium') as never,
      consumeFreeUse: async () => { consumed++; return 'granted'; },
      generate: generateOk,
    });
    expect(res.status).toBe(200);
    expect(consumed).toBe(0);
  });

  it('the first free use is granted once per lower-cased email and tool', async () => {
    const keys: string[] = [];
    const res = await handleExtractEvidence(post(body), {}, {
      authenticate: verified() as never, readPaidSession: noSession as never,
      consumeFreeUse: async (key, tool) => { keys.push(`${key}|${tool}`); return 'granted'; },
      generate: generateOk,
    });
    expect(res.status).toBe(200);
    expect(keys).toEqual(['parent@example.ca|extract-evidence']);
  });

  it('a used free pass with no session returns 402 SESSION_REQUIRED', async () => {
    const res = await handleExtractEvidence(post(body), {}, {
      authenticate: verified() as never, readPaidSession: noSession as never,
      consumeFreeUse: async () => 'used',
      generate: generateOk,
    });
    expect(res.status).toBe(402);
    expect((await res.json()).code).toBe('SESSION_REQUIRED');
  });

  it('a free-table outage with no session fails closed with 503', async () => {
    const res = await handleExtractEvidence(post(body), {}, {
      authenticate: verified() as never, readPaidSession: noSession as never,
      consumeFreeUse: async () => { throw new Error('down'); },
      generate: generateOk,
    });
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('USAGE_SERVICE_TEMPORARILY_UNAVAILABLE');
  });

  it('an empty narrative returns the Express 400 message', async () => {
    const res = await handleExtractEvidence(post({ narrativeText: '   ' }, SESSION_HEADER), {}, {
      authenticate: verified() as never, readPaidSession: paid('Premium') as never,
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Narrative text is required for AI information extraction.');
  });

  it('prompt lines match the Express source (dates and the narrative are interpolated and skipped)', () => {
    for (const line of linesOf(buildEvidenceSystemInstruction('2026-12-03'))) {
      if (line.includes('2026-12-03')) continue;
      expect(expressSource.includes(line), `missing: ${line.slice(0, 70)}`).toBe(true);
    }
    for (const line of linesOf(buildEvidencePromptText('X'))) {
      if (line.includes('"X"')) continue;
      expect(expressSource.includes(line), `missing: ${line.slice(0, 70)}`).toBe(true);
    }
  });
});

describe('search-connectors: per-IP AI cost limit', () => {
  it('refuses the 21st call per IP before the session gate, as Express aiCostLimiter does', async () => {
    const ip = freshIp();
    const attempt = () => handleSearchConnectors(post({ query: 'x' }, { 'cf-connecting-ip': ip }), {}, {
      authenticate: denied as never,
    });
    for (let i = 0; i < 20; i++) expect((await attempt()).status).toBe(401);
    expect((await attempt()).status).toBe(429);
  });
});
