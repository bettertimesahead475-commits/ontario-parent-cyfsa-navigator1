/**
 * Cloudflare Pages Function - Navigator text-to-speech (feature-flagged, default OFF).
 *
 * POST /api/v2/navigator-speech {text}  ->  audio/mpeg
 *
 * 404 unless NAVIGATOR_CHAT_ENABLED is "true" and NAVIGATOR_TTS_PROVIDER is "openai" with OPENAI_API_KEY set and
 * "openai" listed in NAVIGATOR_PROVIDERS. Each request is a paid call and goes through the same fail-closed budget.
 * The client falls back to the browser's own speech synthesis whenever this route is unavailable.
 */
import { verifyFirebaseRequest } from '../_auth-check';
import { rateLimitedResponse, rateLimitRetryAfter, rateLimitSubject } from '../_rate-limit';
import { toSpeechText } from '../../../shared/navigator-ai/speech-text';
import { availableProviders, isNavigatorEnabled, json, navigatorAuthorizer, notFound, verifiedUid, type NavigatorEnv } from './_navigator-env';

export const MAX_SPEECH_CHARS = 1_500;
export const SPEECH_RATE_LIMIT = { limit: 30, windowMs: 60_000 };
const VOICE = /^[a-z]{2,20}$/;
const MODEL = /^[a-z0-9][a-z0-9.\-]{1,60}$/i;

interface Ctx {
  request: Request;
  env: NavigatorEnv;
  deps?: { fetcher?: typeof fetch; authenticate?: typeof verifyFirebaseRequest; authorize?: ReturnType<typeof navigatorAuthorizer> };
}

export function isServerSpeechEnabled(env: NavigatorEnv): boolean {
  return isNavigatorEnabled(env) && env.NAVIGATOR_TTS_PROVIDER === 'openai' && availableProviders(env).has('openai');
}

export const onRequestPost = async ({ request, env, deps = {} }: Ctx): Promise<Response> => {
  if (!isServerSpeechEnabled(env)) return notFound();
  const uid = await verifiedUid(request, env, deps.authenticate);
  if (uid instanceof Response) return uid;
  const retryAfter = rateLimitRetryAfter('navigatorSpeech', rateLimitSubject(request, uid), SPEECH_RATE_LIMIT);
  if (retryAfter > 0) return rateLimitedResponse(retryAfter);
  let text = '';
  try {
    const body = (await request.json()) as { text?: unknown };
    text = typeof body?.text === 'string' ? toSpeechText(body.text) : '';
  } catch { /* handled below */ }
  if (!text || text.length > MAX_SPEECH_CHARS) return json({ error: 'INVALID_REQUEST', message: `Send 1 to ${MAX_SPEECH_CHARS} characters of text.` }, 400);
  const fetcher = deps.fetcher ?? fetch;
  const decision = await (deps.authorize ?? navigatorAuthorizer(env, uid, fetcher))();
  if (decision.allowed === false) return json({ error: `BUDGET_${decision.reason.toUpperCase()}`, message: 'Spoken replies are unavailable right now. Nothing was charged.' }, 429);
  const model = env.NAVIGATOR_TTS_MODEL && MODEL.test(env.NAVIGATOR_TTS_MODEL) ? env.NAVIGATOR_TTS_MODEL : 'gpt-4o-mini-tts';
  const voice = env.NAVIGATOR_TTS_VOICE && VOICE.test(env.NAVIGATOR_TTS_VOICE) ? env.NAVIGATOR_TTS_VOICE : 'alloy';
  let upstream: Response;
  try {
    upstream = await fetcher('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.OPENAI_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, voice, input: text, response_format: 'mp3' }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    return json({ error: 'SPEECH_UNAVAILABLE', message: 'Spoken replies are unavailable right now.' }, 503);
  }
  if (!upstream.ok || !upstream.body) {
    try { await upstream.body?.cancel(); } catch { /* ignore */ }
    return json({ error: 'SPEECH_UNAVAILABLE', message: 'Spoken replies are unavailable right now.' }, 503);
  }
  return new Response(upstream.body, { status: 200, headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
};

export const onRequest = async (ctx: Ctx): Promise<Response> => {
  if (!isServerSpeechEnabled(ctx.env)) return notFound();
  if (ctx.request.method === 'POST') return onRequestPost(ctx);
  return json({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'POST' });
};
