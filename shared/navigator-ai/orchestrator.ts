/**
 * Navigator conversational engine: one turn, end to end.
 *
 * prepareNavigatorTurn validates everything that can fail before a byte is streamed or a cent is spent:
 * identity, body, case ownership, session ownership, routing, model availability and the per-turn cost ceiling.
 * streamNavigatorTurn then persists the parent's message, streams the answer (with provider fallback before any
 * text is sent), verifies legal citations, updates structured memory and records usage.
 */
import { sanitizeUntrustedText, validateCaseAccess } from '../legal-intelligence/evidence';
import type { AuthContext, CaseSnapshot, ChatbotStore, ReadOnlyCaseProvider } from '../legal-intelligence/chat-service';
import { parseSharedDocuments, withSharedDocuments, type SharedDocument } from './shared-documents';
import { eligibleSections, type SectionRow } from '../legal-intelligence/retrieval';
import type { BudgetDecision } from '../legal-intelligence/chat-budget';
import { buildContext, type BuiltContext, type SourceRef } from './context';
import { costUsd, estimateTokens, worstCaseCostUsd, type Rate } from './cost';
import { MemoryConflictError, selectMemories, type MemoryItem, type MemoryStore } from './memory';
import { EXTRACTION_SYSTEM, extractionPrompt, understandMessage, validateModelCandidates } from './memory-understanding';
import { previewOps, reconcile, retractForMessages } from './memory-reconcile';
import { titleFromMessage } from './history';
import { REPAIR_INSTRUCTION, systemPromptFor } from './prompts';
import { candidatesFor, classifyTurn, type RouteCatalog, type TurnClassification } from './router';
import { ProviderError, type ChatTurn, type ModelSpec, type ProviderId, type StreamingModel, type TurnDomain } from './types';
import { checkAnswerCitations, needsRepair, type CitationReport } from './verify';

export const MAX_MESSAGE_CHARS = 8_000;
export const MAX_CLIENT_HISTORY_TURNS = 40;
export const MAX_OUTPUT_TOKENS = { fast: 1_200, standard: 2_000, deep: 3_000 } as const;
export const VOICE_OUTPUT_TOKENS = 400;
export const DEFAULT_TOTAL_TIMEOUT_MS = 90_000;
export const MEMORY_EXTRACTION_TOKENS = 600;
const NO_VERIFIED_ANSWER = 'I could not verify the sources for this answer. Check the documents you were given and confirm any deadline or next step with your lawyer or duty counsel.';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SUPERSEDED_MODE = 'navigator:superseded';

export interface StoredTurn { readonly id: string; readonly role: string; readonly mode: string | null; readonly content: string }

/** The legal-chat store plus the two history operations the conversational engine needs. */
export interface NavigatorStore extends ChatbotStore {
  listTurns(sessionId: string, userId: string): Promise<StoredTurn[]>;
  markSuperseded(sessionId: string, userId: string, messageIds: readonly string[]): Promise<void>;
  /** appendMessage that returns the new row's id, so memories can link to the exact message they came from. */
  appendTurn?(input: Parameters<ChatbotStore['appendMessage']>[0]): Promise<string | null>;
  /** Moves the conversation to the top of the parent's history. */
  touchSession?(sessionId: string, userId: string): Promise<void>;
}

export interface NavigatorDeps {
  rows: readonly SectionRow[];
  authorityCitations: readonly string[];
  today: string;
  cases?: ReadOnlyCaseProvider;
  /** Absent: ephemeral mode. History comes from the client and nothing is written. */
  store?: NavigatorStore;
  memory?: MemoryStore;
  /** Use the fast-tier model to read memory from the parent's message (validated against their words). Off: offline extractor only. */
  semanticMemory?: boolean;
  newMemoryId?: () => string;
  catalog: RouteCatalog;
  availableProviders: ReadonlySet<ProviderId>;
  modelFor: (spec: ModelSpec) => StreamingModel | null;
  /** Called before every paid provider call. A refusal stops the turn; nothing is sent to a provider. */
  authorizeModelCall: () => Promise<BudgetDecision>;
  rateCard?: Record<string, Rate>;
  maxTurnCostUsd: number;
  totalTimeoutMs?: number;
  now?: () => number;
}

