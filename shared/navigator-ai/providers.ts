/**
 * Streaming adapters for Anthropic, OpenAI and Gemini. Plain fetch, so they run on Cloudflare Workers and in Node.
 * Keys are passed in by the server route and never logged; error messages carry only the provider and an error kind.
 */
import { ProviderError, type ChatTurn, type ModelSpec, type ProviderId, type StreamRequest, type StreamResult, type StreamingModel } from './types';

export interface ProviderKeys {
  anthropic?: string;
  openai?: string;
  gemini?: string;
}

export interface ProviderEndpoints {
  anthropic?: string;
  openai?: string;
  gemini?: string;
}

const DEFAULT_ENDPOINTS: Required<ProviderEndpoints> = {
  anthropic: 'https://api.anthropic.com/v1/messages',
  openai: 'https://api.openai.com/v1/chat/completions',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/models',
};

/** Parses a server-sent-event byte stream into {event, data} records. Tolerates CRLF and split chunks. */
export async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string | null; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let event: string | null = null;
  let data: string[] = [];
  const flush = () => {
    const out = data.length ? { event, data: data.join('\n') } : null;
    event = null;
    data = [];
    return out;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        if (line === '') {
          const out = flush();
          if (out) yield out;
        } else if (line.startsWith(':')) {
          continue;
        } else if (line.startsWith('event:')) {
          event = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''));
        }
      }
      if (done) {
        if (buffer.trim().startsWith('data:')) data.push(buffer.trim().slice(5).replace(/^ /, ''));
        const out = flush();
        if (out) yield out;
        return;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function errorKindForStatus(status: number): ProviderError['kind'] {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status === 400 || status === 404 || status === 413 || status === 422) return 'bad_request';
  return 'unavailable';
}

async function post(provider: ProviderId, fetcher: typeof fetch, url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>> {
  let response: Response;
  try {
    response = await fetcher(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal });
  } catch (e) {
    if (signal?.aborted) throw new ProviderError(provider, 'aborted', false);
    throw new ProviderError(provider, 'network', true);
  }
  if (!response.ok || !response.body) {
    try { await response.body?.cancel(); } catch { /* ignore */ }
    const kind = errorKindForStatus(response.status);
    // Auth and bad-request failures are configuration problems; another provider may still work.
    throw new ProviderError(provider, kind, true);
  }
  return response.body;
}

/** Runs the stream loop, converting mid-stream failures into ProviderError with retryable=false once text was emitted. */
async function consume(
  provider: ProviderId,
  stream: ReadableStream<Uint8Array>,
  request: StreamRequest,
  onEvent: (e: { event: string | null; data: string }, emit: (t: string) => void) => 'continue' | 'stop',
): Promise<string> {
  let text = '';
  const emit = (t: string) => {
    if (!t) return;
    text += t;
    request.onDelta?.(t);
  };
  try {
    for await (const e of sseEvents(stream)) {
      if (request.signal?.aborted) throw new ProviderError(provider, 'aborted', false);
      if (onEvent(e, emit) === 'stop') break;
    }
  } catch (e) {
    if (e instanceof ProviderError) throw new ProviderError(provider, e.kind, e.retryable && text === '');
    if (request.signal?.aborted) throw new ProviderError(provider, 'aborted', false);
    throw new ProviderError(provider, 'network', text === '');
  }
  return text;
}

const parse = (data: string): any => {
  try { return JSON.parse(data); } catch { return null; }
};

export function anthropicModel(model: string, apiKey: string, fetcher: typeof fetch = fetch, endpoint = DEFAULT_ENDPOINTS.anthropic): StreamingModel {
  return async (request) => {
    const stream = await post('anthropic', fetcher, endpoint, { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }, {
      model,
      max_tokens: request.maxTokens,
      system: request.system,
      messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
      stream: true,
      ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    }, request.signal);
    let inputTokens = 0;
    let outputTokens = 0;
    let stopReason: string | null = null;
    let stopped = false;
    const text = await consume('anthropic', stream, request, ({ data }, emit) => {
      const evt = parse(data);
      if (!evt) return 'continue';
      if (evt.type === 'message_start') inputTokens = Number(evt.message?.usage?.input_tokens) || 0;
      else if (evt.type === 'content_block_delta' && evt.delta?.type === 'text_delta') emit(String(evt.delta.text ?? ''));
      else if (evt.type === 'message_delta') {
        outputTokens = Number(evt.usage?.output_tokens) || outputTokens;
        stopReason = evt.delta?.stop_reason ?? stopReason;
      } else if (evt.type === 'error') throw new ProviderError('anthropic', evt.error?.type === 'overloaded_error' ? 'unavailable' : 'incomplete', true);
      else if (evt.type === 'message_stop') { stopped = true; return 'stop'; }
      return 'continue';
    });
    return { text, inputTokens, outputTokens, complete: stopped && stopReason !== 'max_tokens' };
  };
}

