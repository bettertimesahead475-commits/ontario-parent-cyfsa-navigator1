import { describe, expect, it } from 'vitest';
import { qaScriptedGenerate, QA_FIREBASE_PROJECT, isQaHost } from '../functions/api/_qa-scripted-model';

const QA = { QA_SCRIPTED_MODEL: 'true', FIREBASE_PROJECT_ID: QA_FIREBASE_PROJECT, APP_ENVIRONMENT: 'staging' };
const req = (url: string) => new Request(url, { method: 'POST' });
const assistantPrompt = 'SOURCES:\n[S1] affidavit.txt, page 1: Sam had a bruise on his left arm when he arrived.\n\nPARENT\'S MESSAGE:\nWhat does it allege?';

describe('QA scripted model gate', () => {
  it('is off without the flag, so the real model is used', () => {
    expect(qaScriptedGenerate({ FIREBASE_PROJECT_ID: QA_FIREBASE_PROJECT }, req('https://cyfsa-navigator-staging.pages.dev/api/case-assistant'), 'assistant')).toBeNull();
    expect(qaScriptedGenerate({ ...QA, QA_SCRIPTED_MODEL: 'false' }, req('https://cyfsanavigator.com/api/case-assistant'), 'assistant')).toBeNull();
  });

  it('answers from the script on the QA host and its preview subdomains', async () => {
    for (const url of ['https://cyfsa-navigator-staging.pages.dev/api/case-assistant', 'https://fairfile.cyfsa-navigator-staging.pages.dev/api/case-assistant']) {
      const generate = qaScriptedGenerate(QA, req(url), 'assistant');
      const out = await generate!({ messages: [{ role: 'user', content: [{ type: 'text', text: assistantPrompt }] }] } as any, undefined as any);
      expect(out.model).toBe('qa-scripted');
      expect(out.text).toContain('[S1]');
    }
  });

  it('fails closed with the flag set on production, the wrong Firebase project or a look-alike host', async () => {
    const cases: Array<[Record<string, string>, string]> = [
      [QA, 'https://cyfsanavigator.com/api/case-assistant'],
      [QA, 'https://cyfsa-navigator-git-staging.pages.dev/api/case-assistant'],
      [QA, 'https://cyfsa-navigator-staging.pages.dev.evil.example/api/case-assistant'],
      [QA, 'http://cyfsa-navigator-staging.pages.dev/api/case-assistant'],
      [{ ...QA, FIREBASE_PROJECT_ID: 'gen-lang-client-0105737183' }, 'https://cyfsa-navigator-staging.pages.dev/api/case-assistant'],
      [{ ...QA, APP_ENVIRONMENT: 'production' }, 'https://cyfsa-navigator-staging.pages.dev/api/case-assistant'],
    ];
    for (const [env, url] of cases) {
      const generate = qaScriptedGenerate(env, req(url), 'assistant');
      expect(generate).not.toBeNull();
      await expect(generate!({ messages: [{ role: 'user', content: assistantPrompt }] } as any, undefined as any)).rejects.toThrow(/isolated QA site/);
    }
  });

  it('recognises only the QA host', () => {
    expect(isQaHost('https://cyfsa-navigator-staging.pages.dev/')).toBe(true);
    expect(isQaHost('https://xcyfsa-navigator-staging.pages.dev/')).toBe(false);
    expect(isQaHost('not a url')).toBe(false);
  });
});
