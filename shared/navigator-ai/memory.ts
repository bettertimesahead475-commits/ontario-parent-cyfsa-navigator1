/**
 * Case-specific memory the parent can see, correct and delete.
 * Only what the parent states explicitly is saved automatically. Nothing the assistant infers about a person is stored.
 */
import { tokenize } from '../legal-intelligence/retrieval';

export const MEMORY_KINDS = ['fact', 'date', 'person', 'preference', 'issue', 'document', 'goal'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export interface MemoryItem {
  readonly id: string;
  readonly userId: string;
  readonly caseId: string | null;
  readonly kind: MemoryKind;
  readonly content: string;
  readonly source: 'user_stated' | 'user_edited';
  /** Conversation the note was first saved from, when known. */
  readonly sourceSessionId?: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MemoryStore {
  list(userId: string, caseId: string | null): Promise<MemoryItem[]>;
  add(input: { userId: string; caseId: string | null; kind: MemoryKind; content: string; sourceSessionId: string | null }): Promise<MemoryItem>;
  update(userId: string, id: string, patch: { content?: string; kind?: MemoryKind }): Promise<MemoryItem | null>;
  remove(userId: string, id: string): Promise<boolean>;
  removeAll(userId: string, caseId: string | null): Promise<number>;
}

export const MAX_MEMORY_CHARS = 400;
export const MAX_MEMORY_ITEMS = 200;

export function normalizeMemoryContent(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.replace(/\s+/g, ' ').trim();
  if (s.length < 3 || s.length > MAX_MEMORY_CHARS) return null;
  return s;
}

export function isMemoryKind(v: unknown): v is MemoryKind {
  return typeof v === 'string' && (MEMORY_KINDS as readonly string[]).includes(v);
}

const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DATE = `(?:\\d{4}-\\d{2}-\\d{2}|${MONTH}\\.? \\d{1,2}(?:st|nd|rd|th)?(?:,? \\d{4})?|\\d{1,2} ${MONTH}(?:,? \\d{4})?)`;

const PATTERNS: ReadonlyArray<{ kind: MemoryKind; re: RegExp; take: (m: RegExpMatchArray) => string }> = [
  { kind: 'fact', re: /\b(?:please )?remember(?: that)? (.{3,300}?)(?:[.!?]|$)/i, take: (m) => m[1] },
  { kind: 'date', re: new RegExp(`\\b((?:my |our |the )?(?:next )?(?:court date|hearing|case conference|settlement conference|trial|motion|meeting with (?:the )?(?:worker|society|cas))\\b[^.?!]{0,40}?\\b(?:is|was|on|for)\\b[^.?!]{0,20}?${DATE})`, 'i'), take: (m) => m[1] },
  { kind: 'person', re: /\b([Mm]y (?:lawyer|duty counsel|worker|caseworker|case worker|ocl lawyer|children's lawyer)(?: is|'s name is) [A-Z][\w'-]+(?: [A-Z][\w'-]+)?)/, take: (m) => m[1] },
  { kind: 'preference', re: /\b(i (?:prefer|would rather|want you to) [^.?!]{3,160})/i, take: (m) => m[1] },
  { kind: 'goal', re: /\b(my goal is [^.?!]{3,200})/i, take: (m) => m[1] },
];

const NEGATED = /\b(?:don[’']?t|do not|never|no need to|not|stop)\s+(?:please\s+)?(?:remember|save|store|note)\b|\bforget\b/i;

const POLITE_REQUEST = /^(?:(?:also|and|so|ok(?:ay)?|please|one more thing)[,:]?\s+){0,3}(?:can|could|would|will) you (?:please )?remember that\b/i;
const MONTH_ABBREVIATION = /\b(?:jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\.$/i;

/** Splits on sentence ends, keeping "Mar. 14" and "14 Mar. or 21 Mar.?" together: after an abbreviation, only a capital starts a new sentence. */
function splitSentences(text: string): string[] {
  const out: string[] = [];
  for (const part of text.match(/[^.!?\n]+[.!?]*/g) ?? []) {
    const piece = part.trim();
    if (!piece) continue;
    if (out.length && MONTH_ABBREVIATION.test(out[out.length - 1]) && !/^[A-Z]/.test(piece)) out[out.length - 1] += ` ${piece}`;
    else out.push(piece);
  }
  return out;
}

/** Explicit statements worth remembering. Returns at most three candidates per message, never inferred traits. */
export function extractExplicitMemories(userText: string): Array<{ kind: MemoryKind; content: string }> {
  const out: Array<{ kind: MemoryKind; content: string }> = [];
  // Questions and refusals are not statements: "Is my hearing on March 14?" and "Don't remember that…" save nothing.
  const statements = splitSentences(userText)
    .filter((s) => (!s.endsWith('?') || POLITE_REQUEST.test(s)) && !NEGATED.test(s));
  for (const p of PATTERNS) {
    let m: RegExpMatchArray | null = null;
    for (const s of statements) if ((m = s.match(p.re))) break;
    if (!m) continue;
    const content = normalizeMemoryContent(p.take(m));
    if (content && !out.some((o) => o.content.toLowerCase() === content.toLowerCase())) out.push({ kind: p.kind, content });
    if (out.length >= 3) break;
  }
  return out;
}

/** Picks the remembered items most relevant to this turn. Dates and preferences are always kept when space allows. */
export function selectMemories(items: readonly MemoryItem[], query: string, limit = 12): MemoryItem[] {
  const q = new Set(tokenize(query));
  const scored = items.map((item, index) => {
    const overlap = tokenize(item.content).filter((t) => q.has(t)).length;
    const pinned = item.kind === 'date' || item.kind === 'preference' || item.kind === 'goal' ? 1.5 : 0;
    const recency = index / Math.max(1, items.length);
    return { item, score: overlap * 2 + pinned + recency * 0.5 };
  });
  return scored.sort((a, b) => b.score - a.score).slice(0, limit).map((s) => s.item);
}

/** In-memory store for tests and the offline evaluation harness. */
export function createInMemoryMemoryStore(now: () => string = () => new Date().toISOString()): MemoryStore & { all(): MemoryItem[] } {
  const items: MemoryItem[] = [];
  let seq = 0;
  return {
    all: () => [...items],
    async list(userId, caseId) {
      return items.filter((i) => i.userId === userId && i.caseId === caseId);
    },
    async add({ userId, caseId, kind, content, sourceSessionId }) {
      const existing = items.find((i) => i.userId === userId && i.caseId === caseId && i.content.toLowerCase() === content.toLowerCase());
      if (existing) return existing;
      const t = now();
      const item: MemoryItem = { id: `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`, userId, caseId, kind, content, source: 'user_stated', sourceSessionId, createdAt: t, updatedAt: t };
      items.push(item);
      return item;
    },
    async update(userId, id, patch) {
      const idx = items.findIndex((i) => i.id === id && i.userId === userId);
      if (idx < 0) return null;
      items[idx] = { ...items[idx], ...patch, source: 'user_edited', updatedAt: now() };
      return items[idx];
    },
    async remove(userId, id) {
      const idx = items.findIndex((i) => i.id === id && i.userId === userId);
      if (idx < 0) return false;
      items.splice(idx, 1);
      return true;
    },
    async removeAll(userId, caseId) {
      let n = 0;
      for (let i = items.length - 1; i >= 0; i--) if (items[i].userId === userId && items[i].caseId === caseId) { items.splice(i, 1); n++; }
      return n;
    },
  };
}
