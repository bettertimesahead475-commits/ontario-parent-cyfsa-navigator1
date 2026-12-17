/**
 * Citation Firewall and cross-document checks from FairFile casecore (fairfile-ca c0aef9c), applied to a Final Case
 * Assessment answer before anything is saved or shown. Used only when CASECORE_CASE_REVIEW is on; otherwise the strict
 * validator (validateCaseAssessment) stays in charge.
 *
 * The strict validator rejects the whole answer when one quotation is wrong, so one bad citation costs the parent the
 * whole report. The firewall keeps the report and deals with each point on its own:
 *  - a quotation found word for word in the cited paragraph is marked verified; one split across two paragraphs cites
 *    both; one found in another paragraph is re-pointed there and says so;
 *  - a quotation or source that cannot be found is never shown as a finding. The point moves to "unverified_points"
 *    with the reason and, where there is one, the closest wording in the documents;
 *  - a date the cited passage (or the heading above it) does not state marks the point "partly supported";
 *  - a claimed contradiction is typed first: a later change in circumstances goes to "later_changes", other
 *    differences that are not conflicts go to "other_differences";
 *  - an allegation's disputing sources from another document that only describe a later change move to its
 *    later-change list;
 *  - records a document says are enclosed but that are not among the uploads are added to "missing_evidence".
 * Deterministic and pure: no network, no model.
 */
import { attachments, contradiction as CT, dates, quotes } from "../../../shared/casecore";
import { referenceOf, type SourcePacket, type SourceRef } from "./caseSourcePacket";
import {
  AssessmentRejected, BASES, CATEGORY_ORDER, MAX_POINTS,
  type AssessmentPoint, type Basis, type CaseAssessmentSections, type CategoryKey, type PointCheck,
} from "./caseAssessment";

const MAX_TEXT = 1200;
/** Categories the model may use. "unverified_points" is written only here. */
const MODEL_CATEGORIES = CATEGORY_ORDER.filter(c => c !== "unverified_points");

export interface FirewallSummary {
  points: number;
  verified: number;
  relocated: number;
  partlySupported: number;
  unverified: number;
  movedToLaterChanges: number;
  movedToOtherDifferences: number;
  missingAttachments: number;
  dropped: number;
}

interface DocIndex { paras: SourceRef[]; at: Map<string, number> }

function indexByDocument(packet: SourcePacket): Map<string, DocIndex> {
  const out = new Map<string, DocIndex>();
  for (const s of packet.sources) {
    const d = out.get(s.documentId) ?? { paras: [], at: new Map<string, number>() };
    d.at.set(s.id, d.paras.length);
    d.paras.push(s);
    out.set(s.documentId, d);
  }
  return out;
}

const ids = (v: unknown, byId: Map<string, SourceRef>): string[] =>
  Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string" && byId.has(x)))] : [];

interface QuoteResult { sources: string[]; check: PointCheck }

/** Checks a quotation against the cited paragraphs, then their documents, then the whole case. Null when it is nowhere. */
function checkQuote(quote: string, cited: string[], byId: Map<string, SourceRef>, docs: Map<string, DocIndex>): QuoteResult | null {
  for (const id of cited) {
    const doc = docs.get(byId.get(id)!.documentId)!;
    const found = quotes.locate(quote, doc.paras, doc.at.get(id)!);
    if (found && (found.status === "verified" || found.status === "verified_span")) {
      const span = found.idx.map(i => doc.paras[i].id);
      return { sources: [...new Set([...cited, ...span])], check: { status: "verified" } };
    }
  }
  const citedDocs = [...new Set(cited.map(id => byId.get(id)!.documentId))];
  const others = [...docs.keys()].filter(d => !citedDocs.includes(d));
  for (const documentId of [...citedDocs, ...others]) {
    const doc = docs.get(documentId)!;
    const near = cited.find(id => byId.get(id)!.documentId === documentId);
    const found = quotes.locate(quote, doc.paras, near ? doc.at.get(near)! : -1);
    if (!found) continue;
    const moved = found.idx.map(i => doc.paras[i]);
    const was = cited.length ? `, not ${cited.map(id => referenceOf(byId.get(id)!)).join("; ")}` : "";
    return {
      sources: moved.map(s => s.id),
      check: { status: "relocated", note: `The quotation is in ${moved.map(referenceOf).join(" and ")}${was}.` },
    };
  }
  return null;
}

