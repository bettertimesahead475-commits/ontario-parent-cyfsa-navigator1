/**
 * Records a document says are enclosed or attached, checked against the documents actually in the case.
 *
 * Deterministic. A paragraph such as "Our incident report dated February 20, 2026 is enclosed with this letter." names
 * a record ("incident report", with its date). If no other document in the case looks like that record (its name or
 * opening lines name the same kind of record and, when a date is given, the same date), the reference is reported as a
 * record that appears to be missing. It never says a record does not exist, only that it is not among these uploads.
 */
import { datesIn, human } from './dates';
import { clean } from './text';

const TRIGGER = /\b(enclosed|enclosing|attached|attaching|annexed|appended|accompan(?:y|ies|ying))\b/i;
const EXHIBIT = /\b(exhibit|schedule|appendix|attachment|tab)\s+"?([A-Z0-9]{1,3})"?(?![\p{L}\p{N}])/u;
const RECORD_NOUNS = [
  'incident report', 'police report', 'occurrence report', 'medical report', 'hospital report', 'assessment report', 'report',
  'letter', 'case note', 'notes', 'note', 'record', 'records', 'photographs', 'photograph', 'photos', 'photo', 'assessment',
  'plan of care', 'safety plan', 'plan', 'order', 'endorsement', 'affidavit', 'statement', 'log', 'summary', 'form',
  'certificate', 'results', 'invoice', 'email', 'memo', 'transcript', 'referral',
];
const SELF = /^(this|the present|my|our) (letter|note|affidavit|email|memo)$/i;

export interface DocumentParagraphs {
  documentId: string;
  document: string;
  paragraphs: { id: string; text: string }[];
}

export interface AttachmentGap {
  /** The paragraph that makes the reference. */
  sourceId: string;
  documentId: string;
  document: string;
  /** What the document says is enclosed, e.g. "incident report dated February 20, 2026". */
  item: string;
  /** The sentence that makes the reference, copied from the paragraph. */
  sentence: string;
}

function sentences(text: string): string[] {
  return clean(text).split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/).map(s => s.trim()).filter(Boolean);
}

/** The kind of record a sentence names, with the word before it when that word narrows it ("incident report"). */
function recordNamed(sentence: string): string | null {
  const lower = sentence.toLowerCase();
  const exhibit = EXHIBIT.exec(sentence);
  if (exhibit) return `${exhibit[1].toLowerCase()} ${exhibit[2]}`;
  for (const noun of RECORD_NOUNS) {
    const at = lower.search(new RegExp(`\\b${noun.replace(/ /g, '\\s+')}\\b`));
    if (at < 0) continue;
    const before = lower.slice(0, at).trim().split(/\s+/).pop() ?? '';
    const phrase = noun.includes(' ') || !/^[a-z]{4,}$/.test(before) || ['this', 'that', 'with', 'from', 'the', 'their', 'your', 'our'].includes(before)
      ? noun : `${before} ${noun}`;
    if (SELF.test(`${before} ${noun}`)) continue; // "this letter" is the document itself, not an enclosure
    return phrase;
  }
  return null;
}

function opening(doc: DocumentParagraphs): string {
  return [doc.document, ...doc.paragraphs.slice(0, 3).map(p => p.text)].join(' ').toLowerCase();
}

/** References to enclosed or attached records that no other document in the case appears to provide. */
export function missingAttachments(documents: DocumentParagraphs[]): AttachmentGap[] {
  const out: AttachmentGap[] = [];
  for (const doc of documents) {
    for (const para of doc.paragraphs) {
      for (const sentence of sentences(para.text)) {
        if (!TRIGGER.test(sentence) && !EXHIBIT.test(sentence)) continue;
        if (/\b(not|no longer|never) (enclosed|attached)\b/i.test(sentence)) continue;
        const record = recordNamed(sentence);
        if (!record) continue;
        const dates = [...datesIn(sentence, false)];
        const provided = documents.some(other => {
          if (other.documentId === doc.documentId) return false;
          const head = opening(other);
          const words = record.split(' ');
          if (!words.every(w => new RegExp(`\\b${w.toLowerCase()}s?\\b`).test(head))) return false;
          if (!dates.length) return true;
          const otherDates = datesIn(head);
          return dates.some(d => otherDates.has(d));
        });
        if (provided) continue;
        const item = dates.length ? `${record} dated ${human(dates[0])}` : record;
        if (!out.some(g => g.documentId === doc.documentId && g.item === item)) {
          out.push({ sourceId: para.id, documentId: doc.documentId, document: doc.document, item, sentence });
        }
      }
    }
  }
  return out;
}
