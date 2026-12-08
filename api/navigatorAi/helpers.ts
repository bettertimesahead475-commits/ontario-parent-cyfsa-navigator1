import golden from '../../shared/legal-intelligence/fixtures/retrieval.golden.json';
import type { SectionRow } from '../../shared/legal-intelligence/retrieval';
import type { CaseSnapshot, ReadOnlyCaseProvider } from '../../shared/legal-intelligence/chat-service';
import type { NavigatorDeps, NavigatorEvent, NavigatorStore, StoredTurn } from '../../shared/navigator-ai/orchestrator';
import { DEFAULT_ROUTES } from '../../shared/navigator-ai/router';
import type { ModelSpec, StreamRequest, StreamResult, StreamingModel } from '../../shared/navigator-ai/types';
import { newMemoryId, type MemoryItem, type MemoryStore, type NewMemory } from '../../shared/navigator-ai/memory';

export const fixture = golden as unknown as { rows: SectionRow[]; authority_citations: string[] };
export const UID = 'user-a';
export const OTHER = 'user-b';
export const CASE_ID = '22222222-2222-4222-8222-222222222222';
export const SESSION_ID = '33333333-3333-4333-8333-333333333333';

/** A scripted model: each call takes the next reply (string, or a function of the request), streamed in small pieces. */
export function scriptedModel(replies: Array<string | Error | ((r: StreamRequest) => string)>, calls: StreamRequest[] = []): StreamingModel {
  let i = 0;
  return async (request) => {
    calls.push(request);
    const next = replies[Math.min(i++, replies.length - 1)];
    if (next instanceof Error) throw next;
    const text = typeof next === 'function' ? next(request) : next;
    for (const piece of text.match(/.{1,12}/gs) ?? []) {
      if (request.signal?.aborted) throw new Error('aborted');
      request.onDelta?.(piece);
    }
    return { text, inputTokens: 100, outputTokens: Math.ceil(text.length / 4), complete: true } satisfies StreamResult;
  };
}

export function memoryStore(initial: Array<StoredTurn & { sessionId?: string; userId?: string }> = [], sessions: Array<{ id: string; userId: string; caseId: string | null }> = []) {
  const messages: Array<StoredTurn & { sessionId: string; userId: string; promptInjectionDetected: boolean }> = initial.map((m) => ({ sessionId: SESSION_ID, userId: UID, promptInjectionDetected: false, ...m }));
  const usage: Array<Record<string, unknown>> = [];
  const allSessions = [...sessions];
  const superseded: string[] = [];
  let seq = 0;
  const store: NavigatorStore = {
    async getSession(id) { return allSessions.find((s) => s.id === id) ?? null; },
    async createSession({ userId, caseId }) {
      const s = { id: `44444444-4444-4444-8444-${String(++seq).padStart(12, '0')}`, userId, caseId };
      allSessions.push(s);
      return s;
    },
    async appendMessage(m) { messages.push({ id: `msg-${++seq}`, role: m.role, mode: m.mode, content: m.content, sessionId: m.sessionId, userId: m.userId, promptInjectionDetected: m.promptInjectionDetected }); },
    async appendTurn(m) { await store.appendMessage(m); return messages.at(-1)!.id; },
    async recordUsage(u) { usage.push(u); },
    async listTurns(sessionId, userId) { return messages.filter((m) => m.sessionId === sessionId && m.userId === userId); },
    async markSuperseded(sessionId, userId, ids) {
      for (const m of messages) if (m.sessionId === sessionId && m.userId === userId && ids.includes(m.id)) { (m as { mode: string | null }).mode = 'navigator:superseded'; superseded.push(m.id); }
    },
  };
  return { store, messages, usage, sessions: allSessions, superseded };
}

export function caseProvider(snapshot: CaseSnapshot | null): ReadOnlyCaseProvider {
  return { async getCase(id) { return snapshot && snapshot.id === id ? snapshot : null; } };
}

export function baseDeps(models: Record<string, StreamingModel>, over: Partial<NavigatorDeps> = {}): NavigatorDeps {
  return {
    rows: fixture.rows,
    authorityCitations: fixture.authority_citations,
    today: '2026-12-08',
    catalog: DEFAULT_ROUTES,
    availableProviders: new Set(['anthropic', 'gemini']),
    modelFor: (spec: ModelSpec) => models[spec.model] ?? models['*'] ?? null,
    authorizeModelCall: async () => ({ allowed: true }),
    maxTurnCostUsd: 5,
    ...over,
  };
}

export function collector() {
  const events: NavigatorEvent[] = [];
  return {
    events,
    emit: (e: NavigatorEvent) => events.push(e),
    text: () => events.filter((e) => e.type === 'delta').map((e) => (e as { text: string }).text).join(''),
    of: <T extends NavigatorEvent['type']>(t: T) => events.filter((e) => e.type === t) as Array<Extract<NavigatorEvent, { type: T }>>,
  };
}

export function sseResponse(records: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const r of records) controller.enqueue(encoder.encode(r));
      controller.close();
    },
  });
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } });
}

/** A stored memory record with sensible defaults, for seeding tests. */
export function note(over: Partial<NewMemory> & { content: string }): NewMemory {
  return {
    id: newMemoryId(), category: 'fact', slot: null, value: null, assertion: 'stated', attributedTo: null, confidence: 0.9,
    verification: 'user_reported', source: 'user_stated', sourceQuote: null, sourceSessionId: null, sourceMessageId: null,
    supportingDocumentIds: [], supersedes: null, conflictsWith: [], ...over,
  };
}

export async function seed(store: MemoryStore, userId: string, caseId: string | null, ...records: Array<Partial<NewMemory> & { content: string }>): Promise<MemoryItem[]> {
  return store.apply(userId, caseId, records.map((r) => ({ op: 'insert' as const, record: note(r) })));
}
