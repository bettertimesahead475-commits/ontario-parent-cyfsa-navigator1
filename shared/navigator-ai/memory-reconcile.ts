/**
 * Reconciliation: turns validated candidates into one atomic batch of memory operations against what is already
 * remembered. Corrections supersede (the old version is kept as history), duplicates confirm, a new value for a
 * legally consequential subject that the parent did not present as a correction is kept beside the old one as a
 * conflict, and the assistant is told to ask which is right. Edits retract exactly the records their old message
 * created and restore what those records had replaced.
 */
import type { CaseSnapshot } from '../legal-intelligence/chat-service';
import { tokenize } from '../legal-intelligence/retrieval';
import {
  CONSEQUENTIAL_CATEGORIES, MAX_MEMORY_ITEMS, newMemoryId, normalizeMemoryContent,
  type MemoryCategory, type MemoryItem, type MemoryOp, type NewMemory,
} from './memory';
import { datesIn, sameDate, type MemoryCandidate, type Understanding } from './memory-understanding';

export interface ReconcileContext {
  sessionId: string | null;
  messageId: string | null;
  caseSnapshot?: CaseSnapshot | null;
  newId?: () => string;
}

export interface ReconcileResult {
  ops: MemoryOp[];
  saved: NewMemory[];
  /** Notes for the assistant: conflicts or uncertain consequential details to check with the parent. */
  clarify: string[];
  forgotten: MemoryItem[];
}

const norm = (s: string) => s.toLowerCase().replace(/[’]/g, "'").replace(/\s+/g, ' ').trim();
const labelOf = (item: Pick<MemoryItem, 'content'>) => (item.content.includes(':') ? item.content.slice(0, item.content.indexOf(':')) : item.content);

function sameValue(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  return sameDate(a, b) || norm(a) === norm(b);
}

function overlap(a: string, b: string): number {
  const ta = new Set(tokenize(a));
  const tb = tokenize(b);
  if (!ta.size || !tb.length) return 0;
  return tb.filter((t) => ta.has(t)).length / Math.max(ta.size, new Set(tb).size);
}

/** Case documents that independently state the same date or name. Only the parent's own case is ever passed in. */
export function documentSupport(c: Pick<MemoryCandidate, 'value' | 'content' | 'slot' | 'category'>, snapshot: CaseSnapshot | null | undefined): string[] {
  if (!snapshot || !c.value) return [];
  const isDate = /^(?:\d{4}|-)-?\d{2}-\d{2}$/.test(c.value) || /^--\d{2}-\d{2}$/.test(c.value);
  const out = new Set<string>();
  const mentions = (text: string | null | undefined) => {
    if (!text) return false;
    return isDate ? datesIn(text).some((d) => sameDate(d.value, c.value)) : c.value!.length >= 4 && norm(text).includes(norm(c.value!));
  };
  for (const f of snapshot.analyzerFindings) {
    if ((isDate && sameDate(f.eventDate, c.value)) || mentions(f.quote) || mentions(f.summary)) out.add(f.documentId ?? snapshot.id);
  }
  if (!out.size && mentions(snapshot.documentText)) out.add(snapshot.id);
  return [...out].slice(0, 5);
}

function recordFrom(c: MemoryCandidate, ctx: ReconcileContext, extra: Partial<NewMemory> = {}): NewMemory {
  const support = c.assertion === 'stated' || c.assertion === 'belief' ? documentSupport(c, ctx.caseSnapshot) : [];
  return {
    id: (ctx.newId ?? newMemoryId)(),
    category: c.category,
    content: normalizeMemoryContent(c.content) ?? c.content.slice(0, 400),
    slot: c.slot,
    value: c.value,
    assertion: c.assertion,
    attributedTo: c.attributedTo,
    confidence: support.length ? Math.max(c.confidence, 0.9) : c.confidence,
    verification: support.length ? 'document_supported' : c.needsConfirmation ? 'needs_confirmation' : 'user_reported',
    source: 'user_stated',
    sourceQuote: c.quote,
    sourceSessionId: ctx.sessionId,
    sourceMessageId: ctx.messageId,
    supportingDocumentIds: support,
    supersedes: null,
    conflictsWith: [],
    ...extra,
  };
}

const isDateSlot = (slot: string | null) => Boolean(slot && /^(?:court_date|deadline):/.test(slot));

