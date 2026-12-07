import { CASE_SUPPLEMENT_CORPUS, CHARTER_CASE_CORPUS } from '../functions/api/_legal-case-review-sources';
/** Real browser workspace and Cloudflare handler, using synthetic auth, IndexedDB and a mock model. */
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';
import { E2EBackend, E2E_MATTER, E2E_UID } from './backend';
import { handleDocumentReview } from '../functions/api/v2/legal-chat-document-review';
import { REVIEWED_CORPUS_VERSION } from '../functions/api/v2/legal-chat';
import type { D1Like, D1PreparedLike } from '../shared/legal-intelligence/d1-kb';

test.skip(process.env.VITE_LEGAL_CHAT_CASE_REVIEW_ENABLED !== 'true', 'case review flag is explicit and default off');
test('review compares only selected local case records, cites exact text, and does not upload a workspace copy', async ({ page }) => {
  const sqlite = new DatabaseSync(':memory:');
  const backup = new E2EBackend();
  const AFF = 'The worker wrote that the parent missed a visit.';
  const LOG = 'The visit log marks that visit as attended.';
  for (const name of ['0001_init.sql', 'seed-on-cyfsa-part-v-starter-2026-12-06.sql', '0002_workspace_review_budget.sql', 'seed-on-case-review-supplement-2026-12-07.sql', 'seed-ca-charter-scc-child-protection-2026-12-07.sql'])
    sqlite.exec(readFileSync(new URL('../d1/legal-kb/' + name, import.meta.url), 'utf8'));
  const prepare = (s: string, args: unknown[] = []): D1PreparedLike => ({
    bind: (...p) => prepare(s, p),
    async all<T>() { return { results: sqlite.prepare(s).all(...args as never[]) as T[] }; },
    async first<T>() { return (sqlite.prepare(s).get(...args as never[]) as T | undefined) ?? null; },
    async run() { return sqlite.prepare(s).run(...args as never[]); },
  });
  const db: D1Like = { prepare, async batch() { throw new Error('unexpected batch'); } };
  const calls: string[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    calls.push(String(url));
    if (String(url).endsWith('count_tokens')) return Response.json({ input_tokens: 2000 });
    const prompt = JSON.parse(String(init?.body)).messages[0].content;
    const law = (JSON.parse(prompt).approved_law as Array<{ id: string; type: string; text: string }>)
      .find(r => r.type.includes('Supreme Court of Canada') && r.text.includes('Manitoba'));
    expect(law).toBeDefined();
    expect(prompt).toContain(AFF);
    expect(prompt).toContain(LOG);
    expect(prompt).not.toContain('UNSELECTED');
    expect(prompt).not.toContain('OUTSIDE CURRENT CASE');
    expect(prompt).not.toContain('Original affidavit.txt');
    return Response.json({
      stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({
        answer: 'The worker and the log disagree [D1:P1] [D2:P1].',
        points: [
          { label: 'allegation', text: 'The worker says the visit was missed.', source: 'D1:P1', quote: AFF },
          { label: 'conflict', text: 'The log shows the visit as attended.', source: 'D2:P1', quote: LOG },
        ], law: [law!.id],
        nextStep: { action: 'Get the full visit log for that date.', why: 'The visit log differs from the worker’s report [D1:P1] [D2:P1].' },
        ahead: { question: 'Does that prove the worker lied?', answer: 'No. The two documents show different accounts [D1:P1] [D2:P1].' },
      }) }],
    });
  };
  const postBodies: unknown[] = [];
  const cloudWrites: string[] = [];
  await page.route('**/api/**', async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const request = new Request(req.url(), { method: req.method(), headers: req.headers(), body: req.postData() ?? undefined });
    if (req.method() === 'POST' && /\/api\/workspace\/cases\/[^/]+\/(documents|analysis-sync|analysis-reports)$/.test(path)) cloudWrites.push(path);
    const result = path === '/api/v2/legal-chat-document-review'
      ? await (async () => {
        postBodies.push(req.postDataJSON());
        return handleDocumentReview(request, {
          LEGAL_CHAT_CASE_REVIEW_ENABLED: 'true', LEGAL_CHAT_VERIFIED_CORPUS_VERSION: REVIEWED_CORPUS_VERSION,
      LEGAL_CHAT_CASE_REVIEW_CORPUS_VERSION: CASE_SUPPLEMENT_CORPUS,
      LEGAL_CHAT_CASE_REVIEW_CHARTER_CORPUS_VERSION: CHARTER_CASE_CORPUS,
      LEGAL_CHAT_CASE_REVIEW_MODE: 'pilot', LEGAL_CHAT_CASE_REVIEW_PILOT_UID: E2E_UID,
      LEGAL_CHAT_CASE_REVIEW_PILOT_UTC_DAY: new Date().toISOString().slice(0, 10), LEGAL_KB_DB: db,
          LEGAL_CHAT_CASE_REVIEW_BUDGET_SECRET: 'synthetic-e2e-secret-at-least-32-characters', LEGAL_CHAT_CASE_REVIEW_DAILY_US_CENTS: '300', LEGAL_CHAT_CASE_REVIEW_MONTHLY_US_CENTS: '300',
          LEGAL_CHAT_CASE_REVIEW_USER_DAILY_TURNS: '2', ANTHROPIC_API_KEY: 'synthetic-key',
        }, {
          fetcher,
          authenticate: async req => req.headers.get('authorization') === `Bearer e2e:${E2E_UID}`
            ? { status: 'verified', uid: E2E_UID, email: 'owner@example.test', emailVerified: true }
            : { status: 'denied' },
        });
      })() : await backup.dispatch(request);
    await route.fulfill({ status: result.status, headers: Object.fromEntries(result.headers), body: Buffer.from(await result.arrayBuffer()) });
  });
  await page.goto('/case-workspace');
  await expect.poll(() => page.evaluate(uid => localStorage.getItem('CYFSA_LOCAL_CASE_SELECTED_' + uid), E2E_UID)).toBe(E2E_MATTER);
  await page.evaluate(({ uid, matter, aff, log }) => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('cyfsa-local-case-workspace', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('documents', { keyPath: 'key' }).createIndex('owner', 'owner');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const conn = open.result;
      const tx = conn.transaction('documents', 'readwrite');
      const rows = [
        [matter, 'Original affidavit.txt', aff],
        [matter, 'Visit log.txt', log],
        [matter, 'Other record.txt', 'UNSELECTED'],
        ['33333333-3333-4333-8333-333333333333', 'Wrong case.txt', 'OUTSIDE CURRENT CASE'],
      ];
      rows.forEach(([caseId, filename, extractedText], i) => tx.objectStore('documents').put({
        key: JSON.stringify([uid, caseId, String(i)]), owner: uid, caseId, documentId: String(i), filename,
        extractedText, originalContent: 'BINARIES MUST STAY AT HOME', mimeType: 'text/plain', reports: {},
        savedAt: '2026-12-06T00:00:00Z',
      }));
      tx.oncomplete = () => { conn.close(); resolve(); };
      tx.onerror = () => { conn.close(); reject(tx.error); };
    };
  }), { uid: E2E_UID, matter: E2E_MATTER, aff: AFF, log: LOG });
  await page.reload();
  const panel = page.getByRole('region', { name: 'Legal Assistant document review' });
  await panel.getByRole('checkbox', { name: /Original affidavit\.txt/ }).check();
  await panel.getByRole('checkbox', { name: /Visit log\.txt/ }).check();
  await expect(panel.getByText(/Wrong case\.txt/)).toHaveCount(0);
  await panel.getByRole('textbox', { name: 'Your question' }).fill('Do these accounts agree?');
  const submit = panel.getByRole('button', { name: 'Review selected documents' });
  await expect(submit).toBeDisabled();
  await panel.getByRole('checkbox', { name: /I agree/ }).check();
  await submit.click();
  await expect(panel.getByText('The worker and the log disagree [D1:P1] [D2:P1].')).toBeVisible();
  await expect(panel.getByText(/Allegation, not a finding/)).toBeVisible();
  await expect(panel.getByText('Get the full visit log for that date.')).toBeVisible();
  await expect(panel.getByText('Does that prove the worker lied?')).toBeVisible();
  await expect(panel.getByRole('link', { name: /2000 SCC 48/ })).toHaveAttribute('href', 'https://decisions.scc-csc.ca/scc-csc/scc-csc/en/item/1812/index.do');
  expect(postBodies).toEqual([{ question: 'Do these accounts agree?', documents: [
    { name: 'Original affidavit.txt', text: AFF }, { name: 'Visit log.txt', text: LOG },
  ] }]);
  expect(calls).toHaveLength(2);
  expect(cloudWrites).toHaveLength(0);
  await page.reload();
  await expect(panel.getByText('The worker and the log disagree [D1:P1] [D2:P1].')).toHaveCount(0);
  sqlite.close();
});
