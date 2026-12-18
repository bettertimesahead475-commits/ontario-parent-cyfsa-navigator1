/**
 * Question-aware evidence selection for the case assistant. Ported from FairFile casecore/questions.py (c0aef9c).
 *
 * A narrow question ("what time did the worker arrive on Feb 4?") is answered from the best-matching passages. A broad
 * question ("what exactly is CAS alleging?", "did CAS overstep?", "what happened?") needs coverage of the whole case,
 * so it is expanded with the vocabulary the documents use and passages are drawn from every document. Follow-up
 * questions ("what about the second one?") carry the previous user turns into the search.
 */
export type QuestionKind = 'allegations' | 'authority' | 'timeline' | 'summary' | 'contradictions';

const KINDS: Record<QuestionKind, RegExp> = {
  allegations: /\b(accus\w*|alleg\w*|concerns?\b|what (are|is) (they|cas|the society|the agency|the worker)\s+(saying|claiming)|why (did|are|is) (cas|they|the society)\b.*(involved|take|took|apprehend)|in need of protection|what did i do)/i,
  authority: /\b(overst\w*|go(ne|ing)? too far|went too far|(have|had) the right|allowed to|legal(ly)?|lawful|unlawful|violat\w*|breach\w*|without (a )?warrant|power|authority|charter|due process|my rights|can they|could they)\b/i,
  timeline: /\b(timeline|chronolog\w*|what happened|sequence|when did|order of events|history of)\b/i,
  summary: /\b(summar\w*|overview|everything|whole case|big picture|explain (my|the|this) case|where do i stand|strengths?|weakness\w*)\b/i,
  contradictions: /\b(contradict\w*|inconsisten\w*|lie|lied|lying|wrong|false|not true|untrue|conflict\w*)\b/i,
};

export const EXPAND: Record<QuestionKind, string> = {
  allegations: 'allegation alleged concern concerns risk protection reported report referral neglect abuse harm physical emotional supervision '
    + 'exposure domestic violence substance alcohol drug injury bruise unsafe verified substantiated eligibility',
  authority: 'apprehension apprehended place of safety warrant without warrant consent authority removed removal court brought '
    + 'five days hearing order interim temporary care access interview disclosure notice served rights counsel lawyer',
  timeline: 'on date attended visit visited contacted called met interviewed police occurrence report incident hearing court',
  summary: 'allegation concern risk protection order hearing apprehension plan recommendation finding',
  contradictions: 'stated said reported denied indicated recorded noted observed',
};

const FOLLOW_UP = /^\s*(and|but|what about|how about|also|then|so|why|ok(ay)?|that|this|those|it|they|the (first|second|third|last|other) one)\b/i;

export function kinds(question: string): QuestionKind[] {
  return (Object.keys(KINDS) as QuestionKind[]).filter(k => KINDS[k].test(question || ''));
}

export function isFollowUp(question: string): boolean {
  return FOLLOW_UP.test(question || '') || (question || '').split(/\s+/).filter(Boolean).length < 8;
}

export function isBroad(question: string): boolean {
  return kinds(question).length > 0;
}

/** The search query: the question, its kind's vocabulary, and (for follow-ups or short questions) the last two user turns. */
export function queryFor(question: string, previousUserTurns: string[]): string {
  const q = question || '';
  const extra = kinds(q).map(k => EXPAND[k]).join(' ');
  const prev = previousUserTurns.length && isFollowUp(q) ? previousUserTurns.slice(-2).map(t => t.slice(0, 600)).join(' ') : '';
  return [q, prev, extra].filter(Boolean).join(' ');
}
