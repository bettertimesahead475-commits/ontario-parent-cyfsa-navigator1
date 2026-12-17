/**
 * Scripted model answers for the isolated QA site only, so the FairFile walkthrough can run there with real QA sign-in
 * and no paid model call.
 *
 * QA_SCRIPTED_MODEL="true" is honoured only when every one of these holds:
 *  - the request is for the QA host (cyfsa-navigator-staging.pages.dev or one of its preview subdomains);
 *  - FIREBASE_PROJECT_ID is the isolated test project, so only test accounts can sign in;
 *  - APP_ENVIRONMENT is not "production".
 * If the flag is set anywhere else, every model call on these routes fails closed: it neither reaches the paid model
 * nor returns scripted text, so a misconfigured production site cannot serve fake answers. Without the flag nothing
 * changes and the real model adapter is used.
 */
import type { GenerateFn } from '../../api/services/analyzerSections';
import { walkthroughAssessment, walkthroughAssistantReply } from '../../shared/qaWalkthroughScript';

export const QA_FIREBASE_PROJECT = 'cyfsa-navigator-e2e-20261108';
export const QA_HOST = 'cyfsa-navigator-staging.pages.dev';
export const QA_SCRIPTED_MODEL_NAME = 'qa-scripted';

export interface QaScriptedEnv { QA_SCRIPTED_MODEL?: string; FIREBASE_PROJECT_ID?: string; APP_ENVIRONMENT?: string }

export function isQaHost(url: string): boolean {
  try {
    const { hostname, protocol } = new URL(url);
    return protocol === 'https:' && (hostname === QA_HOST || hostname.endsWith('.' + QA_HOST));
  } catch {
    return false;
  }
}

type Message = { role?: string; content?: string | Array<{ text?: string }> };
const textOf = (m: Message | undefined) =>
  typeof m?.content === 'string' ? m.content : (m?.content ?? []).map(c => c?.text ?? '').join('\n');

/**
 * Returns the scripted generate function when the flag is on and the site is the isolated QA site, a refusing one when
 * the flag is on anywhere else, and null when the flag is off (use the real model).
 */
export function qaScriptedGenerate(env: QaScriptedEnv, request: Request, kind: 'assessment' | 'assistant'): GenerateFn | null {
  if (env.QA_SCRIPTED_MODEL !== 'true') return null;
  const allowed = isQaHost(request.url) && env.FIREBASE_PROJECT_ID === QA_FIREBASE_PROJECT && env.APP_ENVIRONMENT !== 'production';
  if (!allowed) {
    return async () => {
      console.error('[QA_SCRIPTED_MODEL_REFUSED]', JSON.stringify({ kind }));
      throw new Error('Scripted answers are only available on the isolated QA site.');
    };
  }
  return async (params) => {
    const messages = (params?.messages ?? []) as Message[];
    const prompt = kind === 'assessment'
      ? textOf(messages[0])
      : textOf([...messages].reverse().find(m => m?.role === 'user') ?? messages[messages.length - 1]);
    const text = kind === 'assessment' ? walkthroughAssessment(prompt) : walkthroughAssistantReply(prompt);
    return { text, model: QA_SCRIPTED_MODEL_NAME, durationMs: 1, usage: { input_tokens: 0, output_tokens: 0 } };
  };
}
