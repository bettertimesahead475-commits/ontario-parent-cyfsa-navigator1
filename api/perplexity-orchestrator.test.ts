import { describe, expect, it, vi } from 'vitest';
import { createOrchestrator, messagesInputTokens, orchestratorModel, parseRetryAfter, type OrchestratorEnv } from '../shared/perplexity-orchestrator';
import { createCloudflareGenerateFn } from '../functions/api/_analyzer-model-adapter';
import { legalModelForAnalyzer } from '../functions/api/v2/legal-chat';

const alternate = 'example/test-frontier';
const branded = 'anthropic/claude-sonnet-5';
const env: OrchestratorEnv = { NAVIGATOR_LLM_PROVIDER: 'perplexity-orchestrator', PERPLEXITY_API_KEY: 'synthetic-key-do-not-use', PERPLEXITY_ORCHESTRATOR_MODEL: alternate };
const approvedEnv = { ...env, PERPLEXITY_ORCHESTRATOR_ALLOW_CASE_DATA: 'true' };
const catalog = (ids: string[]) => Response.json({ object: 'list', data: ids.map(id => ({ id, object: 'model' })) });
const message = { type: 'message', model: alternate, content: [{ type: 'text', text: 'Synthetic answer.' }], stop_reason: 'end_turn', usage: { input_tokens: 6, cache_creation_input_tokens: 2, cache_read_input_tokens: 4, output_tokens: 3 } };
const request = { model: alternate, max_tokens: 32, messages: [{ role: 'user' as const, content: 'Synthetic prompt.' }] };
const options = { system: 'Test.', messages: [{ role: 'user', content: 'Synthetic prompt.' }], timeoutMs: 4_000, retries: 1 };

describe('Perplexity Orchestrator Messages', () => {
  it('uses the same credential for the fixed catalog and SDK endpoints without redirects or tools', async () => {
    const mock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(catalog([alternate]))
      .mockResolvedValueOnce(Response.json(message));
    const response = await createOrchestrator(env, mock).send(request);
    expect(await response.json()).toEqual(message);
    expect(mock).toHaveBeenCalledTimes(2);
    const [catalogUrl, catalogInit] = mock.mock.calls[0];
    expect(String(catalogUrl)).toBe('https://api.perplexity.ai/orchestrator/v1/models');
    expect(new Headers(catalogInit?.headers).get('authorization')).toBe(`Bearer ${env.PERPLEXITY_API_KEY}`);
    const [messagesUrl, messagesInit] = mock.mock.calls[1];
    expect(String(messagesUrl)).toBe('https://api.perplexity.ai/orchestrator/v1/messages');
    expect(new Headers(messagesInit?.headers).get('x-api-key')).toBe(env.PERPLEXITY_API_KEY);
    expect(messagesInit?.redirect).toBe('error');
    expect(JSON.parse(String(messagesInit?.body))).toEqual(request);
  });

  it('does not infer on a model excluded from this key’s catalog, or on auto routing', async () => {
    const mock = vi.fn<typeof fetch>().mockResolvedValue(catalog([branded, 'perplexity/auto']));
    await expect(createOrchestrator(env, mock).send(request)).rejects.toMatchObject({ status: 404 });
    await expect(createOrchestrator(env, mock).send({ ...request, model: 'perplexity/auto' })).rejects.toMatchObject({ status: 404 });
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it('never logs SDK bodies or secrets and does not retry authentication or billing errors', async () => {
    for (const status of [401, 402]) {
      const mock = vi.fn<typeof fetch>().mockResolvedValueOnce(catalog([alternate])).mockResolvedValueOnce(
        Response.json({ type: 'error', error: { message: 'private upstream content' } }, { status }),
      );
      await expect(createOrchestrator(env, mock).send(request)).rejects.toMatchObject({ status, message: `Perplexity Orchestrator request failed (HTTP ${status}).` });
      expect(mock).toHaveBeenCalledTimes(2);
    }
  });

  it('requires explicit case-data opt-in before making any upstream request', async () => {
    const mock = vi.fn<typeof fetch>();
    await expect(createCloudflareGenerateFn(env, mock, 'general')(options, 'claude-sonnet-5')).rejects.toMatchObject({ statusCode: 503 });
    expect(mock).not.toHaveBeenCalled();
  });

  it('makes a non-Anthropic model available to the actual legal model port using Messages streaming', async () => {
    const sse = [
      { type: 'message_start', message: { usage: message.usage } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Synthetic answer.' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
    const mock = vi.fn<typeof fetch>().mockResolvedValueOnce(catalog([alternate])).mockResolvedValueOnce(
      new Response(sse, { headers: { 'content-type': 'text/event-stream' } }),
    );
    const legal = legalModelForAnalyzer(createCloudflareGenerateFn(approvedEnv, mock, 'general'));
    expect(await legal({ system: 'Use case facts only.', user: 'Synthetic case only.', maxTokens: 80, timeoutMs: 4_000 }))
      .toEqual({ text: 'Synthetic answer.', model: alternate, inputTokens: 12, outputTokens: 3 });
    const payload = JSON.parse(String(mock.mock.calls[1][1]?.body));
    expect(payload).toMatchObject({ model: alternate, stream: true, max_tokens: 80 });
    expect(payload).not.toHaveProperty('thinking');
    expect(payload).not.toHaveProperty('stream_options');
  });

  it('respects Retry-After by not retrying when it exceeds the caller budget', async () => {
    const mock = vi.fn<typeof fetch>().mockResolvedValueOnce(catalog([alternate])).mockResolvedValueOnce(
      Response.json({ type: 'error', error: { type: 'overloaded_error' } }, { status: 429, headers: { 'retry-after': '60' } }),
    );
    await expect(createCloudflareGenerateFn(approvedEnv, mock, 'general')(options, 'claude-sonnet-5')).rejects.toMatchObject({
      code: 'AI_RATE_LIMITED', statusCode: 429, retryable: false,
    });
    expect(mock).toHaveBeenCalledTimes(2);
    expect(parseRetryAfter('3')).toBe(3000);
    expect(parseRetryAfter('Mon, 07 Dec 2026 12:00:07 GMT', Date.parse('Mon, 07 Dec 2026 12:00:00 GMT'))).toBe(7000);
    expect(parseRetryAfter('invalid')).toBeUndefined();
  });

  it('keeps exact Claude model binding in branded tiers, with no direct fallback', async () => {
    expect(() => orchestratorModel(approvedEnv, 'claude-sonnet-5', 'branded')).toThrow();
    const mapped = { ...approvedEnv, PERPLEXITY_ORCHESTRATOR_MODEL_MAP: JSON.stringify({ 'claude-sonnet-5': branded }) };
    expect(orchestratorModel(mapped, 'claude-sonnet-5', 'branded')).toBe(branded);
    expect(messagesInputTokens(message.usage)).toBe(12);
    const mock = vi.fn<typeof fetch>();
    await expect(createCloudflareGenerateFn({ ...approvedEnv, PERPLEXITY_ORCHESTRATOR_MODEL_MAP: JSON.stringify({ 'claude-sonnet-5': alternate }), ANTHROPIC_API_KEY: 'unused-direct-key' }, mock)(options, 'claude-sonnet-5')).rejects.toMatchObject({ statusCode: 503 });
    expect(mock).not.toHaveBeenCalled();
  });
});