export function openaiModel(model: string, apiKey: string, fetcher: typeof fetch = fetch, endpoint = DEFAULT_ENDPOINTS.openai): StreamingModel {
  return async (request) => {
    const stream = await post('openai', fetcher, endpoint, { authorization: `Bearer ${apiKey}` }, {
      model,
      max_completion_tokens: request.maxTokens,
      messages: [{ role: 'system', content: request.system }, ...request.messages.map((m) => ({ role: m.role, content: m.content }))],
      stream: true,
      stream_options: { include_usage: true },
      ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    }, request.signal);
    let inputTokens = 0;
    let outputTokens = 0;
    let finish: string | null = null;
    let done = false;
    const text = await consume('openai', stream, request, ({ data }, emit) => {
      if (data === '[DONE]') { done = true; return 'stop'; }
      const evt = parse(data);
      if (!evt) return 'continue';
      if (evt.error) throw new ProviderError('openai', 'incomplete', true);
      const choice = evt.choices?.[0];
      if (choice?.delta?.content) emit(String(choice.delta.content));
      if (choice?.finish_reason) finish = choice.finish_reason;
      if (evt.usage) {
        inputTokens = Number(evt.usage.prompt_tokens) || inputTokens;
        outputTokens = Number(evt.usage.completion_tokens) || outputTokens;
      }
      return 'continue';
    });
    return { text, inputTokens, outputTokens, complete: done && finish === 'stop' };
  };
}

export function geminiModel(model: string, apiKey: string, fetcher: typeof fetch = fetch, endpoint = DEFAULT_ENDPOINTS.gemini): StreamingModel {
  return async (request) => {
    const url = `${endpoint}/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    const stream = await post('gemini', fetcher, url, { 'x-goog-api-key': apiKey }, {
      systemInstruction: { parts: [{ text: request.system }] },
      contents: request.messages.map((m: ChatTurn) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
      generationConfig: { maxOutputTokens: request.maxTokens, ...(request.temperature === undefined ? {} : { temperature: request.temperature }) },
    }, request.signal);
    let inputTokens = 0;
    let outputTokens = 0;
    let finish: string | null = null;
    const text = await consume('gemini', stream, request, ({ data }, emit) => {
      const evt = parse(data);
      if (!evt) return 'continue';
      if (evt.error) throw new ProviderError('gemini', 'incomplete', true);
      const candidate = evt.candidates?.[0];
      for (const part of candidate?.content?.parts ?? []) if (typeof part?.text === 'string' && !part.thought) emit(part.text);
      if (candidate?.finishReason) finish = candidate.finishReason;
      if (evt.usageMetadata) {
        inputTokens = Number(evt.usageMetadata.promptTokenCount) || inputTokens;
        outputTokens = Number(evt.usageMetadata.candidatesTokenCount) || outputTokens;
      }
      return 'continue';
    });
    return { text, inputTokens, outputTokens, complete: finish === 'STOP' };
  };
}

/** Builds a callable model for a spec, or null when that provider has no key. */
export function modelFor(spec: ModelSpec, keys: ProviderKeys, fetcher: typeof fetch = fetch, endpoints: ProviderEndpoints = {}): StreamingModel | null {
  const key = keys[spec.provider]?.trim();
  if (!key) return null;
  if (spec.provider === 'anthropic') return anthropicModel(spec.model, key, fetcher, endpoints.anthropic ?? DEFAULT_ENDPOINTS.anthropic);
  if (spec.provider === 'openai') return openaiModel(spec.model, key, fetcher, endpoints.openai ?? DEFAULT_ENDPOINTS.openai);
  return geminiModel(spec.model, key, fetcher, endpoints.gemini ?? DEFAULT_ENDPOINTS.gemini);
}

/** Collects a full answer without streaming to the caller. Used for verification and repair passes. */
export async function complete(model: StreamingModel, request: Omit<StreamRequest, 'onDelta'>): Promise<StreamResult> {
  return model({ ...request });
}
