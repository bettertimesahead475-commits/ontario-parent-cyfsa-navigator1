import { describe, expect, it, vi } from 'vitest';
import { anthropicModel, geminiModel, modelFor, openaiModel, sseEvents } from '../../shared/navigator-ai/providers';
import { ProviderError } from '../../shared/navigator-ai/types';
import { sseResponse } from './helpers';

const req = (deltas: string[] = []) => ({ system: 'sys', messages: [{ role: 'user' as const, content: 'hi' }], maxTokens: 50, onDelta: (t: string) => deltas.push(t) });

describe('sseEvents', () => {
  it('reassembles events split across chunks and CRLF line endings', async () => {
    const res = sseResponse(['event: a\r\nda', 'ta: {"x":1}\r\n\r\n', 'data: two\n', 'data: lines\n\n', ': comment\n\n', 'data: tail']);
    const out = [];
    for await (const e of sseEvents(res.body!)) out.push(e);
    expect(out).toEqual([{ event: 'a', data: '{"x":1}' }, { event: null, data: 'two\nlines' }, { event: null, data: 'tail' }]);
  });
});

describe('anthropicModel', () => {
  it('streams text deltas, reads usage and requires message_stop', async () => {
    const fetcher = vi.fn(async () => sseResponse([
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"lo"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]));
    const deltas: string[] = [];
    const out = await anthropicModel('claude-sonnet-5', 'k', fetcher as never)(req(deltas));
    expect(out).toEqual({ text: 'Hello', inputTokens: 12, outputTokens: 3, complete: true });
    expect(deltas).toEqual(['Hel', 'lo']);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('k');
    expect(JSON.parse(init.body as string)).toMatchObject({ model: 'claude-sonnet-5', system: 'sys', stream: true, max_tokens: 50 });
  });

  it('marks a stream without message_stop, or cut at max_tokens, as incomplete', async () => {
    const cut = vi.fn(async () => sseResponse(['data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}\n\n']));
    expect((await anthropicModel('m', 'k', cut as never)(req())).complete).toBe(false);
    const max = vi.fn(async () => sseResponse(['data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"}}\n\n', 'data: {"type":"message_stop"}\n\n']));
    expect((await anthropicModel('m', 'k', max as never)(req())).complete).toBe(false);
  });

  it('maps HTTP failures to retryable provider errors without exposing the body', async () => {
    for (const [status, kind] of [[401, 'auth'], [429, 'rate_limit'], [529, 'unavailable'], [400, 'bad_request']] as const) {
      const fetcher = vi.fn(async () => new Response('secret detail', { status }));
      const err = await anthropicModel('m', 'k', fetcher as never)(req()).catch((e) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect(err.kind).toBe(kind);
      expect(err.retryable).toBe(true);
      expect(String(err.message)).not.toContain('secret');
    }
  });

  it('a failure after text was emitted is not retryable', async () => {
    const fetcher = vi.fn(async () => sseResponse(['data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}\n\n', 'data: {"type":"error","error":{"type":"api_error"}}\n\n']));
    const err = await anthropicModel('m', 'k', fetcher as never)(req()).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.retryable).toBe(false);
  });

  it('network failure is retryable; abort is not', async () => {
    const net = vi.fn(async () => { throw new TypeError('fetch failed'); });
    expect((await anthropicModel('m', 'k', net as never)(req()).catch((e) => e)).kind).toBe('network');
    const controller = new AbortController();
    controller.abort();
    const aborted = vi.fn(async () => { throw new DOMException('aborted', 'AbortError'); });
    const err = await anthropicModel('m', 'k', aborted as never)({ ...req(), signal: controller.signal }).catch((e) => e);
    expect(err.kind).toBe('aborted');
    expect(err.retryable).toBe(false);
  });
});

describe('openaiModel', () => {
  it('streams chat completion deltas with usage', async () => {
    const fetcher = vi.fn(async () => sseResponse([
      'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":" there"},"finish_reason":"stop"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":9,"completion_tokens":2}}\n\n',
      'data: [DONE]\n\n',
    ]));
    const out = await openaiModel('gpt-x', 'k', fetcher as never)(req());
    expect(out).toEqual({ text: 'Hi there', inputTokens: 9, outputTokens: 2, complete: true });
    const init = (fetcher.mock.calls[0] as unknown as [string, RequestInit])[1];
    const body = JSON.parse(init.body as string);
    expect(body.messages[0]).toEqual({ role: 'system', content: 'sys' });
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer k');
  });
});

describe('geminiModel', () => {
  it('maps roles, skips thought parts and reads usage', async () => {
    const fetcher = vi.fn(async () => sseResponse([
      'data: {"candidates":[{"content":{"parts":[{"text":"hidden","thought":true},{"text":"Bon"}]}}]}\n\n',
      'data: {"candidates":[{"content":{"parts":[{"text":"jour"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2}}\n\n',
    ]));
    const out = await geminiModel('gemini-2.5-flash', 'k', fetcher as never)({ ...req(), messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }] });
    expect(out).toEqual({ text: 'Bonjour', inputTokens: 5, outputTokens: 2, complete: true });
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/gemini-2.5-flash:streamGenerateContent?alt=sse');
    expect(JSON.parse(init.body as string).contents.map((c: { role: string }) => c.role)).toEqual(['user', 'model', 'user']);
  });
});

describe('modelFor', () => {
  it('returns null when the provider has no key', () => {
    expect(modelFor({ provider: 'openai', model: 'x', tier: 'fast' }, { anthropic: 'k' })).toBeNull();
    expect(modelFor({ provider: 'anthropic', model: 'x', tier: 'fast' }, { anthropic: '  ' })).toBeNull();
    expect(modelFor({ provider: 'anthropic', model: 'x', tier: 'fast' }, { anthropic: 'k' })).toBeTypeOf('function');
  });
});
