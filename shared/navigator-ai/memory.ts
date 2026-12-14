/**
 * Structured case memory the parent can see, confirm, correct and delete.
 *
 * Each record is one proposition taken from the parent's own words, with who it is attributed to, how sure the system
 * is, how far it is verified, the message it came from, supporting documents, and its place in a correction chain.
 * Records are never overwritten: a correction or edit inserts a new version and marks the old one superseded, so the
 * history stays reviewable. Every write goes through MemoryStore.apply, which applies a batch atomically and rejects
 * stale versions (concurrent updates). Nothing here infers traits, moods or credibility of any person.
 */
import { tokenize } from '../legal-intelligence/retrieval';

export const MEMORY_CATEGORIES = [
  'court_date', 'deadline', 'court_order', 'custody_access', 'protection_finding', 'legal_obligation', 'safety_restriction',
  'person', 'child', 'event', 'document', 'preference', 'goal', 'fact',
] as const;
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

/** Legally consequential categories: stricter confirmation, never presented as verified without a document. */
export const CONSEQUENTIAL_CATEGORIES: ReadonlySet<MemoryCategory> = new Set([
  'court_date', 'deadline', 'court_order', 'custody_access', 'protection_finding', 'legal_obligation', 'safety_restriction',
]);

/** What kind of statement the record is. */
export const MEMORY_ASSERTIONS = ['stated', 'belief', 'allegation', 'disputed', 'question'] as const;
export type MemoryAssertion = (typeof MEMORY_ASSERTIONS)[number];

export const MEMORY_VERIFICATIONS = ['user_reported', 'needs_confirmation', 'user_confirmed', 'document_supported'] as const;
export type MemoryVerification = (typeof MEMORY_VERIFICATIONS)[number];

export type MemoryStatus = 'active' | 'superseded' | 'retracted';
export type MemorySource = 'user_stated' | 'user_edited';

