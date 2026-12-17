// The Analyzer on the isolated QA site: with QA_SCRIPTED_MODEL on, a walkthrough gets the scripted report and never
// reaches a credit, the queue or a paid model; anywhere else the flag fails closed. Synthetic data only.
import { describe, expect, it, vi } from 'vitest';
import { SPEND_CAPS_OFF, freeIdentity, withFreeUsage } from './helpers/freeTrialTestEnv';
import { handleAnalyzeRequest, type AnalyzerEnv } from '../functions/api/analyze';
import { QA_FIREBASE_PROJECT } from '../functions/api/_qa-scripted-model';

vi.mock('../functions/api/_auth-check', () => ({ verifyFirebaseRequest: vi.fn(async () => (freeIdentity('qa_uid'))) }));

const QA_ENV = {
  ...SPEND_CAPS_OFF, ANALYZER_ENABLED: 'true', QA_SCRIPTED_MODEL: 'true', FIREBASE_PROJECT_ID: QA_FIREBASE_PROJECT, APP_ENVIRONMENT: 'staging',
  ANTHROPIC_API_KEY: 'sk-ant-synthetic', STAGING_SUPABASE_URL: 'https://synthetic.supabase.co/',
  STAGING_SUPABASE_SERVICE_ROLE_KEY: 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.c2ln',
} as AnalyzerEnv;
const TEXT = 'Synthetic affidavit. Sam was left alone in the apartment for about an hour on February 18.';
const post = (origin: string) => new Request(`${origin}/api/analyze`, {
  method: 'POST', headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json' },
  body: JSON.stringify({ documentText: TEXT, mode: 'fast', stream: true }),
});
const deps = () => {
  const fetcher = vi.fn(async () => Response.json(null));
  return { rpc: vi.fn(), generate: vi.fn(), fetcher: withFreeUsage(fetcher as unknown as typeof fetch), raw: fetcher };
};

describe('analyze on the isolated QA site', () => {
  it('returns the scripted report on the QA host with no credit, storage or model call', async () => {
    for (const origin of ['https://cyfsa-navigator-staging.pages.dev', 'https://fairfile-casecore.cyfsa-navigator-staging.pages.dev']) {
      const d = deps();
      const res = await handleAnalyzeRequest(post(origin), QA_ENV, d);
      expect(res.status).toBe(200);
      const report = await res.json();
      expect(report.metadata).toEqual({ modelUsed: 'qa-scripted' });
      expect(report.redFlags[0].phraseDetected).toBe('Sam was left alone in the apartment for about an hour');
      expect(d.generate).not.toHaveBeenCalled();
      expect(d.rpc).not.toHaveBeenCalled();
      expect(d.raw).not.toHaveBeenCalled();
    }
  });

  it('fails closed with the flag on anywhere else', async () => {
    const cases: Array<[AnalyzerEnv, string]> = [
      [QA_ENV, 'https://cyfsanavigator.com'],
      [QA_ENV, 'https://cyfsa-navigator-git-staging.pages.dev'],
      [{ ...QA_ENV, FIREBASE_PROJECT_ID: 'gen-lang-client-0105737183' }, 'https://cyfsa-navigator-staging.pages.dev'],
      [{ ...QA_ENV, APP_ENVIRONMENT: 'production' }, 'https://cyfsa-navigator-staging.pages.dev'],
    ];
    for (const [env, origin] of cases) {
      const d = deps();
      const res = await handleAnalyzeRequest(post(origin), env, d);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'QA_SCRIPTED_MODEL_REFUSED' });
      expect(d.generate).not.toHaveBeenCalled();
      expect(d.rpc).not.toHaveBeenCalled();
      expect(d.raw).not.toHaveBeenCalled();
    }
  });
});
