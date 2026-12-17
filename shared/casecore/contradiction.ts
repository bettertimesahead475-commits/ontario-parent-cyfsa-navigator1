/**
 * Typing the difference between two statements before anything is called a contradiction.
 * Ported from FairFile casecore/contradiction.py (c0aef9c).
 *
 * Two passages that differ are not necessarily contradictory. They may describe different occasions (changed
 * circumstances), different people's memory of one event, an opinion against a recorded fact, a typing error in a
 * date, or a gap the record does not explain. Only statements about the same event that cannot both be true are a
 * direct contradiction. These are deterministic signals; they can only make a claimed contradiction weaker, never
 * create one.
 */
import { datesIn } from './dates';
import { words } from './text';

export type DifferenceType =
  | 'direct_contradiction' | 'different_recollection' | 'different_observation' | 'changed_circumstances'
  | 'opinion_difference' | 'apparent_inconsistency' | 'clerical_error' | 'missing_context';

export const DIFFERENCE_TYPES: Record<DifferenceType, { label: string; explanation: string }> = {
  direct_contradiction: { label: 'Direct contradiction', explanation: 'they describe the same event and cannot both be true' },
  different_recollection: { label: 'Different recollections', explanation: 'two people remember or report the same event differently' },
  different_observation: { label: 'Different observations', explanation: 'each describes what they saw or did at a different time or place' },
  changed_circumstances: { label: 'Changed circumstances', explanation: 'they describe different dates or occasions, so both can be accurate' },
  opinion_difference: { label: 'Difference of opinion', explanation: 'one side is an opinion or concern, not a recorded fact' },
  apparent_inconsistency: { label: 'Apparent inconsistency', explanation: 'they look inconsistent, but the record does not show whether they describe the same thing' },
  clerical_error: { label: 'Possible clerical error', explanation: 'the difference looks like a typing error in a date or number' },
  missing_context: { label: 'Missing context', explanation: 'one side refers to something the record does not contain' },
};

const NEG = new Set(['no', 'not', 'never', 'none', 'nothing', 'without', 'denied', 'denies', 'deny', 'unfounded', 'unsubstantiated', 'verbal', 'nil', "n't"]);
const OPINION = /\b(i believe|believes?|believed|in my (view|opinion)|it is my (belief|view|opinion)|appear(s|ed)?|seem(s|ed)?|concern(s|ed)?|worr(y|ied)|likely|unlikely|may have|might|could|suspect(s|ed)?|it is felt|impression)\b/i;
const REPORTED = /\b(said|says|stated|states|told|reported|recalls?|recalled|advised|explained|claimed|alleged|indicated|according to|disclosed)\b/i;
const MATERIAL = /\b(physical|assault|hit|struck|punch|kick|injur|bruis|weapon|knife|gun|drug|alcohol|intoxicat|impair|sexual|apprehen|place of safety|police|charge|arrest|hospital|threat|choke|strangl|neglect|abandon|unsupervised|court|order|access|custody)/i;
const NUM = /\b\d+(?:\.\d+)?\b/g;
/** Word pairs where one statement saying one and the other saying the other is a flat conflict (left arm / right arm). */
const OPPOSITES: [string, string][] = [
  ['left', 'right'], ['morning', 'evening'], ['morning', 'afternoon'], ['inside', 'outside'], ['alone', 'supervised'],
  ['before', 'after'], ['present', 'absent'], ['open', 'closed'], ['clean', 'dirty'], ['sober', 'intoxicated'],
  ['gauche', 'droite'], ['matin', 'soir'],
];
function opposed(a: Set<string>, b: Set<string>): boolean {
  return OPPOSITES.some(([x, y]) => (a.has(x) && !a.has(y) && b.has(y) && !b.has(x)) || (a.has(y) && !a.has(x) && b.has(x) && !b.has(y)));
}
/**
 * Words that say a situation has changed since an earlier point ("has since moved", "no longer lives there"). A passage
 * that says so describes a later state of affairs, so it does not contradict an earlier passage about how things were.
 */