export interface MemoryItem {
  readonly id: string;
  readonly userId: string;
  readonly caseId: string | null;
  readonly category: MemoryCategory;
  /** The proposition in plain words, e.g. "Next court date: January 15, 2027". */
  readonly content: string;
  /** Single-valued subject this record fills (e.g. "court_date:next", "person:lawyer"); null for open-ended notes. */
  readonly slot: string | null;
  /** Normalized value used to compare records in the same slot (ISO date, lower-cased name). */
  readonly value: string | null;
  readonly assertion: MemoryAssertion;
  /** Who the claim comes from when it is not the parent's own statement, e.g. "the worker". */
  readonly attributedTo: string | null;
  /** 0..1: how sure the system is that it understood what the parent meant. Not a measure of truth. */
  readonly confidence: number;
  readonly verification: MemoryVerification;
  readonly status: MemoryStatus;
  readonly source: MemorySource;
  /** The parent's exact words this record came from (provenance). */
  readonly sourceQuote: string | null;
  readonly sourceSessionId: string | null;
  readonly sourceMessageId: string | null;
  readonly supportingDocumentIds: readonly string[];
  readonly supersedes: string | null;
  readonly supersededBy: string | null;
  /** Active records that disagree with this one; the assistant asks which is right before relying on either. */
  readonly conflictsWith: readonly string[];
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type NewMemory = Omit<MemoryItem, 'userId' | 'caseId' | 'status' | 'supersededBy' | 'version' | 'createdAt' | 'updatedAt'>;

export type MemoryPatch = Partial<Pick<MemoryItem, 'verification' | 'confidence' | 'conflictsWith' | 'supportingDocumentIds' | 'assertion'>>;

/** One step of an atomic batch. Every step on an existing record names the version it was computed from. */
export type MemoryOp =
  | { op: 'insert'; record: NewMemory }
  | { op: 'supersede'; id: string; version: number; by: string }
  | { op: 'retract'; id: string; version: number }
  | { op: 'restore'; id: string; version: number }
  | { op: 'patch'; id: string; version: number; set: MemoryPatch };

/** A record changed since it was read (stale version, or a concurrent writer won). Re-read and retry. */
export class MemoryConflictError extends Error {
  constructor() { super('MEMORY_CONFLICT'); }
}
/** The batch would leave more than MAX_MEMORY_ITEMS active notes in this scope. Retrying does not help. */
export class MemoryFullError extends Error {
  constructor() { super('MEMORY_FULL'); }
}
/** The batch or id is malformed (bad UUID, invalid field). */
export class MemoryInvalidError extends Error {
  constructor(reason = 'MEMORY_INVALID') { super(reason); }
}
/** A source conversation, source message or linked version is not the caller's, or not in this case. */
export class MemoryOwnershipError extends Error {
  constructor() { super('MEMORY_NOT_OWNED'); }
}
/** The store could not be reached, or is missing a required function. */
export class MemoryUnavailableError extends Error {
  constructor() { super('MEMORY_UNAVAILABLE'); }
}

export interface MemoryStore {
  /** Active records for this owner and case (or general notes when caseId is null); with history, every version. */
  list(userId: string, caseId: string | null, options?: { includeHistory?: boolean }): Promise<MemoryItem[]>;
  /** Applies every op or none. Throws MemoryConflictError when a record changed since it was read. */
  apply(userId: string, caseId: string | null, ops: readonly MemoryOp[]): Promise<MemoryItem[]>;
  /** Deletes a record and every version in its correction chain, quotes included. Returns how many versions were deleted (0: not the caller's). */
  remove(userId: string, id: string): Promise<number>;
  /** Deletes every version of every note in this scope, whether active or not. Returns how many were deleted. */
  removeAll(userId: string, caseId: string | null): Promise<number>;
}

export const MAX_MEMORY_CHARS = 400;
export const MAX_MEMORY_ITEMS = 200;
export const MAX_QUOTE_CHARS = 400;

export function normalizeMemoryContent(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.replace(/\s+/g, ' ').trim();
  if (s.length < 3 || s.length > MAX_MEMORY_CHARS) return null;
  return s;
}

const isOneOf = <T extends string>(list: readonly T[]) => (v: unknown): v is T => typeof v === 'string' && (list as readonly string[]).includes(v);
export const isMemoryCategory = isOneOf(MEMORY_CATEGORIES);
export const isMemoryAssertion = isOneOf(MEMORY_ASSERTIONS);
export const isMemoryVerification = isOneOf(MEMORY_VERIFICATIONS);

export const isConsequential = (item: Pick<MemoryItem, 'category'>) => CONSEQUENTIAL_CATEGORIES.has(item.category);

/**
 * Conflicts of active records point only at records that are still active, so deleting or correcting one clears the
 * warning. Retired records keep theirs: restoring one after an edit brings its open question back with it.
 */
export function withLiveConflicts(items: readonly MemoryItem[]): MemoryItem[] {
  const active = new Set(items.filter((i) => i.status === 'active').map((i) => i.id));
  return items.map((i) => {
    if (i.status !== 'active') return i;
    const live = i.conflictsWith.filter((id) => active.has(id) && id !== i.id);
    return live.length === i.conflictsWith.length ? i : { ...i, conflictsWith: live };
  });
}

/** Every version linked to this record through supersedes / supersededBy. */
export function correctionChain(items: readonly MemoryItem[], id: string): string[] {
  const byId = new Map(items.map((i) => [i.id, i]));
  const out = new Set<string>();
  const queue = [id];
  while (queue.length) {
    const cur = byId.get(queue.pop()!);
    if (!cur || out.has(cur.id)) continue;
    out.add(cur.id);
    if (cur.supersedes) queue.push(cur.supersedes);
    if (cur.supersededBy) queue.push(cur.supersededBy);
    for (const other of items) if (other.supersedes === cur.id || other.supersededBy === cur.id) queue.push(other.id);
  }
  return [...out];
}

/** Picks the active records most relevant to this turn. Conflicts and consequential records are kept first. */
export function selectMemories(items: readonly MemoryItem[], query: string, limit = 12): MemoryItem[] {
  const q = new Set(tokenize(query));
  const scored = items.filter((i) => i.status === 'active').map((item, index, all) => {
    const overlap = tokenize(item.content).filter((t) => q.has(t)).length;
    const pinned = (item.conflictsWith.length ? 3 : 0) + (isConsequential(item) ? 1.5 : 0) + (item.category === 'preference' || item.category === 'goal' ? 1 : 0);
    const recency = index / Math.max(1, all.length);
    return { item, score: overlap * 2 + pinned + recency * 0.5 };
  });
  return scored.sort((a, b) => b.score - a.score).slice(0, limit).map((s) => s.item);
}

const ASSERTION_LABEL: Record<MemoryAssertion, string> = {
  stated: 'parent said',
  belief: 'parent believes, not certain',
  allegation: 'allegation',
  disputed: 'allegation the parent disputes',
  question: 'open question, not a fact',
};

const VERIFICATION_LABEL: Record<MemoryVerification, string> = {
  user_reported: 'not verified against documents',
  needs_confirmation: 'needs confirmation',
  user_confirmed: 'parent confirmed, not verified against documents',
  document_supported: 'matches the parent\'s case documents',
};

/** One prompt line per record, stating plainly how far it can be relied on. */
export function describeMemory(item: MemoryItem, all: readonly MemoryItem[]): string {
  const who = item.attributedTo && (item.assertion === 'allegation' || item.assertion === 'disputed') ? ` by ${item.attributedTo}` : '';
  const parts = [`${ASSERTION_LABEL[item.assertion]}${who}`, VERIFICATION_LABEL[item.verification]];
  if (isConsequential(item)) parts.push('legally significant');
  let line = `[${parts.join('; ')}] ${item.content}`;
  if (item.conflictsWith.length) {
    const linked = all.filter((o) => item.conflictsWith.includes(o.id));
    const pendingChange = item.category === 'court_date' || linked.some((o) => o.category === 'court_date');
    line += pendingChange
      ? ` — NEEDS CONFIRMATION: a change to this court date is waiting for the parent to confirm (${linked.map((o) => `"${o.content}"`).join(', ')}). Say it needs confirmation if you mention it, and do not rely on either version.`
      : ` — CONFLICTS with ${linked.map((o) => `"${o.content}"`).join(', ')}. Ask which is right before relying on either.`;
  }
  return line;
}

export const newMemoryId = (): string => crypto.randomUUID();

/** In-memory store with the same atomic, versioned semantics as the database function. For tests and offline evals. */
export function createInMemoryMemoryStore(now: () => string = () => new Date().toISOString()): MemoryStore & { all(): MemoryItem[] } {
  let items: MemoryItem[] = [];
  let tail: Promise<unknown> = Promise.resolve();
  const owned = (userId: string, caseId: string | null) => (i: MemoryItem) => i.userId === userId && i.caseId === caseId;
  const serialize = <T>(work: () => T): Promise<T> => {
    const next = tail.then(work);
    tail = next.catch(() => undefined);
    return next;
  };
  return {
    all: () => [...items],
    async list(userId, caseId, options) {
      const mine = items.filter(owned(userId, caseId));
      return withLiveConflicts(options?.includeHistory ? mine : mine.filter((i) => i.status === 'active'))
        .filter((i) => options?.includeHistory || i.status === 'active');
    },
    apply(userId, caseId, ops) {
      return serialize(() => {
        const draft = items.map((i) => ({ ...i }));
        const touched: string[] = [];
        const t = now();
        const target = (id: string, version: number) => {
          const idx = draft.findIndex((i) => i.id === id && i.userId === userId && i.caseId === caseId);
          if (idx < 0 || draft[idx].version !== version) throw new MemoryConflictError();
          return idx;
        };
        for (const op of ops) {
          if (op.op === 'insert') {
            if (draft.some((i) => i.id === op.record.id)) throw new MemoryConflictError();
            draft.push({ ...op.record, userId, caseId, status: 'active', supersededBy: null, version: 1, createdAt: t, updatedAt: t });
            touched.push(op.record.id);
            continue;
          }
          const idx = target(op.id, op.version);
          const cur = draft[idx];
          const next: MemoryItem =
            op.op === 'supersede' ? { ...cur, status: 'superseded', supersededBy: op.by }
            : op.op === 'retract' ? { ...cur, status: 'retracted' }
            : op.op === 'restore' ? { ...cur, status: 'active', supersededBy: null }
            : { ...cur, ...op.set };
          draft[idx] = { ...next, version: cur.version + 1, updatedAt: t };
          touched.push(op.id);
        }
        // A version may only supersede, or be superseded by, a version of the same owner and case.
        const inScope = (id: string) => draft.some((i) => i.id === id && i.userId === userId && i.caseId === caseId);
        for (const op of ops) {
          if (op.op === 'insert' && op.record.supersedes && !inScope(op.record.supersedes)) throw new MemoryOwnershipError();
          if (op.op === 'supersede' && !inScope(op.by)) throw new MemoryOwnershipError();
        }
        if (draft.filter((i) => i.userId === userId && i.caseId === caseId && i.status === 'active').length > MAX_MEMORY_ITEMS) throw new MemoryFullError();
        items = draft;
        return touched.map((id) => items.find((i) => i.id === id)!).filter(Boolean);
      });
    },
    remove(userId, id) {
      return serialize(() => {
        const note = items.find((i) => i.id === id && i.userId === userId);
        if (!note) return 0;
        const chain = new Set(correctionChain(items.filter(owned(userId, note.caseId)), id));
        const before = items.length;
        items = items.filter((i) => !(i.userId === userId && chain.has(i.id)));
        return before - items.length;
      });
    },
    removeAll(userId, caseId) {
      return serialize(() => {
        const before = items.length;
        items = items.filter((i) => !owned(userId, caseId)(i));
        return before - items.length;
      });
    },
  };
}