export interface NavigatorRequest {
  message: string;
  sessionId: string | null;
  caseId: string | null;
  regenerate: boolean;
  edit: boolean;
  voice: boolean;
  clientHistory: ChatTurn[];
  /** Case Workspace documents the parent shared for this turn (browser-held text and saved analysis notes). */
  caseDocuments: SharedDocument[];
}

export type NavigatorEvent =
  | { type: 'meta'; session_id: string | null; persistence: 'server' | 'ephemeral'; route: { domain: TurnDomain; tier: string; provider: ProviderId; model: string; high_consequence: boolean } }
  | { type: 'delta'; text: string }
  | { type: 'reset' }
  | { type: 'sources'; sources: Array<SourceRef & { used: boolean }> }
  | { type: 'verification'; status: 'verified' | 'revised' | 'references_removed' | 'no_citations'; unverified: string[]; text: string }
  | { type: 'memory'; saved: Array<Pick<MemoryItem, 'id' | 'category' | 'content' | 'assertion' | 'verification'>>; forgotten: string[] }
  | { type: 'done'; usage: { input_tokens: number; output_tokens: number }; cost_usd: number; latency_ms: number; first_token_ms: number | null; incomplete: boolean; stopped: boolean; saved: boolean }
  | { type: 'error'; code: string; message: string; retryable: boolean };

export interface PreparedTurn {
  readonly auth: AuthContext;
  readonly request: NavigatorRequest;
  readonly route: TurnClassification;
  readonly context: BuiltContext;
  readonly system: string;
  readonly candidates: ModelSpec[];
  readonly maxTokens: number;
  readonly sessionCaseId: string | null;
  readonly supersede: string[];
  readonly replacedUserText: string | null;
  readonly caseSnapshot: CaseSnapshot | null;
  readonly startedAt: number;
}

type Prepared = { ok: true; turn: PreparedTurn } | { ok: false; status: number; body: { error: string; message: string } };

const fail = (status: number, error: string, message: string): Prepared => ({ ok: false, status, body: { error, message } });

export function parseNavigatorRequest(raw: unknown): NavigatorRequest | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'A JSON object is required.';
  const b = raw as Record<string, unknown>;
  const regenerate = b.regenerate === true;
  const edit = b.edit === true;
  if (regenerate && edit) return 'Choose either regenerate or edit, not both.';
  const message = typeof b.message === 'string' ? b.message.trim() : '';
  if (!regenerate && !message) return 'Type a message first.';
  if (message.length > MAX_MESSAGE_CHARS) return `Messages are limited to ${MAX_MESSAGE_CHARS} characters.`;
  const sessionId = b.session_id == null ? null : typeof b.session_id === 'string' && UUID.test(b.session_id) ? b.session_id : undefined;
  if (sessionId === undefined) return 'session_id must be a UUID.';
  const caseId = b.case_id == null || b.case_id === '' ? null : typeof b.case_id === 'string' && UUID.test(b.case_id) ? b.case_id : undefined;
  if (caseId === undefined) return 'case_id is not valid.';
  const clientHistory: ChatTurn[] = [];
  if (b.history !== undefined) {
    if (!Array.isArray(b.history) || b.history.length > MAX_CLIENT_HISTORY_TURNS) return `history must be a list of at most ${MAX_CLIENT_HISTORY_TURNS} turns.`;
    for (const t of b.history) {
      const turn = t as Record<string, unknown>;
      if ((turn?.role !== 'user' && turn?.role !== 'assistant') || typeof turn.content !== 'string' || turn.content.length > MAX_MESSAGE_CHARS * 2) return 'history entries need a role and text.';
      clientHistory.push({ role: turn.role, content: turn.content });
    }
  }
  const caseDocuments = parseSharedDocuments(b.case_documents);
  if (typeof caseDocuments === 'string') return caseDocuments;
  if (caseDocuments.length && !caseId) return 'Choose a case before sharing its documents.';
  return { message, sessionId, caseId, regenerate, edit, voice: b.voice === true, clientHistory, caseDocuments };
}

/** Assistant messages are saved as JSON ({navigator: 1, text, ...}); older plain-text or legal-chat rows are read as text. */
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []);