function closestNote(quote: string, cited: string[], byId: Map<string, SourceRef>, docs: Map<string, DocIndex>): string {
  let best = { ratio: 0, ref: "", excerpt: "" };
  const docIds = cited.length ? [...new Set(cited.map(id => byId.get(id)!.documentId))] : [...docs.keys()];
  for (const d of docIds) {
    const doc = docs.get(d)!;
    const c = quotes.closest(quote, doc.paras, 160);
    if (c.index >= 0 && c.ratio > best.ratio) best = { ratio: c.ratio, ref: referenceOf(doc.paras[c.index]), excerpt: c.excerpt };
  }
  return best.ratio >= 0.4 ? ` The closest wording is in ${best.ref}: "${best.excerpt}".` : "";
}

/** Dates the point states that none of its cited passages (or the heading above them) state. */
function unsupportedDates(text: string, sources: string[], byId: Map<string, SourceRef>, docs: Map<string, DocIndex>): string[] {
  const claimed = dates.datesIn(text, false);
  if (!claimed.size) return [];
  const byDoc = new Map<string, number[]>();
  for (const id of sources) {
    const s = byId.get(id)!;
    byDoc.set(s.documentId, [...(byDoc.get(s.documentId) ?? []), docs.get(s.documentId)!.at.get(id)!]);
  }
  const missing = new Set(claimed);
  for (const [documentId, idx] of byDoc) {
    const r = dates.support(claimed, idx, docs.get(documentId)!.paras);
    for (const d of claimed) if (!r.missing.has(d)) missing.delete(d);
  }
  return [...missing];
}

const typeDifference = (a: SourceRef, b: SourceRef) =>
  CT.classify({ text: a.text, author: a.document }, { text: b.text, author: b.document });

/**
 * Reviews a model answer for the case. Throws AssessmentRejected only when the answer is not usable at all (not an
 * object, or nothing checkable survives); everything else is kept, corrected, or held back and labelled.
 */
