import Anthropic from '@anthropic-ai/sdk';

export const PERPLEXITY_BASE_URL = 'https://api.perplexity.ai/orchestrator';
export interface OrchestratorEnv {
  NAVIGATOR_LLM_PROVIDER?: string;
  PERPLEXITY_API_KEY?: string;
  PERPLEXITY_ORCHESTRATOR_MODEL?: string;
  PERPLEXITY_ORCHESTRATOR_MODEL_MAP?: string;
  PERPLEXITY_ORCHESTRATOR_ALLOW_CASE_DATA?: string;
}

export type ModelRoute = 'branded' | 'general';
export class OrchestratorError extends Error {
  constructor(readonly status: number, readonly retryAfterMs?: number) {
    super(`Perplexity Orchestrator request failed (HTTP ${status}).`);
    this.name = 'OrchestratorError';
  }
}

export function useOrchestrator(env: OrchestratorEnv): boolean {
  return env.NAVIGATOR_LLM_PROVIDER === 'perplexity-orchestrator';
}

function readKey(env: OrchestratorEnv): string {
  const key = env.PERPLEXITY_API_KEY?.trim();
  if (!key || /\s/.test(key)) throw new OrchestratorError(503);
  return key;
}

export function hasOrchestratorKey(env: OrchestratorEnv): boolean {
  try { return Boolean(readKey(env)); } catch { return false; }
}

export function requireOrchestratorCaseData(env: OrchestratorEnv): void {
  if (useOrchestrator(env) && env.PERPLEXITY_ORCHESTRATOR_ALLOW_CASE_DATA !== 'true') {
    throw new OrchestratorError(503);
  }
}

function isModelId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}$/.test(id) && id !== 'perplexity/auto';
}

export function orchestratorModel(env: OrchestratorEnv, original: string, route: ModelRoute): string {
  let configured: unknown;
  if (env.PERPLEXITY_ORCHESTRATOR_MODEL_MAP) {
    try {
      const parsed: unknown = JSON.parse(env.PERPLEXITY_ORCHESTRATOR_MODEL_MAP);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      if (Object.hasOwn(parsed, original)) configured = (parsed as Record<string, unknown>)[original];
    } catch { throw new OrchestratorError(503); }
  }
  const model = configured ?? (route === 'general' ? env.PERPLEXITY_ORCHESTRATOR_MODEL : undefined);
  // The Analyzer sells named Claude tiers and reports those models. Do not silently substitute.
  if (!isModelId(model) || (route === 'branded' && model !== `anthropic/${original}`)) {
    throw new OrchestratorError(503);
  }
  return model;
}

export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const millis = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isSafeInteger(millis) ? Math.max(0, millis) : undefined;
}

function statusError(status: number, headers?: Headers): OrchestratorError {
  return new OrchestratorError(status, status === 429 ? parseRetryAfter(headers?.get('retry-after') ?? null) : undefined);
}

export function createOrchestrator(env: OrchestratorEnv, fetcher: typeof fetch = fetch) {
  const apiKey = readKey(env);
  // Fixed endpoint and no redirects. No SDK retries or wire logging; only call-site limits apply.
  const sdkFetch: typeof fetch = (input, init) => {
    if (String(input) !== `${PERPLEXITY_BASE_URL}/v1/messages` || init?.method !== 'POST') throw new OrchestratorError(503);
    return fetcher(input, {
      ...init, redirect: 'error',
      // Do not forward ANTHROPIC_AUTH_TOKEN or SDK custom headers to a different company.
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
    });
  };
  const client = new Anthropic({ apiKey, authToken: null, baseURL: PERPLEXITY_BASE_URL, maxRetries: 0, logLevel: 'off', fetch: sdkFetch });
  async function listModels(signal?: AbortSignal): Promise<string[]> {
    try {
      const response = await fetcher(`${PERPLEXITY_BASE_URL}/v1/models`, {
        redirect: 'error',
        headers: { authorization: `Bearer ${apiKey}` },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8_000)]) : AbortSignal.timeout(8_000),
      });
      if (!response.ok) throw statusError(response.status, response.headers);
      const body = await response.json() as { object?: unknown; data?: unknown };
      if (body?.object !== 'list' || !Array.isArray(body.data)) throw new OrchestratorError(502);
      return [...new Set(body.data.map(item => item?.id).filter(isModelId))].sort();
    } catch (error) {
      if (error instanceof OrchestratorError) throw error;
      throw new OrchestratorError(503);
    }
  }
  async function send(params: Anthropic.MessageCreateParams, signal?: AbortSignal, timeout = 60_000): Promise<Response> {
    if (!isModelId(params.model) || !(await listModels(signal)).includes(params.model)) {
      throw new OrchestratorError(404);
    }
    try {
      return await client.messages.create(params, { signal, timeout }).asResponse();
    } catch (error) {
      // SDK errors can contain upstream bodies and request details. Keep only safe status and backoff.
      if (error instanceof Anthropic.APIError && typeof error.status === 'number') throw statusError(error.status, error.headers);
      throw new OrchestratorError(503);
    }
  }
  async function message(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> {
    const response = await send(params);
    try {
      const result = await response.json() as Anthropic.Message;
      if (result?.type !== 'message' || !Array.isArray(result.content) || !result.usage ||
          !Number.isSafeInteger(result.usage.input_tokens) || !Number.isSafeInteger(result.usage.output_tokens)) throw new Error();
      return result;
    } catch { throw new OrchestratorError(502); }
  }
  return { listModels, send, message };
}

export function messagesInputTokens(usage: { input_tokens?: number | null; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null } | null | undefined): number {
  return (usage?.input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0);
}