/** Resolves "Actually it's the 22nd, not the 15th" to the remembered date it corrects. */
function resolveContextual(c: MemoryCandidate, active: readonly MemoryItem[], sessionId: string | null): MemoryCandidate | null {
  const dated = active.filter((i) => isDateSlot(i.slot) && (i.assertion === 'stated' || i.assertion === 'belief'));
  const target = (c.replaces ? dated.find((i) => sameDate(i.value, c.replaces)) : undefined)
    ?? [...dated].filter((i) => i.sourceSessionId === sessionId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  if (!target) return null;
  return { ...c, category: target.category, slot: target.slot, content: `${labelOf(target)}: ${c.content}`, contextual: null, correction: true, replaces: c.replaces ?? target.value };
}

export function reconcile(existing: readonly MemoryItem[], understanding: Understanding, ctx: ReconcileContext): ReconcileResult {
  const active = existing.filter((i) => i.status === 'active');
  const ops: MemoryOp[] = [];
  const saved: NewMemory[] = [];
  const clarify: string[] = [];
  const forgotten: MemoryItem[] = [];
  const retired = new Set<string>();
  const patches = new Map<string, Extract<MemoryOp, { op: 'patch' }>>();
  const patch = (item: MemoryItem, set: Extract<MemoryOp, { op: 'patch' }>['set']) => {
    const cur = patches.get(item.id);
    if (cur) cur.set = { ...cur.set, ...set };
    else { const p = { op: 'patch' as const, id: item.id, version: item.version, set }; patches.set(item.id, p); ops.push(p); }
  };
  const retire = (item: MemoryItem, op: 'supersede' | 'retract', by?: string) => {
    if (retired.has(item.id)) return;
    retired.add(item.id);
    const p = patches.get(item.id);
    if (p) { ops.splice(ops.indexOf(p), 1); patches.delete(item.id); }
    ops.push(op === 'supersede' ? { op, id: item.id, version: item.version, by: by! } : { op, id: item.id, version: item.version });
  };
  const live = () => active.filter((i) => !retired.has(i.id));

  for (const phrase of understanding.forget) {
    for (const item of live()) {
      if (overlap(phrase, item.content) >= 0.5 || (item.value && norm(phrase).includes(norm(item.value)))) {
        retire(item, 'retract');
        forgotten.push(item);
      }
    }
  }

  let room = MAX_MEMORY_ITEMS - active.length;
  for (const raw of understanding.candidates) {
    const c = raw.contextual ? resolveContextual(raw, live(), ctx.sessionId) : raw;
    if (!c) continue;
    const consequential = CONSEQUENTIAL_CATEGORIES.has(c.category);
    const current = live();

    if (c.assertion === 'question') {
      const known = current.some((i) => i.category === c.category && sameValue(i.value, c.value));
      if (!known && room > 0) { const r = recordFrom(c, ctx); ops.push({ op: 'insert', record: r }); saved.push(r); room--; }
      continue;
    }

    const duplicate = current.find((i) => i.assertion !== 'question' && ((c.slot && i.slot === c.slot && sameValue(i.value, c.value)) || norm(i.content) === norm(c.content)));
    if (duplicate) {
      // Saying it again settles a detail that was waiting for confirmation (but not one heard only by voice again).
      const support = documentSupport(c, ctx.caseSnapshot);
      if (support.length && duplicate.verification !== 'document_supported') patch(duplicate, { verification: 'document_supported', supportingDocumentIds: support, confidence: Math.max(duplicate.confidence, 0.9) });
      else if (duplicate.verification === 'needs_confirmation' && !c.needsConfirmation) patch(duplicate, { verification: 'user_confirmed', confidence: Math.max(duplicate.confidence, c.confidence) });
      continue;
    }
    if (room <= 0) continue;

    const record = recordFrom(c, ctx);
    const sameSlot = c.slot ? current.filter((i) => i.slot === c.slot && i.assertion !== 'question') : [];
    const answeredQuestions = current.filter((i) => i.assertion === 'question' && i.category === c.category && sameValue(i.value, c.value));
    const corrected = c.correction || sameSlot.some((i) => sameValue(i.value, c.replaces));

    if (sameSlot.length && consequential && !corrected) {
      const withConflict = { ...record, verification: record.verification === 'document_supported' ? record.verification : 'needs_confirmation' as const, conflictsWith: sameSlot.map((i) => i.id) };
      ops.push({ op: 'insert', record: withConflict });
      saved.push(withConflict);
      for (const old of sameSlot) patch(old, { conflictsWith: [...new Set([...old.conflictsWith, withConflict.id])] });
      clarify.push(`The parent just said "${withConflict.content}", but an earlier note says ${sameSlot.map((i) => `"${i.content}"`).join(' and ')}. Ask which is correct before relying on either.`);
    } else {
      const replaced = sameSlot[0] ?? null;
      const next = replaced ? { ...record, supersedes: replaced.id } : record;
      ops.push({ op: 'insert', record: next });
      saved.push(next);
      for (const old of sameSlot) retire(old, 'supersede', next.id);
      if (consequential && next.verification === 'needs_confirmation') clarify.push(`The parent's detail "${next.content}" is uncertain${c.quote ? ` (their words: "${c.quote}")` : ''}. Before relying on it, briefly confirm it with them.`);
    }
    for (const q of answeredQuestions) retire(q, 'supersede', record.id);
    room--;
  }
  return { ops, saved, clarify, forgotten };
}

/** Retracts what the replaced message created and restores what those records had superseded. */
export function retractForMessages(all: readonly MemoryItem[], messageIds: readonly string[]): MemoryOp[] {
  const ids = new Set(messageIds);
  const ops: MemoryOp[] = [];
  for (const item of all) {
    if (item.status !== 'active' || !item.sourceMessageId || !ids.has(item.sourceMessageId) || item.source !== 'user_stated') continue;
    ops.push({ op: 'retract', id: item.id, version: item.version });
    const previous = item.supersedes ? all.find((i) => i.id === item.supersedes) : undefined;
    if (previous && previous.status === 'superseded' && previous.supersededBy === item.id) ops.push({ op: 'restore', id: previous.id, version: previous.version });
  }
  return ops;
}

/** The parent confirms one note: it becomes parent-confirmed and anything that conflicted with it is superseded. */
export function confirmOps(all: readonly MemoryItem[], id: string): MemoryOp[] | null {
  const item = all.find((i) => i.id === id && i.status === 'active');
  if (!item) return null;
  const ops: MemoryOp[] = [{ op: 'patch', id, version: item.version, set: { verification: item.verification === 'document_supported' ? 'document_supported' : 'user_confirmed', confidence: 1, conflictsWith: [] } }];
  for (const other of all) {
    if (other.status === 'active' && other.id !== id && (item.conflictsWith.includes(other.id) || other.conflictsWith.includes(id))) {
      ops.push({ op: 'supersede', id: other.id, version: other.version, by: id });
    }
  }
  return ops;
}

/** The parent corrects a note by hand: a new parent-confirmed version supersedes the old one. */
export function editOps(all: readonly MemoryItem[], id: string, change: { content?: string; category?: MemoryCategory }, newId: () => string = newMemoryId): { ops: MemoryOp[]; record: NewMemory } | null {
  const item = all.find((i) => i.id === id && i.status === 'active');
  if (!item) return null;
  const content = change.content ?? item.content;
  let value = item.value;
  if (isDateSlot(item.slot)) value = datesIn(content)[0]?.value ?? null;
  else if (item.slot?.startsWith('person:') && content.includes(':')) value = norm(content.slice(content.indexOf(':') + 1));
  const record: NewMemory = {
    id: newId(), category: change.category ?? item.category, content, slot: item.slot, value,
    assertion: item.assertion === 'question' ? 'stated' : item.assertion, attributedTo: item.attributedTo, confidence: 1,
    verification: 'user_confirmed', source: 'user_edited', sourceQuote: item.sourceQuote, sourceSessionId: item.sourceSessionId,
    sourceMessageId: item.sourceMessageId, supportingDocumentIds: [], supersedes: item.id, conflictsWith: [],
  };
  const ops: MemoryOp[] = [{ op: 'insert', record }, { op: 'supersede', id: item.id, version: item.version, by: record.id }];
  for (const other of all) {
    if (other.status === 'active' && other.id !== id && (item.conflictsWith.includes(other.id) || other.conflictsWith.includes(id))) {
      ops.push({ op: 'patch', id: other.id, version: other.version, set: { conflictsWith: other.conflictsWith.filter((x) => x !== id) } });
    }
  }
  return { ops, record };
}

/** What the records look like after retract/restore ops, so reconciliation in the same batch sees the right versions. */
export function previewOps(all: readonly MemoryItem[], ops: readonly MemoryOp[]): MemoryItem[] {
  const byId = new Map(all.map((i) => [i.id, i]));
  for (const op of ops) {
    if (op.op !== 'retract' && op.op !== 'restore') continue;
    const item = byId.get(op.id);
    if (!item) continue;
    byId.set(op.id, { ...item, status: op.op === 'retract' ? 'retracted' : 'active', supersededBy: op.op === 'restore' ? null : item.supersededBy, version: item.version + 1 });
  }
  return [...byId.values()];
}