/** The parent-facing text of an answer saved by /api/v2/legal-chat: {analysis.parent_friendly_view, narrative, disclaimer}. */
function legalChatAnswerText(saved: any): string | null {
  if (!saved || typeof saved !== 'object') return null;
  const view = saved.analysis?.parent_friendly_view;
  const parts: string[] = [];
  if (typeof view?.what_this_means_for_you === 'string' && view.what_this_means_for_you.trim()) parts.push(view.what_this_means_for_you.trim());
  if (saved.narrative?.status === 'ok' && typeof saved.narrative.text === 'string' && saved.narrative.text.trim()) parts.push(saved.narrative.text.trim());
  const points = strings(view?.key_points);
  if (points.length) parts.push(points.map((p) => `- ${p}`).join('\n'));
  const steps = strings(view?.practical_next_steps);
  if (steps.length) parts.push(`Next steps:\n${steps.map((p) => `- ${p}`).join('\n')}`);
  return parts.length ? parts.join('\n\n') : null;
}

export function turnText(stored: StoredTurn): string {
  if (stored.role !== 'assistant') return stored.content;
  try {
    const parsed = JSON.parse(stored.content);
    if (parsed && typeof parsed.text === 'string') return parsed.text;
    if (parsed && typeof parsed.narrative === 'string') return parsed.narrative;
    const legacy = legalChatAnswerText(parsed);
    if (legacy) return legacy;
    if (parsed && typeof parsed.analysis?.summary === 'string') return parsed.analysis.summary;
  } catch { /* plain text */ }
  return stored.content;
}

/** chatbot_messages.content is limited to 20,000 characters. Sources are dropped first, then the text is shortened. */
export const MAX_SAVED_CONTENT_CHARS = 19_500;
export function savedAssistantContent(value: { text: string; route: object; sources: readonly SourceRef[]; incomplete: boolean }): string {
  let out = JSON.stringify({ navigator: 1, ...value });
  if (out.length <= MAX_SAVED_CONTENT_CHARS) return out;
  out = JSON.stringify({ navigator: 1, ...value, sources: [] });
  if (out.length <= MAX_SAVED_CONTENT_CHARS) return out;
  const over = out.length - MAX_SAVED_CONTENT_CHARS + 20;
  return JSON.stringify({ navigator: 1, ...value, sources: [], text: value.text.slice(0, Math.max(0, value.text.length - over * 2)) + ' …', incomplete: true });
}

function domainOf(mode: string | null): TurnDomain | null {
  const m = /^navigator:(general|legal|case)$/.exec(mode ?? '');
  return m ? (m[1] as TurnDomain) : null;
}

