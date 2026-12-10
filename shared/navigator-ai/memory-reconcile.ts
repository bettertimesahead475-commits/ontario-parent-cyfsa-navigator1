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
import { dateMentions, datesIn, sameDate, type MemoryCandidate, type Understanding } from './memory-understanding';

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
const cancelledSlot = (slot: string | null) => `cancelled:${slot ?? 'court_date'}`;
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

/** Words that must appear near a date in a document for it to support a note of this kind (a home visit on the same day does not support a hearing date). */
const SUPPORT_CONTEXT: Partial<Record<MemoryCategory, RegExp>> = {
  court_date: /\b(?:court|hearing|appear|appearance|trial|conference|motion|adjourned|adjournment|returnable|return date|judge|justice)\b/i,
  deadline: /\b(?:file|filed|filing|serve|served|service|due|deadline|respond|response|answer|submit)\b/i,
};
const CONTEXT_WINDOW = 120;

/** Case documents that independently state the same date or name. Only the parent's own case is ever passed in. */
export function documentSupport(c: Pick<MemoryCandidate, 'value' | 'content' | 'slot' | 'category'>, snapshot: CaseSnapshot | null | undefined): string[] {
  if (!snapshot || !c.value) return [];
  const isDate = /^(?:\d{4}|-)-?\d{2}-\d{2}$/.test(c.value) || /^--\d{2}-\d{2}$/.test(c.value);
  const context = SUPPORT_CONTEXT[c.category];
  const out = new Set<string>();
  const mentions = (text: string | null | undefined) => {
    if (!text) return false;
    if (!isDate) return c.value!.length >= 4 && norm(text).includes(norm(c.value!));
    return dateMentions(text).some((d) => sameDate(d.value, c.value)
      && (!context || context.test(text.slice(Math.max(0, d.index - CONTEXT_WINDOW), d.index + d.length + CONTEXT_WINDOW))));
  };
  for (const f of snapshot.analyzerFindings) {
    const eventMatch = isDate && sameDate(f.eventDate, c.value) && (!context || context.test(`${f.summary ?? ''} ${f.quote ?? ''}`));
    // An AI interpretation is not document evidence; only its quoted document words can support a note.
    const summaryCounts = f.label !== 'AI_INTERPRETATION';
    if ((summaryCounts && (eventMatch || mentions(f.summary))) || mentions(f.quote)) out.add(f.documentId ?? snapshot.id);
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

/** A proposed cancellation or move of a saved court date, waiting for the parent to confirm it. */
const isChangeNote = (i: Pick<MemoryItem, 'category' | 'slot'>) => i.category === 'event' && Boolean(i.slot && /^(?:cancelled|moved):/.test(i.slot));
const dateTextOf = (item: Pick<MemoryItem, 'content'>) => (item.content.includes(':') ? item.content.slice(item.content.indexOf(':') + 1).trim() : item.content);

/** "your June 7 trial" */
function eventPhrase(item: Pick<MemoryItem, 'content'>): string {
  const label = labelOf(item).trim();
  const noun = /^next court date$/i.test(label) ? 'court date' : label.charAt(0).toLowerCase() + label.slice(1);
  return `your ${dateTextOf(item)} ${noun}`;
}

/** The new time stated after the new date, as "2 p.m.". */
function timeAfter(quote: string | null, dateText: string): string | null {
  if (!quote) return null;
  const at = quote.toLowerCase().indexOf(dateText.toLowerCase());
  if (at < 0) return null;
  const m = /\b(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m\b\.?/i.exec(quote.slice(at + dateText.length, at + dateText.length + 40));
  return m ? `${m[1]}${m[2] ? `:${m[2]}` : ''} ${m[3].toLowerCase()}.m.` : null;
}

function moveQuestion(target: Pick<MemoryItem, 'content'>, c: Pick<MemoryCandidate, 'content' | 'quote'>): string {
  const to = dateTextOf(c);
  const time = timeAfter(c.quote, to);
  return `Should I move ${eventPhrase(target)} to ${to}${time ? ` at ${time}` : ''}?`;
}

const confirmFirst = (target: Pick<MemoryItem, 'content'>, question: string) =>
  `CONFIRM BEFORE CHANGING A COURT DATE: ask exactly: "${question}" Until the parent answers, say ${eventPhrase(target)} needs confirmation wherever you mention it, and do not rely on it or on the change.`;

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
  // Notes created earlier in this same message take part in every comparison, like stored ones.
  const pending = new Map<string, NewMemory>();
  const asItem = (r: NewMemory): MemoryItem => ({ ...r, userId: '', caseId: null, status: 'active', supersededBy: null, version: 0, createdAt: '', updatedAt: '\uffff' });
  const patches = new Map<string, Extract<MemoryOp, { op: 'patch' }>>();
  const patch = (item: MemoryItem, set: Extract<MemoryOp, { op: 'patch' }>['set']) => {
    const rec = pending.get(item.id);
    if (rec) { Object.assign(rec, set); return; }
    const cur = patches.get(item.id);
    if (cur) cur.set = { ...cur.set, ...set };
    else { const p = { op: 'patch' as const, id: item.id, version: item.version, set }; patches.set(item.id, p); ops.push(p); }
  };
  const insert = (record: NewMemory) => { ops.push({ op: 'insert', record }); saved.push(record); pending.set(record.id, record); };
  /** A note from this message that is replaced before it is ever stored is simply not inserted. */
  const drop = (id: string, by: string | null) => {
    const rec = pending.get(id)!;
    pending.delete(id);
    ops.splice(ops.findIndex((o) => o.op === 'insert' && o.record === rec), 1);
    saved.splice(saved.indexOf(rec), 1);
    for (let k = ops.length - 1; k >= 0; k--) {
      const o = ops[k];
      if (o.op === 'supersede' && o.by === id) { if (by) ops[k] = { ...o, by }; else { ops.splice(k, 1); retired.delete(o.id); } }
    }
    for (const r of pending.values()) if (r.conflictsWith.includes(id)) Object.assign(r, { conflictsWith: r.conflictsWith.filter((x) => x !== id) });
    for (const p of patches.values()) if (p.set.conflictsWith?.includes(id)) p.set = { ...p.set, conflictsWith: p.set.conflictsWith.filter((x) => x !== id) };
  };
  const retire = (item: MemoryItem, op: 'supersede' | 'retract', by?: string) => {
    if (retired.has(item.id)) return;
    retired.add(item.id);
    if (pending.has(item.id)) { drop(item.id, op === 'supersede' ? by! : null); return; }
    const p = patches.get(item.id);
    if (p) { ops.splice(ops.indexOf(p), 1); patches.delete(item.id); }
    ops.push(op === 'supersede' ? { op, id: item.id, version: item.version, by: by! } : { op, id: item.id, version: item.version });
  };
  const live = () => [...active.filter((i) => !retired.has(i.id)), ...[...pending.values()].map(asItem)];

  for (const phrase of understanding.forget) {
    for (const item of live()) {
      if (overlap(phrase, item.content) >= 0.5 || (item.value && norm(phrase).includes(norm(item.value)))) {
        retire(item, 'retract');
        forgotten.push(item);
      }
    }
  }

  // A saved court date is never cancelled, moved or retired on the parent's words alone: a change note is kept beside
  // it as a conflict, both are flagged, and the parent is asked one specific question. Confirming (a bare "yes" in this
  // conversation, the memory panel, or saying it again) supersedes the old date; the old version stays in the history.
  const courtTargets = (note: MemoryItem) => live().filter((t) => t.category === 'court_date' && (note.conflictsWith.includes(t.id) || t.conflictsWith.includes(note.id)));
  const isMoveNote = (i: MemoryItem) => isChangeNote(i) && i.slot!.startsWith('moved:');
  // Stored notes are listed oldest first; timestamps can tie within one write.
  const order = new Map(existing.map((i, k) => [i.id, k]));
  const age = (i: MemoryItem) => order.get(i.id) ?? -1;
  /**
   * The parent confirms a waiting change. A confirmed copy, attributed to the confirming message, replaces both the
   * proposal and the old date, so editing or retracting that message brings the question back unchanged.
   */
  const confirmProposal = (proposal: MemoryItem) => {
    const targets = courtTargets(proposal);
    const confirmed: NewMemory = {
      id: (ctx.newId ?? newMemoryId)(), category: proposal.category, content: proposal.content, slot: proposal.slot, value: proposal.value,
      assertion: proposal.assertion, attributedTo: proposal.attributedTo, confidence: 1,
      verification: proposal.verification === 'document_supported' ? 'document_supported' : 'user_confirmed',
      source: 'user_stated', sourceQuote: proposal.sourceQuote, sourceSessionId: ctx.sessionId, sourceMessageId: ctx.messageId,
      supportingDocumentIds: proposal.supportingDocumentIds, supersedes: targets[0]?.id ?? proposal.id, conflictsWith: [],
    };
    insert(confirmed);
    retire(proposal, 'supersede', confirmed.id);
    for (const t of targets) retire(t, 'supersede', confirmed.id);
    // A "moved, new date not given" note on the same event is answered by the confirmed change.
    for (const n of live()) {
      if (!pending.has(n.id) && isMoveNote(n) && targets.some((t) => n.conflictsWith.includes(t.id) || t.conflictsWith.includes(n.id))) retire(n, 'supersede', confirmed.id);
    }
    clarify.push(`The parent confirmed the change: "${proposal.content}". It is saved and the earlier version is kept in the history. Acknowledge it in one short sentence.`);
  };
  if (understanding.answer) {
    const proposals = live().filter((i) => !pending.has(i.id) && i.sourceSessionId === ctx.sessionId && i.assertion !== 'question'
      && (i.category === 'court_date' || isChangeNote(i)) && courtTargets(i).some((t) => age(t) < age(i)));
    const newest = proposals.reduce<MemoryItem | null>((a, b) => (!a || age(b) > age(a) ? b : a), null);
    const asked = newest ? proposals.filter((i) => i.sourceMessageId === newest.sourceMessageId) : [];
    if (asked.length === 1 && isMoveNote(asked[0])) {
      // The last question was "What is the new date?": a yes or no does not answer it.
      const target = courtTargets(asked[0])[0];
      clarify.push(confirmFirst(target, `What is the new date for ${eventPhrase(target)}?`));
    } else if (asked.length === 1) {
      const proposal = asked[0];
      const targets = courtTargets(proposal);
      if (understanding.answer === 'yes') {
        confirmProposal(proposal);
      } else {
        retire(proposal, 'retract');
        for (const t of targets) patch(t, { conflictsWith: t.conflictsWith.filter((x) => x !== proposal.id) });
        clarify.push(`The parent said no to the change "${proposal.content}". Nothing was changed. Acknowledge it in one short sentence.`);
      }
    } else if (asked.length > 1) {
      clarify.push(`The parent answered "${understanding.answer}", but more than one court-date change is waiting (${asked.map((i) => `"${i.content}"`).join(', ')}). Ask which one they mean. Change nothing until they say.`);
    }
  }

  const proposeCancel = (item: MemoryItem, quote: string) => {
    const note = recordFrom({
      category: 'event', content: `Cancelled: ${item.content}`, slot: cancelledSlot(item.slot), value: item.value, assertion: 'stated', attributedTo: null,
      confidence: 0.85, quote, correction: false, explicit: false, needsConfirmation: !pending.has(item.id), replaces: null, contextual: null,
    }, { ...ctx, caseSnapshot: null });
    // Stated and cancelled in this same message: nothing saved is being changed.
    if (pending.has(item.id)) { insert(note); retire(item, 'supersede', note.id); return; }
    const waiting = live().find((n) => isChangeNote(n) && n.slot === note.slot && courtTargets(n).some((t) => t.id === item.id));
    if (waiting) {
      // Saying the same cancellation again confirms it.
      if (!pending.has(waiting.id)) confirmProposal(waiting);
      return;
    }
    insert({ ...note, conflictsWith: [item.id] });
    patch(item, { conflictsWith: [...new Set([...item.conflictsWith, note.id])] });
    clarify.push(confirmFirst(item, `Should I mark ${eventPhrase(item)} as cancelled?`));
  };

  /** "My trial was postponed": the new date is missing, so ask for it; the saved date stays, flagged. */
  const proposeMove = (item: MemoryItem, quote: string) => {
    const slot = `moved:${item.slot ?? 'court_date'}`;
    if (!pending.has(item.id) && !live().some((n) => n.slot === slot && courtTargets(n).some((t) => t.id === item.id))) {
      const note = recordFrom({
        category: 'event', content: `Moved, new date not given: ${item.content}`, slot, value: item.value, assertion: 'stated', attributedTo: null,
        confidence: 0.85, quote, correction: false, explicit: false, needsConfirmation: true, replaces: null, contextual: null,
      }, { ...ctx, caseSnapshot: null }, { conflictsWith: [item.id] });
      insert(note);
      patch(item, { conflictsWith: [...new Set([...item.conflictsWith, note.id])] });
    }
    clarify.push(confirmFirst(item, `What is the new date for ${eventPhrase(item)}?`));
  };

  /** "Actually it's June 7, not June 14" with June 14 saved: the saved date is asked about, not retired. */
  const askRejected = (kept: MemoryItem, c: MemoryCandidate, skip: readonly MemoryItem[]) => {
    if (kept.category !== 'court_date' || !c.replaces) return;
    for (const old of live()) {
      if (old.id === kept.id || old.slot !== kept.slot || old.assertion === 'question' || pending.has(old.id) || skip.includes(old)
        || !sameValue(old.value, c.replaces) || kept.conflictsWith.includes(old.id)) continue;
      patch(old, { conflictsWith: [...new Set([...old.conflictsWith, kept.id])] });
      patch(kept, { conflictsWith: [...new Set([...kept.conflictsWith, old.id])], ...(kept.verification === 'document_supported' ? {} : { verification: 'needs_confirmation' as const }) });
      clarify.push(confirmFirst(old, moveQuestion(old, c)));
    }
  };

  // "My hearing" names the next court date, or the only court event that day; a trial on the same day stays.
  // Deadlines and other dates on the same day are left alone. A document that mentions the date does not show it was
  // cancelled, so the note is the parent's report only.
  for (const gone of understanding.cancelled ?? []) {
    const onDay = live().filter((i) => i.category === 'court_date' && i.assertion !== 'question' && sameDate(i.value, gone.value));
    const next = onDay.filter((i) => i.slot === 'court_date:next');
    const targets = gone.slot ? onDay.filter((i) => i.slot === gone.slot) : next.length ? next : onDay.length === 1 ? onDay : [];
    if (!targets.length && onDay.length > 1) {
      clarify.push(`The parent said a court event on ${dateTextOf(onDay[0])} was cancelled, but more than one is saved for that day (${onDay.map((i) => `"${i.content}"`).join(', ')}). Ask which one. Change nothing until they say.`);
    }
    for (const item of targets) {
      if (gone.kind === 'moved' && !pending.has(item.id)) proposeMove(item, gone.quote);
      else proposeCancel(item, gone.quote);
    }
  }

  // "My trial was moved" with no date: ask for the missing detail; the saved date is flagged until they answer.
  for (const u of understanding.undated ?? []) {
    const dated = live().filter((i) => i.category === 'court_date' && i.assertion !== 'question');
    const bySlot = dated.filter((i) => i.slot === (u.slot ?? 'court_date:next'));
    const pool = bySlot.length ? bySlot : !u.slot && dated.length === 1 ? dated : [];
    if (pool.length !== 1) {
      if (dated.length) clarify.push(`The parent said a court date was ${u.kind} but did not say which one. Ask which court date they mean${u.kind === 'moved' ? ' and what the new date is' : ''}. Change nothing until they say.`);
      continue;
    }
    if (u.kind === 'cancelled') proposeCancel(pool[0], u.quote);
    else proposeMove(pool[0], u.quote);
  }

  // "June 21." answers the latest "What is the new date?" in this conversation; it is then asked about like any move.
  const candidates = [...understanding.candidates];
  if (understanding.dateOnly && !candidates.length) {
    const waiting = live().filter((n) => !pending.has(n.id) && isMoveNote(n) && n.sourceSessionId === ctx.sessionId && courtTargets(n).length === 1);
    const newest = waiting.reduce<MemoryItem | null>((a, b) => (!a || age(b) > age(a) ? b : a), null);
    const sameMessage = newest ? waiting.filter((n) => n.sourceMessageId === newest.sourceMessageId) : [];
    const target = sameMessage.length === 1 ? courtTargets(sameMessage[0])[0] : null;
    if (sameMessage.length > 1) {
      const hearings = sameMessage.map((n) => courtTargets(n)[0]);
      const noun = eventPhrase(hearings[0]).replace(/^your \S+(?: \d{1,2},)?(?: \d{4})? /, '');
      clarify.push(`The parent gave a new date but more than one court date was postponed. Ask whether ${understanding.dateOnly.text} is for ${hearings.map(eventPhrase).join(' or ')}, and ask them to say the hearing and the date together, for example "My ${noun} is now ${understanding.dateOnly.text}." Change nothing until they say.`);
    }
    if (target) {
      candidates.push({
        category: 'court_date', content: `${labelOf(target)}: ${understanding.dateOnly.text}`, slot: target.slot, value: understanding.dateOnly.value,
        assertion: 'stated', attributedTo: null, confidence: 0.85, quote: understanding.dateOnly.quote, correction: false, explicit: false,
        needsConfirmation: false, replaces: null, contextual: null,
      });
    }
  }

  let room = MAX_MEMORY_ITEMS - active.length;
  for (const raw of candidates) {
    const c = raw.contextual ? resolveContextual(raw, live(), ctx.sessionId) : raw;
    if (!c) continue;
    const consequential = CONSEQUENTIAL_CATEGORIES.has(c.category);
    const current = live();

    if (c.assertion === 'question') {
      const known = current.some((i) => i.category === c.category && sameValue(i.value, c.value));
      if (!known && room > 0) { insert(recordFrom(c, ctx)); room--; }
      continue;
    }

    const duplicate = current.find((i) => i.assertion !== 'question' && ((c.slot && i.slot === c.slot && sameValue(i.value, c.value)) || norm(i.content) === norm(c.content)));
    if (duplicate && duplicate.category === 'court_date' && duplicate.assertion === 'belief' && c.assertion === 'stated' && !pending.has(duplicate.id)) {
      // "I think it's still on", then "it is still on": a stated version replaces the belief (and any cancellation note below).
      // Only a date already waiting on this question is retired; any other saved date is asked about first.
      const stale = c.correction || c.replaces
        ? current.filter((i) => i.id !== duplicate.id && i.slot === duplicate.slot && i.assertion !== 'question' && !sameValue(i.value, duplicate.value)
          && (duplicate.conflictsWith.includes(i.id) || i.conflictsWith.includes(duplicate.id) || (pending.has(i.id) && sameValue(i.value, c.replaces))))
        : [];
      // "My June 7 trial is still on" keeps the year the belief already had.
      const fuller = (duplicate.value?.length ?? 0) > (c.value?.length ?? 0);
      const next = recordFrom(fuller ? { ...c, value: duplicate.value, content: duplicate.content } : c, ctx, { supersedes: duplicate.id });
      insert(next);
      retire(duplicate, 'supersede', next.id);
      // "Actually it is June 7, not June 14": a rejected date already in question goes too.
      for (const old of stale) retire(old, 'supersede', next.id);
      askRejected(asItem(next), c, stale);
      continue;
    }
    if (duplicate) {
      // "Actually it's March 21, not March 14" when March 21 is already noted: the other value is retired.
      let kept = duplicate;
      if (c.correction || c.replaces) {
        const stale = current.filter((i) => i.id !== duplicate.id && i.slot && i.slot === duplicate.slot && i.assertion !== 'question' && !sameValue(i.value, duplicate.value)
          && (duplicate.conflictsWith.includes(i.id) || i.conflictsWith.includes(duplicate.id)
            || ((duplicate.category !== 'court_date' || pending.has(i.id)) && sameValue(i.value, c.replaces))));
        if (stale.length) {
          const verification = duplicate.verification === 'document_supported' ? duplicate.verification : c.needsConfirmation ? duplicate.verification : 'user_confirmed' as const;
          const conflictsWith = duplicate.conflictsWith.filter((x) => !stale.some((o) => o.id === x));
          const confidence = Math.max(duplicate.confidence, c.confidence);
          if (pending.has(duplicate.id)) {
            patch(duplicate, { conflictsWith, verification, confidence });
            for (const old of stale) retire(old, 'supersede', duplicate.id);
          } else {
            // A new version from this message settles the dispute, so editing or regenerating the message undoes it.
            const next: NewMemory = {
              ...recordFrom(c, ctx), category: duplicate.category, content: duplicate.content, slot: duplicate.slot, value: duplicate.value,
              assertion: duplicate.assertion, attributedTo: duplicate.attributedTo, supportingDocumentIds: duplicate.supportingDocumentIds,
              supersedes: duplicate.id, conflictsWith, verification, confidence,
            };
            insert(next);
            retire(duplicate, 'supersede', next.id);
            for (const old of stale) retire(old, 'supersede', next.id);
            kept = asItem(next);
          }
        }
        askRejected(kept, c, stale);
      }
      // Saying it again settles a detail that was waiting for confirmation (but not one heard only by voice again).
      const support = documentSupport(c, ctx.caseSnapshot);
      if (support.length && kept.verification !== 'document_supported') patch(kept, { verification: 'document_supported', supportingDocumentIds: support, confidence: Math.max(kept.confidence, 0.9) });
      else if (kept.verification === 'needs_confirmation' && !c.needsConfirmation) patch(kept, { verification: 'user_confirmed', confidence: Math.max(kept.confidence, c.confidence) });
      continue;
    }

    const sameSlot = c.slot ? current.filter((i) => i.slot === c.slot && i.assertion !== 'question') : [];
    const corrected = c.correction || sameSlot.some((i) => sameValue(i.value, c.replaces));
    const savedCourt = c.category === 'court_date' ? sameSlot.filter((i) => !pending.has(i.id)) : [];
    // A saved court date is only replaced after the parent confirms, even when the new date answers "What is the new date?".
    const replacing = sameSlot.length > 0 && !savedCourt.length && (corrected || !consequential);
    // A replacement does not add a note, so it is still accepted when memory is full.
    if (room <= 0 && !replacing) {
      if (savedCourt.length) clarify.push(`Memory is full, so the change "${c.content}" could not be saved for confirmation. Say ${eventPhrase(savedCourt[0])} needs confirmation, and ask the parent to delete old notes in the memory panel before it can be changed.`);
      continue;
    }
    // A date corrected twice in one message: the earlier unsaved correction is simply dropped.
    if (savedCourt.length && corrected) {
      for (const p of sameSlot.filter((i) => pending.has(i.id))) { drop(p.id, null); sameSlot.splice(sameSlot.indexOf(p), 1); }
    }

    const record = recordFrom(c, ctx);
    const answeredQuestions = current.filter((i) => i.assertion === 'question' && i.category === c.category && sameValue(i.value, c.value));

    if (!replacing && sameSlot.length) {
      const withConflict = { ...record, verification: record.verification === 'document_supported' ? record.verification : 'needs_confirmation' as const, conflictsWith: sameSlot.map((i) => i.id) };
      insert(withConflict);
      for (const old of sameSlot) patch(old, { conflictsWith: [...new Set([...old.conflictsWith, withConflict.id])] });
      clarify.push(savedCourt.length
        ? confirmFirst(savedCourt[0], moveQuestion(savedCourt[0], c))
        : `The parent just said "${withConflict.content}", but an earlier note says ${sameSlot.map((i) => `"${i.content}"`).join(' and ')}. Ask which is correct before relying on either.`);
    } else {
      const replaced = sameSlot[0] ?? null;
      const supersedes = replaced ? (pending.has(replaced.id) ? replaced.supersedes : replaced.id) : null;
      const next = { ...record, supersedes };
      insert(next);
      for (const old of sameSlot) retire(old, 'supersede', next.id);
      if (consequential && next.verification === 'needs_confirmation') clarify.push(`The parent's detail "${next.content}" is uncertain${c.quote ? ` (their words: "${c.quote}")` : ''}. Before relying on it, briefly confirm it with them.`);
    }
    for (const q of answeredQuestions) retire(q, 'supersede', record.id);
    if (!replacing) room--;
  }
  // A court date stated again ("the April 4 trial is still on") replaces the note that it was cancelled, and withdraws
  // a cancellation that was still waiting for confirmation.
  for (const record of [...saved]) {
    if (record.category !== 'court_date' || record.assertion !== 'stated' || !pending.has(record.id)) continue;
    for (const note of live()) {
      if (note.category === 'event' && note.slot === cancelledSlot(record.slot) && sameDate(note.value, record.value)) retire(note, 'supersede', record.id);
    }
  }
  for (const c of understanding.candidates) {
    if (c.category !== 'court_date' || c.assertion !== 'stated' || !c.slot) continue;
    for (const note of live()) {
      if (pending.has(note.id) || !isChangeNote(note) || note.slot !== cancelledSlot(c.slot) || !sameDate(note.value, c.value)) continue;
      const targets = courtTargets(note);
      if (!targets.length) continue;
      retire(note, 'retract');
      for (const t of targets) patch(t, { conflictsWith: t.conflictsWith.filter((x) => x !== note.id) });
    }
  }
  // Inserts first: a supersede may point at a note created later in this message (the limit is checked after the batch).
  return { ops: [...ops.filter((o) => o.op === 'insert'), ...ops.filter((o) => o.op !== 'insert')], saved, clarify, forgotten };
}

/** Retracts what the replaced message created and restores what those records had superseded. */
export function retractForMessages(all: readonly MemoryItem[], messageIds: readonly string[]): MemoryOp[] {
  const ids = new Set(messageIds);
  const fromEdited = (i: MemoryItem) => Boolean(i.sourceMessageId && ids.has(i.sourceMessageId) && i.source === 'user_stated');
  const ops: MemoryOp[] = [];
  const undo = (item: MemoryItem, keepRetired: (i: MemoryItem) => boolean) => {
    ops.push({ op: 'retract', id: item.id, version: item.version });
    // Everything this note replaced comes back: its earlier version, and any note it settled or answered.
    for (const previous of all) {
      if (previous.status === 'superseded' && previous.supersededBy === item.id && !keepRetired(previous)) ops.push({ op: 'restore', id: previous.id, version: previous.version });
    }
  };
  for (const item of all) {
    if (item.status === 'active' && fromEdited(item)) undo(item, () => false);
    // A court-date change the parent later confirmed: the confirmed copy goes too, and the original date comes back.
    const copy = item.status === 'superseded' && fromEdited(item)
      ? all.find((c) => c.id === item.supersededBy && c.status === 'active' && c.source === 'user_stated' && !fromEdited(c) && c.slot === item.slot && c.content === item.content)
      : undefined;
    if (copy) undo(copy, fromEdited);
  }
  return ops;
}

/** The parent confirms one note: it becomes parent-confirmed and anything that conflicted with it is superseded. */
export function confirmOps(all: readonly MemoryItem[], id: string): MemoryOp[] | null {
  const item = all.find((i) => i.id === id && i.status === 'active');
  if (!item) return null;
  // "Moved, new date not given": the move is confirmed, but the saved date stays (flagged) until the new date is known.
  if (isChangeNote(item) && item.slot!.startsWith('moved:')) return [{ op: 'patch', id, version: item.version, set: { verification: 'user_confirmed', confidence: 1 } }];
  const ops: MemoryOp[] = [{ op: 'patch', id, version: item.version, set: { verification: item.verification === 'document_supported' ? 'document_supported' : 'user_confirmed', confidence: 1, conflictsWith: [] } }];
  const linked = (a: MemoryItem, b: MemoryItem) => a.conflictsWith.includes(b.id) || b.conflictsWith.includes(a.id);
  const replaced = all.filter((other) => other.status === 'active' && other.id !== id && linked(item, other));
  for (const other of replaced) ops.push({ op: 'supersede', id: other.id, version: other.version, by: id });
  // A "moved, new date not given" note on a court date this confirmation replaces is answered by it.
  for (const note of all) {
    if (note.status === 'active' && note.id !== id && isChangeNote(note) && note.slot!.startsWith('moved:') && !replaced.includes(note)
      && replaced.some((t) => t.category === 'court_date' && linked(t, note))) {
      ops.push({ op: 'supersede', id: note.id, version: note.version, by: id });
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
  const stillConflicting: string[] = [];
  const ops: MemoryOp[] = [{ op: 'insert', record }, { op: 'supersede', id: item.id, version: item.version, by: record.id }];
  for (const other of all) {
    if (other.status !== 'active' || other.id === id || !(item.conflictsWith.includes(other.id) || other.conflictsWith.includes(id))) continue;
    const rest = other.conflictsWith.filter((x) => x !== id);
    // Agreement: the same value, or the edit adds the year to a yearless date (never the reverse).
    const agrees = other.value !== null && (other.value === value || (other.value.startsWith('--') && sameValue(other.value, value)));
    if (other.slot && other.slot === item.slot && agrees) {
      // The edit agrees with the other note: the dispute is settled.
      ops.push({ op: 'supersede', id: other.id, version: other.version, by: record.id });
    } else if (other.slot && other.slot === item.slot && CONSEQUENTIAL_CATEGORIES.has(record.category)) {
      // Still a different value for the same detail: the dispute moves to the edited version.
      stillConflicting.push(other.id);
      ops.push({ op: 'patch', id: other.id, version: other.version, set: { conflictsWith: [...rest, record.id] } });
    } else {
      ops.push({ op: 'patch', id: other.id, version: other.version, set: { conflictsWith: rest } });
    }
  }
  if (stillConflicting.length) Object.assign(record, { conflictsWith: stillConflicting });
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
