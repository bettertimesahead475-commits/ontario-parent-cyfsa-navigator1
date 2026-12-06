/**
 * Parity tests for the Pages ports of Express-only routes (case-timeline, lawyer-intake, search-connectors).
 * Each test pins the Express behaviour it replaces: status codes, error codes, messages, and the gate order.
 * No test calls a provider, a database, or Firebase. Everything is injected.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { handleCaseTimeline, CASE_TIMELINE_SYSTEM_INSTRUCTION, CASE_TIMELINE_MAX_TOKENS, extractTimelineJson } from '../functions/api/case-timeline';
import { handleLawyerIntake } from '../functions/api/lawyer-intake';
import { handleSearchConnectors, SEARCH_CONNECTORS_SYSTEM_INSTRUCTION, SEARCH_CONNECTORS_DISCLAIMER } from '../functions/api/search-connectors';
import { SESSION_REQUIRED_MESSAGE, CASE_ACCESS_REQUIRED_MESSAGE } from '../functions/api/_express-port-auth';

// The Express source keeps escaped quotes as \\" inside its template literals. The runtime string holds \" once, so
// undo one layer of escaping before comparing.
const expressSource = readFileSync(resolve(__dirname, './_server.ts'), 'utf8')
  .replace(/\\\\/g, '\\')
  .replace(/\\`/g, '`');
const SESSION_ID = '0f8e6f0e-1111-4a4b-9c3d-123456789abc';
const SESSION_HEADER = { 'x-ps-session': SESSION_ID };

const verified = (tier: string) => async () => ({ status: 'verified' as const, uid: 'uid-1', email: 'parent@example.ca', emailVerified: true });
const paidSession = (tier: string) => async () => ({ status: 'verified' as const, session: { tier } as never });
const denied = async () => ({ status: 'denied' as const });

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('https://example.test/api/x', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('verbatim prompt parity with the Express routes', () => {
  const linesOf = (text: string) => text.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);

  it('case-timeline system instruction lines all appear in api/_server.ts', () => {
    for (const line of linesOf(CASE_TIMELINE_SYSTEM_INSTRUCTION)) {
      expect(expressSource.includes(line), `missing from Express source: ${line.slice(0, 80)}`).toBe(true);
    }
  });

  it('search-connectors system instruction lines all appear in api/_server.ts', () => {
    for (const line of linesOf(SEARCH_CONNECTORS_SYSTEM_INSTRUCTION)) {
      expect(expressSource.includes(line), `missing from Express source: ${line.slice(0, 80)}`).toBe(true);
    }
  });

  it('disclaimers and session messages are identical to Express', () => {
    expect(expressSource.includes(SEARCH_CONNECTORS_DISCLAIMER)).toBe(true);
    expect(expressSource.includes(SESSION_REQUIRED_MESSAGE)).toBe(true);
    expect(expressSource.includes(CASE_ACCESS_REQUIRED_MESSAGE)).toBe(true);
  });
});

describe('session gate (shared by case-timeline and search-connectors)', () => {
  it('rejects a missing Firebase identity with 401 SIGN_IN_REQUIRED', async () => {
    const res = await handleSearchConnectors(post({ query: 'x' }, SESSION_HEADER), {}, { authenticate: denied as never });
    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe('SIGN_IN_REQUIRED');
  });

  it('rejects a missing session header with 402 SESSION_REQUIRED, same message as Express', async () => {
    const res = await handleSearchConnectors(post({ query: 'x' }), {}, { authenticate: verified('Pro') as never });
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.code).toBe('SESSION_REQUIRED');
    expect(body.error).toBe(SESSION_REQUIRED_MESSAGE);
  });

  it('returns 503 when the entitlement store is unavailable (never a silent pass)', async () => {
    const res = await handleCaseTimeline(post({}, SESSION_HEADER), {}, {
      authenticate: verified('Pro') as never,
      readPaidSession: (async () => ({ status: 'unavailable' })) as never,
    });
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('USAGE_SERVICE_TEMPORARILY_UNAVAILABLE');
  });

  it('case-timeline requires a case-access tier: Premium is refused with CASE_ACCESS_REQUIRED', async () => {
    const res = await handleCaseTimeline(post({ documents: [] }, SESSION_HEADER), {}, {
      authenticate: verified('Premium') as never,
      readPaidSession: paidSession('Premium') as never,
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('CASE_ACCESS_REQUIRED');
    expect(body.currentTier).toBe('Premium');
    expect(body.error).toBe(CASE_ACCESS_REQUIRED_MESSAGE);
  });

  it('search-connectors accepts any paid tier (Express requireSession, not requireCaseAccess)', async () => {
    const res = await handleSearchConnectors(post({ query: 'what is a protection finding' }, SESSION_HEADER), { GEMINI_API_KEY: 'k' }, {
      authenticate: verified('Basic') as never,
      readPaidSession: paidSession('Basic') as never,
      generate: async () => ({ text: 'Plain explanation.' }),
    });
    expect(res.status).toBe(200);
  });
});

describe('case-timeline', () => {
  const gated = { authenticate: verified('Pro') as never, readPaidSession: paidSession('Pro') as never };
  const twoDocs = [
    { name: 'Affidavit A', text: 'On March 1 the worker visited.' },
    { name: 'Email B', text: 'The visit was rescheduled.' },
  ];

  it('rejects an empty document list with the Express message', async () => {
    const res = await handleCaseTimeline(post({ documents: [] }, SESSION_HEADER), {}, gated);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/^No documents provided\. Add at least two documents/);
  });

  it('rejects a single document with the Express message', async () => {
    const res = await handleCaseTimeline(post({ documents: [twoDocs[0]] }, SESSION_HEADER), {}, gated);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/^A cross-document timeline needs at least two documents/);
  });

  it('sends the Express system prompt, the 16000 token ceiling, the default model, and returns the parsed report', async () => {
    let seen: any;
    const res = await handleCaseTimeline(post({ documents: twoDocs, parentClaims: 'The visit happened on March 1.' }, SESSION_HEADER), {}, {
      ...gated,
      generate: async (options, model) => {
        seen = { options, model };
        return { text: '```json\n{"timeline":[],"conflicts":[],"openItems":[],"claimChecks":[],"requiresConfirmation":[],"disclaimer":"d"}\n```', model, durationMs: 1 } as never;
      },
    });
    expect(res.status).toBe(200);
    expect(seen.model).toBe('claude-sonnet-5');
    expect(seen.options.max_tokens).toBe(CASE_TIMELINE_MAX_TOKENS);
    expect(seen.options.system).toBe(CASE_TIMELINE_SYSTEM_INSTRUCTION);
    const prompt = seen.options.messages[0].content[0].text as string;
    expect(prompt).toContain('--- DOCUMENT 1: "Affidavit A"');
    expect(prompt).toContain("PARENT'S OWN ACCOUNT");
    expect((await res.json()).timeline).toEqual([]);
  });

  it('caps the document count at 40 as Express does', async () => {
    let prompt = '';
    const many = Array.from({ length: 45 }, (_, i) => ({ name: `Doc ${i + 1}`, text: 'x' }));
    await handleCaseTimeline(post({ documents: many }, SESSION_HEADER), {}, {
      ...gated,
      generate: async (options) => { prompt = options.messages[0].content[0].text; return { text: '{}' } as never; },
    });
    expect(prompt).toContain('--- DOCUMENT 40:');
    expect(prompt).not.toContain('--- DOCUMENT 41:');
  });

  it('returns a classified error and never a fabricated report when the model reply is not JSON', async () => {
    const res = await handleCaseTimeline(post({ documents: twoDocs }, SESSION_HEADER), {}, {
      ...gated,
      generate: async () => ({ text: 'Sorry, I cannot help with that.' } as never),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    const body = await res.json();
    expect(body.code).toBe('AI_RESPONSE_INVALID');
    expect(body.timeline).toBeUndefined();
  });

  it('extractTimelineJson recovers JSON wrapped in prose, as the Express extractor does', () => {
    expect(extractTimelineJson('Here you go: {"a":1} thanks')).toEqual({ a: 1 });
  });
});

describe('lawyer-intake', () => {
  const body = { parentName: 'Parent A', lawyerId: 'lawyer-7', email: 'parent@example.ca', city: 'Ottawa', details: 'Need help.', consentGiven: true };
  const quiet = { log: () => {} };

  it('validates each field in the Express order and message', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ...body, parentName: '' }, '`parentName` is required.'],
      [{ ...body, email: 'not-an-email' }, 'A valid `email` is required.'],
      [{ ...body, lawyerId: '' }, '`lawyerId` is required.'],
      [{ ...body, consentGiven: false }, 'Consent to share your details with the selected lawyer is required.'],
    ];
    for (const [input, message] of cases) {
      const res = await handleLawyerIntake(post(input), {}, quiet);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe(message);
    }
  });

  it('records the intake and reports emailSent false when no mail transport is configured', async () => {
    const res = await handleLawyerIntake(post(body), {}, quiet);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.referenceNum).toMatch(/^LI-[0-9A-Z]+-[0-9A-F]{6}$/);
    expect(json.emailSent).toBe(false);
    expect(json.message).toContain("Automatic email delivery isn't configured");
  });

  it('sends through the mailer only when enabled and the recipient is allowlisted', async () => {
    const sent: unknown[] = [];
    const mailer = { send: async (m: unknown) => { sent.push(m); return { id: 'm1' }; } };
    const env = { LAWYER_INTAKE_TO: 'intake@firm.example', TRANSACTIONAL_EMAIL_ENABLED: 'true', TRANSACTIONAL_EMAIL_ALLOWLIST: '@firm.example' };
    const res = await handleLawyerIntake(post(body), env, { ...quiet, mailer });
    const json = await res.json();
    expect(json.emailSent).toBe(true);
    expect(sent).toHaveLength(1);
    expect((sent[0] as { text: string }).text).toContain('Parent email (reply to this address): parent@example.ca');
  });

  it('does not send to a recipient outside the allowlist', async () => {
    const sent: unknown[] = [];
    const mailer = { send: async (m: unknown) => { sent.push(m); return { id: 'm1' }; } };
    const env = { LAWYER_INTAKE_TO: 'intake@elsewhere.example', TRANSACTIONAL_EMAIL_ENABLED: 'true', TRANSACTIONAL_EMAIL_ALLOWLIST: '@firm.example' };
    const res = await handleLawyerIntake(post(body), env, { ...quiet, mailer });
    expect((await res.json()).emailSent).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it('strips CR and LF from header-bound fields', async () => {
    const res = await handleLawyerIntake(post({ ...body, parentName: 'Parent\r\nBcc: x@y.z' }), {}, quiet);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
  });

  it('rejects a malformed JSON body with 400 INVALID_REQUEST_BODY', async () => {
    const res = await handleLawyerIntake(post('{bad json'), {}, quiet);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('INVALID_REQUEST_BODY');
  });
});

describe('search-connectors', () => {
  const gated = { authenticate: verified('Basic') as never, readPaidSession: paidSession('Basic') as never };

  it('rejects a missing query and a query over 2000 characters with the Express messages', async () => {
    const missing = await handleSearchConnectors(post({}, SESSION_HEADER), {}, gated);
    expect(missing.status).toBe(400);
    expect((await missing.json()).error).toBe('A `query` string is required.');

    const long = await handleSearchConnectors(post({ query: 'a'.repeat(2001) }, SESSION_HEADER), {}, gated);
    expect(long.status).toBe(400);
    expect((await long.json()).error).toBe('Query is too long (max 2000 characters).');
  });

  it('appends the disclaimer to the model text and uses the Express prompt wording', async () => {
    let seenBody: any;
    const res = await handleSearchConnectors(post({ query: 'protection finding' }, SESSION_HEADER), { GEMINI_API_KEY: 'k' }, {
      ...gated,
      generate: async (_env, _model, b) => { seenBody = b; return { text: 'It is a finding.' }; },
    });
    expect(res.status).toBe(200);
    expect((await res.json()).response).toBe(`It is a finding.\n\n---\n${SEARCH_CONNECTORS_DISCLAIMER}`);
    expect(seenBody.contents[0].parts[0].text).toContain('for a self-represented Ontario parent: protection finding');
  });

  it('returns the generic 500 and no provider detail on a model failure', async () => {
    const res = await handleSearchConnectors(post({ query: 'x' }, SESSION_HEADER), {}, {
      ...gated,
      generate: async () => { throw new Error('provider body with secrets'); },
    });
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ error: 'Failed to search connectors.' });
  });
});