export function firewallCaseAssessment(value: unknown, packet: SourcePacket): { sections: CaseAssessmentSections; summary: FirewallSummary } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AssessmentRejected("not-an-object");
  const raw = (value as { sections?: unknown }).sections ?? value;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new AssessmentRejected("no-sections");

  const byId = new Map(packet.sources.map(s => [s.id, s]));
  const docs = indexByDocument(packet);
  const out: CaseAssessmentSections = {};
  const add = (c: CategoryKey, p: AssessmentPoint) => { (out[c] ??= []).push(p); };
  const summary: FirewallSummary = {
    points: 0, verified: 0, relocated: 0, partlySupported: 0, unverified: 0,
    movedToLaterChanges: 0, movedToOtherDifferences: 0, missingAttachments: 0, dropped: 0,
  };

  for (const [category, points] of Object.entries(raw as Record<string, unknown>)) {
    if (!(MODEL_CATEGORIES as readonly string[]).includes(category) || !Array.isArray(points)) {
      summary.dropped += Array.isArray(points) ? points.length : 1;
      continue;
    }
    for (const p of points as any[]) {
      if (!p || typeof p.text !== "string" || !p.text.trim() || p.text.length > MAX_TEXT || !(BASES as readonly string[]).includes(p.basis)) {
        summary.dropped++;
        continue;
      }
      const text = p.text.trim();
      let basis = p.basis as Basis;
      const quote = typeof p.quote === "string" && p.quote.trim() ? p.quote.trim() : undefined;
      let sources = ids(p.sources, byId);
      const unknownSources = Array.isArray(p.sources) && p.sources.length > sources.length;
      let check: PointCheck;
      let target = category as CategoryKey;

      if (!sources.length && !quote) {
        const note = unknownSources ? "It cites a source that is not in these documents." : "It cites no source.";
        add("unverified_points", { text, basis, sources: [], check: { status: "unverified", note } });
        summary.unverified++;
        continue;
      }
      if (quote) {
        const found = checkQuote(quote, sources, byId, docs);
        if (!found) {
          add("unverified_points", {
            text, basis, sources, quote,
            check: { status: "unverified", note: `These words were not found in the cited source or anywhere in the uploaded documents.${closestNote(quote, sources, byId, docs)}` },
          });
          summary.unverified++;
          continue;
        }
        sources = found.sources;
        check = found.check;
      } else {
        if (basis === "verified") basis = "analysis"; // "stated in the document" needs the document's own words
        check = { status: "cited" };
      }

      const missingDates = unsupportedDates(text, sources, byId, docs);
      if (missingDates.length) {
        const note = `The cited passage does not state ${missingDates.map(dates.human).join(" or ")}.`;
        check = { status: "partially_supported", note: check.note ? `${check.note} ${note}` : note };
      }

      const point: AssessmentPoint = { text, basis, sources, ...(quote ? { quote } : {}), check };

      const second = sources.find(id => byId.get(id)!.documentId !== byId.get(sources[0])!.documentId) ?? sources[1];
      if ((category === "contradictions" || category === "later_changes") && second) {
        const d = typeDifference(byId.get(sources[0])!, byId.get(second)!);
        point.difference = { type: d.type, label: d.label, explanation: d.explanation };
        if (category === "contradictions" && !CT.isContradiction(d.type)) {
          target = d.type === "changed_circumstances" ? "later_changes" : "other_differences";
          if (target === "later_changes") summary.movedToLaterChanges++; else summary.movedToOtherDifferences++;
        }
      }

      if (category === "allegations") {
        const supports = ids(p.supports, byId);
        const laterChanges = ids(p.laterChanges, byId);
        const disputes: string[] = [];
        const own = byId.get(sources[0])!;
        for (const id of ids(p.disputes, byId)) {
          // Only another document can record a later change; the same document's own other account is a dispute.
          const other = byId.get(id)!;
          if (other.documentId !== own.documentId && typeDifference(own, other).type === "changed_circumstances") {
            if (!laterChanges.includes(id)) laterChanges.push(id);
            summary.movedToLaterChanges++;
          } else disputes.push(id);
        }
        if (p.supports !== undefined || p.disputes !== undefined || p.laterChanges !== undefined) {
          Object.assign(point, { supports, disputes, laterChanges });
        }
      }

      if (check.status === "verified") summary.verified++;
      if (check.status === "relocated") summary.relocated++;
      if (check.status === "partially_supported") summary.partlySupported++;
      add(target, point);
    }
  }

  // Records a document says are enclosed, that no uploaded document provides.
  const gaps = attachments.missingAttachments([...docs.entries()].map(([documentId, d]) => ({
    documentId, document: d.paras[0].document, paragraphs: d.paras.map(s => ({ id: s.id, text: s.text })),
  })));
  for (const gap of gaps) {
    if ((out.missing_evidence ?? []).some(p => p.sources.includes(gap.sourceId))) continue;
    const quoted = quotes.foundIn(gap.sentence, byId.get(gap.sourceId)!.text);
    add("missing_evidence", {
      text: `${gap.document} says the ${gap.item} is enclosed, but it is not among the uploaded documents. Ask for a copy before relying on what it says.`,
      basis: "analysis",
      sources: [gap.sourceId],
      ...(quoted ? { quote: gap.sentence } : {}),
      check: { status: quoted ? "verified" : "cited" },
    });
    summary.missingAttachments++;
  }

  summary.points = Object.values(out).reduce((n, list) => n + (list?.length ?? 0), 0);
  const shown = summary.points - (out.unverified_points?.length ?? 0);
  if (shown === 0 || summary.points > MAX_POINTS) throw new AssessmentRejected("point-count");
  return { sections: out, summary };
}

/** Extra instructions for the model when the firewall is on. */
export const FIREWALL_INSTRUCTIONS = [
  "For each point under \"allegations\", also give \"supports\", \"disputes\" and \"laterChanges\": lists of source ids of other passages that support the allegation, conflict with it, or describe a later change in circumstances. Use [] when there are none.",
  "Put two passages that conflict about the same event under \"contradictions\", citing both. A later change in circumstances is not a contradiction: put it under \"later_changes\", citing both passages.",
  "When a document says another record is enclosed or attached and that record is not among the sources, add a point under \"missing_evidence\" citing that passage.",
  "Quote only words that appear in the cited source. If you cannot quote a point exactly, leave out \"quote\".",
].join("\n");