export async function prepareNavigatorTurn(auth: AuthContext | null, raw: unknown, deps: NavigatorDeps): Promise<Prepared> {
  const startedAt = (deps.now ?? Date.now)();
  if (!auth?.uid) return fail(401, 'SIGN_IN_REQUIRED', 'Please sign in.');
  const parsed = parseNavigatorRequest(raw);
  if (typeof parsed === 'string') return fail(400, 'INVALID_REQUEST', parsed);
  const request = parsed;

  let caseSnapshot: CaseSnapshot | null = null;
  if (request.caseId) {
    if (!deps.cases) return fail(503, 'CASE_ACCESS_UNAVAILABLE', 'Case access is not configured.');
    try {
      caseSnapshot = await deps.cases.getCase(request.caseId, auth);
    } catch {
      return fail(503, 'CASE_ACCESS_UNAVAILABLE', 'Your case could not be loaded. Try again shortly.');
    }
    // The parent assistant reads only the caller's own case. Reviewer access stays on the professional legal-chat route.
    if (!caseSnapshot || caseSnapshot.accessedAs === 'INVITED_REVIEWER' || !validateCaseAccess(auth.uid, caseSnapshot.ownerId, caseSnapshot.id)) {
      return fail(404, 'CASE_NOT_FOUND', 'That case was not found in your account.');
    }
    caseSnapshot = withSharedDocuments(caseSnapshot, request.caseDocuments);
  }

  let history: ChatTurn[] = request.clientHistory;
  let previousDomain: TurnDomain | null = null;
  let message = request.message;
  const supersede: string[] = [];
  let sessionCaseId = request.caseId;
  let replacedUserText: string | null = null;
  if (deps.store) {
    history = [];
    if (request.sessionId) {
      let session;
      try {
        session = await deps.store.getSession(request.sessionId);
      } catch {
        return fail(503, 'CHAT_STORE_UNAVAILABLE', 'Your conversation could not be loaded. Try again shortly.');
      }
      if (!session || session.userId !== auth.uid) return fail(404, 'SESSION_NOT_FOUND', 'That conversation was not found.');
      if ((session.caseId ?? null) !== request.caseId) return fail(409, 'SESSION_CASE_MISMATCH', 'This conversation belongs to a different case.');
      sessionCaseId = session.caseId;
      let stored: StoredTurn[];
      try {
        stored = (await deps.store.listTurns(request.sessionId, auth.uid)).filter((t) => t.mode !== SUPERSEDED_MODE && (t.role === 'user' || t.role === 'assistant'));
      } catch {
        return fail(503, 'CHAT_STORE_UNAVAILABLE', 'Your conversation could not be loaded. Try again shortly.');
      }
      if (request.regenerate || request.edit) {
        let lastUser = -1;
        for (let i = stored.length - 1; i >= 0; i--) if (stored[i].role === 'user') { lastUser = i; break; }
        if (lastUser < 0) return fail(409, 'NOTHING_TO_REPLACE', 'There is no earlier message to redo.');
        if (request.regenerate) message = stored[lastUser].content;
        else replacedUserText = stored[lastUser].content;
        supersede.push(...stored.slice(request.regenerate ? lastUser + 1 : lastUser).map((t) => t.id));
        stored = stored.slice(0, lastUser);
      }
      for (const t of stored) {
        history.push({ role: t.role as 'user' | 'assistant', content: turnText(t) });
        if (t.role === 'assistant') previousDomain = domainOf(t.mode) ?? previousDomain;
      }
    } else if (request.regenerate || request.edit) {
      return fail(409, 'NOTHING_TO_REPLACE', 'There is no earlier message to redo.');
    }
  } else if (request.regenerate && !message) {
    return fail(400, 'INVALID_REQUEST', 'Send the message to regenerate.');
  } else {
    // Without stored history, follow the conversation's domain through the parent's earlier turns.
    for (const t of history) {
      if (t.role === 'user') previousDomain = classifyTurn({ text: t.content, previousDomain, caseSelected: Boolean(caseSnapshot) }).domain;
    }
  }

  const route = classifyTurn({ text: message, previousDomain, caseSelected: Boolean(caseSnapshot), documentsShared: request.caseDocuments.length > 0 });

  let memories: MemoryItem[] = [];
  let memoryChecks: string[] = [];
  if (deps.memory) {
    try {
      const active = await deps.memory.list(auth.uid, request.caseId);
      memories = selectMemories(active, `${message} ${history.slice(-2).map((t) => t.content).join(' ')}`);
      // Free dry run of this message against what is remembered: conflicts and uncertain legal details to raise.
      if (!request.regenerate) {
        const draft = reconcile(active, understandMessage(message, { voice: request.voice }), { sessionId: request.sessionId, messageId: null, caseSnapshot });
        memoryChecks = draft.clarify.slice(0, 3);
        const conflicted = new Set(draft.ops.flatMap((o) => (o.op === 'patch' && o.set.conflictsWith ? [o.id] : [])));
        for (const item of active) if (conflicted.has(item.id) && !memories.includes(item)) memories.push(item);
      }
    } catch {
      memories = [];
      memoryChecks = [];
    }
  }

  const context = buildContext({ domain: route.domain, tier: route.tier, query: message, history, memories, memoryChecks, rows: deps.rows, today: deps.today, caseSnapshot });
  const system = systemPromptFor(route, { hasMemory: memories.length > 0 || memoryChecks.length > 0, voice: request.voice });
  const maxTokens = request.voice ? VOICE_OUTPUT_TOKENS : MAX_OUTPUT_TOKENS[route.tier];
  const promptChars = context.promptChars + system.length;
  // Each candidate must fit the ceiling on its own, with room for one citation-repair pass on verified routes.
  const passes = route.verify ? 2 : 1;
  const candidates = candidatesFor(route.tier, deps.catalog, deps.availableProviders)
    .filter((spec) => worstCaseCostUsd(spec, promptChars, maxTokens, deps.rateCard) * passes <= deps.maxTurnCostUsd);
  if (!candidatesFor(route.tier, deps.catalog, deps.availableProviders).length) return fail(503, 'NO_MODEL_CONFIGURED', 'The assistant is not available right now.');
  if (!candidates.length) return fail(413, 'TURN_TOO_LARGE', 'This conversation is too long for one reply. Start a new conversation or ask a narrower question.');

  return { ok: true, turn: { auth, request: { ...request, message }, route, context, system, candidates, maxTokens, sessionCaseId, supersede, replacedUserText, caseSnapshot, startedAt } };
}