const CHANGE = /\b(no longer|not anymore|any ?more|ha(s|ve|d) since|since (then|moved|left)|subsequently|(has|have|had) (now )?(moved|relocated|left|separated|ended|stopped|completed|started|begun|installed|repaired)|now (lives?|resides?|living|residing|attends?|works?)|currently (lives?|resides?|living|residing)|n'(habite|vit|réside) plus|ne (vit|réside|habite) plus|a depuis|ont depuis|désormais|dorénavant)\b/i;
const STOP = new Set(('the a an and or of to in on at for with by was were is are be been that this it he she they his her their them i my me we our '
  + 'you your as from had has have did do does').split(' '));

const content = (s: string) => new Set(words(s).filter(w => !STOP.has(w) && w.length > 1));

export function overlap(a: string, b: string): number {
  const wa = content(a); const wb = content(b);
  let shared = 0;
  wa.forEach(w => { if (wb.has(w)) shared++; });
  return shared / Math.max(1, Math.min(wa.size, wb.size));
}

const parse = (d: string) => ({ y: +d.slice(0, 4), m: +d.slice(5, 7), d: +d.slice(8, 10) });

function clerical(d1: string, d2: string): boolean {
  const a = parse(d1); const b = parse(d2);
  if (a.y === b.y && a.m === b.d && a.d === b.m) return true; // day and month swapped
  if (a.m === b.m && a.d === b.d && Math.abs(a.y - b.y) === 1) return true; // year typed wrong
  const pad = (n: number) => String(n).padStart(2, '0').split('').sort((x, y) => x.localeCompare(y)).join('');
  if (a.y === b.y && a.m === b.m && pad(a.d) === pad(b.d)) return true; // digits transposed (12 / 21)
  const s1 = d1.replace(/-/g, ''); const s2 = d2.replace(/-/g, '');
  let diff = 0;
  for (let i = 0; i < Math.min(s1.length, s2.length); i++) if (s1[i] !== s2[i]) diff++;
  const days = Math.abs(Date.UTC(a.y, a.m - 1, a.d) - Date.UTC(b.y, b.m - 1, b.d)) / 86_400_000;
  return diff === 1 && days > 3;
}

export interface Statement { text: string; date?: string | null; author?: string | null }
export interface Difference { type: DifferenceType; label: string; explanation: string; material: 'low' | 'medium' | 'high'; signals: string[] }

export function classify(a: Statement, b: Statement): Difference {
  // A paragraph's own number ("2.", "(b)") is not part of what it says.
  const unnumber = (t: string) => t.replace(/^\s*(?:\(?[0-9a-z]{1,3}[.)])\s+/i, '');
  const ta = unnumber(a.text || ''); const tb = unnumber(b.text || '');
  const da = datesIn(ta, false); if (a.date) da.add(a.date);
  const db = datesIn(tb, false); if (b.date) db.add(b.date);
  const ov = overlap(ta, tb);
  const signals = [`word_overlap=${ov.toFixed(2)}`];
  let kind: DifferenceType | null = null;
  const shared = [...da].some(d => db.has(d));
  if (da.size && db.size && !shared) {
    const pairs = [...da].flatMap(x => [...db].map(y => [x, y] as const));
    if (ov >= 0.5 && pairs.some(([x, y]) => clerical(x, y))) { kind = 'clerical_error'; signals.push('dates_differ_by_typing_pattern'); }
    else if (ov >= 0.6) { kind = 'apparent_inconsistency'; signals.push('same_event_different_date'); }
    else { kind = 'changed_circumstances'; signals.push('different_dates'); }
  }
  if (kind === null && CHANGE.test(ta) !== CHANGE.test(tb) && ov < 0.6) { kind = 'changed_circumstances'; signals.push('later_change_stated'); }
  if (kind === null) {
    const oa = OPINION.test(ta); const ob = OPINION.test(tb);
    const ca = content(ta); const cb = content(tb);
    const na = [...ca].some(w => NEG.has(w)) || ta.includes("n't");
    const nb = [...cb].some(w => NEG.has(w)) || tb.includes("n't");
    const yearsA = new Set([...da].map(d => d.slice(0, 4))); const yearsB = new Set([...db].map(d => d.slice(0, 4)));
    const numsA = new Set((ta.match(NUM) ?? []).filter(n => !yearsA.has(n)));
    const numsB = new Set((tb.match(NUM) ?? []).filter(n => !yearsB.has(n)));
    const numsDiffer = numsA.size > 0 && numsB.size > 0 && (numsA.size !== numsB.size || [...numsA].some(n => !numsB.has(n)));
    const sameAuthor = !!a.author && a.author === b.author;
    const reported = REPORTED.test(ta) && REPORTED.test(tb);
    const flip = opposed(ca, cb);
    if (oa || ob) { kind = 'opinion_difference'; signals.push(oa !== ob ? 'opinion_vs_fact' : 'two_opinions'); }
    else if (ov >= 0.3 && (na !== nb || numsDiffer || flip)) {
      if (reported && !sameAuthor && a.author !== b.author && !flip) { kind = 'different_recollection'; signals.push('accounts_by_different_people'); }
      else { kind = 'direct_contradiction'; signals.push(flip ? 'opposite_details' : na !== nb ? 'negation_flip' : 'numbers_differ'); }
    } else if (ov < 0.2) { kind = 'missing_context'; signals.push('little_common_subject'); }
    else if (reported && a.author !== b.author) { kind = 'different_recollection'; signals.push('accounts_by_different_people'); }
    else kind = 'apparent_inconsistency';
  }
  const material = kind === 'clerical_error' ? 'low' : MATERIAL.test(ta) || MATERIAL.test(tb) ? 'high' : 'medium';
  return { type: kind, ...DIFFERENCE_TYPES[kind], material, signals };
}

/** Only these types are shown as contradictions; the others are differences with their explanation. */
export function isContradiction(kind: DifferenceType): boolean {
  return kind === 'direct_contradiction' || kind === 'different_recollection' || kind === 'apparent_inconsistency';
}

/** Types that make a claimed contradiction weaker: both statements can be accurate. */
export const DOWNGRADE: ReadonlySet<DifferenceType> = new Set(['changed_circumstances', 'clerical_error', 'opinion_difference', 'different_observation']);