const BUDGET_MESSAGES: Record<string, string> = {
  emergency_stop: 'The assistant is paused right now. Nothing was charged.',
  user_limit: 'You have reached today\'s assistant limit. It resets at midnight UTC. Nothing was charged.',
  global_limit: 'The assistant is at capacity for today. Please try again tomorrow. Nothing was charged.',
  counter_unavailable: 'The assistant could not check its usage limit, so it did not answer. Please try again shortly.',
};

function anySignal(signals: Array<AbortSignal | undefined>): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const listeners: Array<() => void> = [];
  for (const s of signals) {
    if (!s) continue;
    if (s.aborted) controller.abort();
    const l = () => controller.abort();
    s.addEventListener('abort', l, { once: true });
    listeners.push(() => s.removeEventListener('abort', l));
  }
  return { signal: controller.signal, cleanup: () => listeners.forEach((f) => f()) };
}

export async function streamNavigatorTurn(turn: PreparedTurn, deps: NavigatorDeps, emit: (e: NavigatorEvent) => void, clientSignal?: AbortSignal): Promise<void> {
  const now = deps.now ?? Date.now;
  const { auth, request, route, context } = turn;
  const store = deps.store;
  let sessionId: string | null = request.sessionId;
  let userMessageId: string | null = null;
  const injection = sanitizeUntrustedText(request.message).detected || context.promptInjectionDetected;

  if (store) {
    try {
      if (!sessionId) sessionId = (await store.createSession({ userId: auth.uid, caseId: turn.sessionCaseId, title: titleFromMessage(request.message) })).id;
      if (!request.regenerate) {
        const userTurn = { sessionId, userId: auth.uid, role: 'user' as const, mode: 'navigator:user', content: request.message, promptInjectionDetected: injection };
        if (store.appendTurn) userMessageId = await store.appendTurn(userTurn);
        else await store.appendMessage(userTurn);
      }
    } catch {
      emit({ type: 'error', code: 'CHAT_STORE_UNAVAILABLE', message: 'Your message could not be saved, so it was not sent. Nothing was charged.', retryable: true });
      return;
    }
  }

  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), deps.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS);
  const { signal, cleanup } = anySignal([clientSignal, timeout.signal]);
  let inputTokens = 0;
  let outputTokens = 0;
  let cost = 0;
  let text = '';
  let firstTokenAt: number | null = null;
  let used: ModelSpec | null = null;
  let incomplete = false;
  let stopped = false;

  const promptChars = context.promptChars + turn.system.length;
  // Spending across fallbacks and the repair pass stays inside the per-turn ceiling.
  const fits = (spec: ModelSpec, chars: number) => cost + worstCaseCostUsd(spec, chars, turn.maxTokens, deps.rateCard) <= deps.maxTurnCostUsd;
  // Only provisions in force today count as verified, matching the sources offered in the prompt.
  const verifyRows = eligibleSections(deps.rows, deps.today);
  const check = (t: string) => checkAnswerCitations(t, verifyRows, deps.authorityCitations, context.sources.length);

  const authorize = async (silent = false): Promise<boolean> => {
    let decision: BudgetDecision;
    try { decision = await deps.authorizeModelCall(); } catch { decision = { allowed: false, reason: 'counter_unavailable' }; }
    if (decision.allowed === true) return true;
    if (decision.allowed !== false || silent) return false;
    emit({ type: 'error', code: `BUDGET_${decision.reason.toUpperCase()}`, message: BUDGET_MESSAGES[decision.reason], retryable: decision.reason === 'counter_unavailable' });
    return false;
  };

  try {
    for (const spec of turn.candidates) {
      const model = deps.modelFor(spec);
      if (!model || !fits(spec, promptChars)) continue;
      if (!(await authorize())) return;
      emit({ type: 'meta', session_id: sessionId, persistence: store ? 'server' : 'ephemeral', route: { domain: route.domain, tier: route.tier, provider: spec.provider, model: spec.model, high_consequence: route.highConsequence } });
      let emitted = '';
      try {
        const result = await model({
          system: turn.system,
          messages: context.messages,
          maxTokens: turn.maxTokens,
          signal,
          onDelta: (t) => {
            if (firstTokenAt === null) firstTokenAt = now();
            emitted += t;
            if (!route.verify) emit({ type: 'delta', text: t });
          },
        });
        inputTokens += result.inputTokens;
        outputTokens += result.outputTokens;
        cost += costUsd(spec, result.inputTokens, result.outputTokens, deps.rateCard);
        text = result.text;
        incomplete = !result.complete;
        used = spec;
        break;
      } catch (e) {
        // The provider may have billed for a partial answer; count it at the conservative estimate.
        if (emitted) {
          const estimatedOut = estimateTokens(emitted.length);
          outputTokens += estimatedOut;
          cost += costUsd(spec, estimateTokens(promptChars), estimatedOut, deps.rateCard);
        }
        if (signal.aborted) {
          text = emitted;
          used = spec;
          stopped = Boolean(clientSignal?.aborted);
          incomplete = true;
          break;
        }
        // Mid-stream failure: tell the client to discard the partial text, then try the next provider.
        if (emitted && !route.verify) emit({ type: 'reset' });
        if (!(e instanceof ProviderError)) console.error('NAVIGATOR_MODEL_ERROR', e instanceof Error ? e.name : 'unknown');
        continue;
      }
    }
    if (!used) {
      emit({ type: 'error', code: 'MODEL_UNAVAILABLE', message: 'The assistant could not reach a model just now. Please try again in a moment. Nothing was charged.', retryable: true });
      return;
    }
    if (!text.trim() && !stopped) {
      emit({ type: 'error', code: 'EMPTY_ANSWER', message: 'The assistant returned no answer. Please try again.', retryable: true });
      return;
    }

    // Never publish or store unfinished legal or case text, even on interruption.
    let report: CitationReport | null = null;
    if (route.verify && (incomplete || stopped)) {
      text = stopped ? 'This answer stopped before I could check it.' : 'The answer was interrupted before I could check it. Please try again.';
      emit({ type: 'verification', status: 'no_citations', unverified: [], text });
    } else if (route.verify && text.trim()) {
      report = check(text);
      if (needsRepair(report) && !stopped) {
        const original = report.unverified.concat(report.unknownLabels);
        let repaired: string | null = null;
        const repairInstruction = REPAIR_INSTRUCTION(original);
        if (fits(used, promptChars + text.length + repairInstruction.length) && (await authorize())) {
          try {
            const model = deps.modelFor(used);
            const result = model ? await model({
              system: turn.system,
              messages: [...context.messages, { role: 'assistant', content: text }, { role: 'user', content: repairInstruction }],
              maxTokens: turn.maxTokens,
              signal,
            }) : null;
            if (result) {
              inputTokens += result.inputTokens;
              outputTokens += result.outputTokens;
              cost += costUsd(used, result.inputTokens, result.outputTokens, deps.rateCard);
              if (result.complete && result.text.trim()) repaired = result.text;
            }
          } catch { repaired = null; }
        }
        let status: 'revised' | 'references_removed' = 'revised';
        const repairedReport = repaired ? check(repaired) : null;
        if (repaired && repairedReport && !needsRepair(repairedReport) && (!route.highConsequence || repairedReport.verified.length || repairedReport.usedLabels.length)) {
          text = repaired;
          report = repairedReport;
        } else {
          // Removing a citation does not make the claim beside it safe to display.
          text = NO_VERIFIED_ANSWER;
          status = 'references_removed';
          report = null;
        }
        emit({ type: 'verification', status, unverified: original, text });
      } else {
        const verified = Boolean(report.verified.length || report.usedLabels.length);
        if (!verified && route.highConsequence) text = NO_VERIFIED_ANSWER;
        emit({ type: 'verification', status: verified ? 'verified' : 'no_citations', unverified: [], text });
      }
    }
    const usedLabels = new Set(report?.usedLabels ?? []);
    if (context.sources.length) emit({ type: 'sources', sources: context.sources.map((s) => ({ ...s, used: usedLabels.has(s.label) })) });

    // Memory: structured notes from what the parent said, validated against their words; optional, never blocks the answer.
    if (deps.memory && !request.regenerate) {
      let understanding = understandMessage(request.message, { voice: request.voice });
      const worthReading = !understanding.blocked && understanding.clauses.some((c) => c.act === 'statement' || c.act === 'question');
      if (deps.semanticMemory && worthReading && !stopped) {
        const spec = candidatesFor('fast', deps.catalog, deps.availableProviders)[0];
        const model = spec ? deps.modelFor(spec) : null;
        const prompt = extractionPrompt(understanding.clauses, request.voice);
        const chars = prompt.length + EXTRACTION_SYSTEM.length;
        if (spec && model && cost + worstCaseCostUsd(spec, chars, MEMORY_EXTRACTION_TOKENS, deps.rateCard) <= deps.maxTurnCostUsd && (await authorize(true))) {
          try {
            const result = await model({ system: EXTRACTION_SYSTEM, messages: [{ role: 'user', content: prompt }], maxTokens: MEMORY_EXTRACTION_TOKENS, signal: timeout.signal });
            inputTokens += result.inputTokens;
            outputTokens += result.outputTokens;
            cost += costUsd(spec, result.inputTokens, result.outputTokens, deps.rateCard);
            const validated = result.complete ? validateModelCandidates(result.text, request.message, understanding.clauses, { voice: request.voice }) : null;
            if (validated) understanding = { ...understanding, candidates: validated };
          } catch { /* the offline reading stands */ }
        }
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const all = await deps.memory.list(auth.uid, request.caseId, { includeHistory: true });
          // An edited message replaces what it said: retract exactly what the old wording created.
          const retract = turn.replacedUserText !== null ? retractForMessages(all, turn.supersede) : [];
          const result = reconcile(previewOps(all, retract), understanding, { sessionId, messageId: userMessageId, caseSnapshot: turn.caseSnapshot, newId: deps.newMemoryId });
          const ops = [...retract, ...result.ops];
          if (ops.length) await deps.memory.apply(auth.uid, request.caseId, ops);
          if (result.saved.length || result.forgotten.length) {
            emit({
              type: 'memory',
              saved: result.saved.map((m) => ({ id: m.id, category: m.category, content: m.content, assertion: m.assertion, verification: m.verification })),
              forgotten: result.forgotten.map((m) => m.content),
            });
          }
          break;
        } catch (e) {
          if (!(e instanceof MemoryConflictError)) break;
        }
      }
    }

    let saved = false;
    if (store && sessionId) {
      try {
        await store.appendMessage({
          sessionId,
          userId: auth.uid,
          role: 'assistant',
          mode: `navigator:${route.domain}`,
          content: savedAssistantContent({
            text,
            route: { domain: route.domain, tier: route.tier, provider: used.provider, model: used.model },
            sources: context.sources.filter((s) => usedLabels.has(s.label)),
            incomplete,
          }),
          promptInjectionDetected: injection,
        });
        if (turn.supersede.length) await store.markSuperseded(sessionId, auth.uid, turn.supersede);
        await store.touchSession?.(sessionId, auth.uid).catch(() => undefined);
        await store.recordUsage({ userId: auth.uid, sessionId, feature: `navigator:${route.domain}:${route.tier}:${used.provider}`, inputTokens, outputTokens });
        saved = true;
      } catch {
        saved = false;
      }
    }
    emit({
      type: 'done',
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
      cost_usd: Math.round(cost * 1e6) / 1e6,
      latency_ms: now() - turn.startedAt,
      first_token_ms: firstTokenAt === null ? null : firstTokenAt - turn.startedAt,
      incomplete,
      stopped,
      saved,
    });
  } finally {
    clearTimeout(timer);
    cleanup();
  }
}
