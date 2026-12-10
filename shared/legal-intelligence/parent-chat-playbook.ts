/**
 * Plain-English explanations of the pinned, reviewed public corpus.
 * These are editorial paraphrases, not model output or findings about a family.
 * The service only shows one when the exact source is available as of the requested date.
 */
import type { SectionRow } from './retrieval';

type Reply = { lead: string; next: string; question?: string };
type Guide = Reply & { guide: string; followUp?: Reply };

const guides = {
  '79': {
    lead: 'If Children’s Aid starts a child protection court case in Ontario, the child’s parent can take part in the case. The law calls that being a “party.” What you can do next depends on what has happened so far.',
    next: 'Write down when Children’s Aid contacted you and what they asked for.',
    question: 'What has Children’s Aid done so far? Leave out names and personal details.',
    guide: 'If you’re not sure whether there’s a court case yet, check whether Children’s Aid gave you court papers. You don’t need to post them here.',
  },
  '88': {
    lead: 'If Children’s Aid brought your child to a place of safety and this rule applies, it must take one of the steps listed in the law within five days, and sooner if it can. A court hearing is one step. Returning the child or making certain care agreements can also count. This rule alone does not tell us whether Children’s Aid missed a deadline in your case.',
    next: 'If this just happened and you don’t know the court date, ask Children’s Aid for it and contact an Ontario child protection lawyer or duty counsel today.',
    question: 'Did Children’s Aid give you a court date or ask you to sign a care agreement? Leave out names.',
    guide: '“Place of safety” is a term in Ontario’s child protection law. The rule applies to certain ways a child is taken into care. It does not cover every time a child stays somewhere else.',
    followUp: {
      lead: 'Five days is the limit for taking one of the steps in this rule. It does not always mean a hearing must happen, and it does not tell us what a judge will decide.',
      next: 'Write down when your child was taken and when Children’s Aid says the next step happened. Show those dates and any court papers to your lawyer or duty counsel promptly.',
    },
  },
  '89': {
    lead: 'A different five-day rule applies if a 16- or 17-year-old was brought to a place of safety with their consent under section 82. Children’s Aid must go to court or return them to the person with custody under a child protection order. It must act sooner if it can.',
    next: 'Ask your lawyer which rule applies and show them the papers for the move.',
    guide: 'This rule is about how the young person was brought to a place of safety. Age alone does not tell you which rule applies.',
  },
  '90': {
    lead: 'At a child protection hearing, the judge decides whether the child needs protection. That is different from asking what should happen next, such as where the child should live.',
    next: 'Check the title of your next hearing on your court papers.',
    guide: 'A claim by Children’s Aid is not the same as a decision made by the judge.',
  },
  '94': {
    lead: 'An “adjournment” means the court puts the hearing off until later. Under this rule, a delay of more than 30 days needs agreement from the people the law lists. It cannot go past 30 days if the court knows a party who isn’t there objects. The court must also make a temporary order about who will care for the child.',
    next: 'Get the written order and check the next court date and the temporary care terms.',
    guide: 'A new date and a temporary care order do not mean the court has made its final decision.',
  },
  '101': {
    lead: 'If the judge finds the child needs protection and decides a court order is needed, the law sets out the kinds of orders the judge can make. The judge looks at what is best for the child and must consider the less disruptive choices described in the law.',
    next: 'Find the name and terms of the order the judge actually made.',
    guide: 'A supervision order and an order placing a child in Children’s Aid care are not the same thing.',
  },
  '102': {
    lead: 'In some child protection cases, the judge can give someone custody instead of making one of the usual protection orders. The judge must find that it’s best for the child. The person must agree and cannot be the child’s foster parent.',
    next: 'Check whether your court papers actually say “section 102.”',
    guide: '“Custody” here is about who legally has care and custody of the child. It does not describe every arrangement between parents.',
  },
  '78': {
    lead: 'A child can have a lawyer in a child protection case. If they don’t have one, the court must consider whether appointing a lawyer would help protect their interests. This rule does not give adult parents their own lawyer automatically.',
    next: 'Look for any part of the order that says the child has been appointed a lawyer.',
    guide: 'The child’s lawyer represents the child, not either parent.',
  },
  '87(8)': {
    lead: 'Ontario’s child protection law generally bars posting information that could identify a child or certain family members in a protection case. Taking the names out may not be enough. There are only limited exceptions.',
    next: 'Don’t post the papers or details that could identify anyone before asking an Ontario lawyer.',
    guide: 'Photos or details about a family can identify a child even when the post does not use their name.',
  },
  '93': {
    lead: 'A judge can consider some reports and statements in a child protection case. Letting a report into court does not mean the judge believes every word. A claim someone makes is not the same as a fact the judge has decided.',
    next: 'Mark the sentence you disagree with and note who saw or heard it firsthand.',
    guide: '“Firsthand” means the person saw or heard it themselves. It’s different from repeating what someone else said.',
    followUp: {
      lead: 'Not just because it is written down. A report may say someone made a claim. That does not show that the judge accepted it as true.',
      next: 'Check the judge’s written reasons for what the judge actually decided.',
    },
  },
  '96': {
    lead: 'In the cases covered by this rule, if the court hasn’t decided whether a child needs protection within three months of the case starting, it must set a hearing date. The rule does not end the case or cancel an order by itself.',
    next: 'Check the court record for when the case started and whether the court set a hearing date.',
    guide: 'Setting a hearing date is not the same as deciding the case.',
  },
  '97': {
    lead: 'When making a child protection order, the court must explain what it ordered and why, including the main evidence it relied on. If the order keeps the child away from the person who cared for them before, the court must explain why the child can’t be properly protected in that person’s care.',
    next: 'Ask for the written order and the judge’s reasons if you don’t have them.',
    guide: 'The order says what you have to follow. The reasons explain why the judge made that order.',
  },
  '98': {
    lead: 'A request from Children’s Aid is not the same as an order from a judge. In a child protection case, a judge can order an assessment if it is needed for the decision and the evidence can’t be obtained another way. An assessment is a check by a qualified person.',
    next: 'Check the written order and show it to your lawyer before deciding how to respond.',
    question: 'Did a judge order the assessment, or did a worker ask for it? Leave out names.',
    guide: 'If a judge ordered it, both the wording of the order and the reason for it matter.',
    followUp: {
      lead: 'Don’t assume it is safe to refuse. If a judge ordered the assessment, the judge may draw a reasonable conclusion from a refusal. A worker’s request alone is not an order under this rule.',
      next: 'Ask a child protection lawyer to check the actual wording before you agree or refuse.',
    },
  },
  '100': {
    lead: 'Before making certain protection orders, the court must look at Children’s Aid’s written plan. The plan must cover what help is proposed, what needs to happen to end care or supervision, and the expected timing.',
    next: 'Ask for the written plan and find the part that says what needs to happen next.',
    guide: 'A plan describes what is proposed. It isn’t the same as the judge’s order.',
  },
  '105': {
    lead: '“Access” means time or contact with your child. After certain orders that remove a child, the court usually grants access to the person who had been caring for the child, unless contact isn’t in the child’s best interests. Other orders, including extended society care, have different rules.',
    next: 'Check the latest written order for the type of order and what it says about visits.',
    question: 'Does your current order say “access,” “visits,” or “contact”? Don’t share the full order here.',
    guide: 'The type of order matters more than whether either side calls the visits “access.”',
    followUp: {
      lead: 'This rule does not promise visits in every case. The type of order and what the judge wrote about contact both matter.',
      next: 'Show the access part of the latest order to your lawyer or duty counsel before changing a visit.',
    },
  },
  'Rule 33(6)': {
    lead: 'At a temporary care and custody hearing, the court usually takes evidence by affidavit unless the judge orders something different. An affidavit is a written statement a person swears or affirms is true. That does not make every statement in it a proven fact.',
    next: 'Check the type of hearing and whether the judge gave different directions for evidence.',
    guide: 'Mark what the writer saw themselves and what they say someone else told them.',
  },
} satisfies Record<string, Guide>;

export type ReviewedParentTopic = keyof typeof guides;
export function isReviewedParentTopic(value: unknown): value is ReviewedParentTopic {
  return typeof value === 'string' && Object.hasOwn(guides, value);
}

export function reviewedParentGuide(row: SectionRow): Guide | null {
  if (!isReviewedParentTopic(row.section_number)) return null;
  const section = row.section_number;
  const isStarter = ['79', '88', '89', '90', '94', '101', '102'].includes(section);
  const authority = isStarter ? 'cyfsa_2017_part_v_starter'
    : section === 'Rule 33(6)' ? 'on_flr_114_99_parent_launch' : 'on_cyfsa_part_v_parent_launch';
  const suffix = section === 'Rule 33(6)' ? 'rule-33-6-2026-09-18'
    : (section === '87(8)' ? '87-8' : section) + '-2026-07-01';
  const url = section === 'Rule 33(6)' ? 'https://www.ontario.ca/laws/regulation/990114' : 'https://www.ontario.ca/laws/statute/17c14';
  return row.section_id === authority + '-' + suffix && row.authority_id === authority && row.source_url === url
    ? guides[section] : null;
}

// Only carry a reviewed topic forward for short questions with no new subject.
// Never bring previous messages, a family name or a document into the answer.
export function reviewedParentFollowUp(words: string, topic: ReviewedParentTopic | null): Reply | null {
  if (!topic) return null;
  const guide: Guide = guides[topic];
  if (/^(?:what (?:does|did) (?:that|it) mean|what do you mean|can you explain (?:that|it)|explain (?:that|it) (?:more simply|again))(?: please)?$/.test(words)) {
    return { ...guide, lead: guide.guide };
  }
  if (/^(?:what (?:can|should|do) i do (?:now|next)|what is my next step)$/.test(words)) return { lead: guide.next, next: guide.guide };
  if (topic === '88' && /^(?:what (?:if|happens if) they (?:miss|missed) it|does that mean court|when (?:do i|will i|is) (?:go to )?court|how long do they have)$/.test(words)) return guide.followUp ?? null;
  if (topic === '98' && /^(?:can i (?:say no|refuse)|do i have to (?:do it|agree)|what if i refuse)$/.test(words)) return guide.followUp ?? null;
  if (topic === '93' && /^(?:is that (?:proof|a fact)|does that prove it|does (?:that|it) count as proof)$/.test(words)) return guide.followUp ?? null;
  if (topic === '105' && /^(?:can they stop (?:them|it|the visits)|does that mean i get visits)$/.test(words)) return guide.followUp ?? null;
  return null;
}

const answerToRightsQuestion = /^(?:they took (?:away )?(?:my|our) (?:child|kid|kids|son|daughter|baby|children)|(?:my|our) (?:child|kid|kids|son|daughter|baby|children) (?:was|were|got) taken)\s*(?:today|yesterday|last night)?$/;

export function reviewedParentContextualTopic(words: string, previous: ReviewedParentTopic | null): ReviewedParentTopic | null {
  // A short answer to our explicit “What has Children’s Aid done?” question.
  return previous === '79' && answerToRightsQuestion.test(words) ? '88' : null;
}

export function mightUseReviewedParentContext(words: string): boolean {
  return answerToRightsQuestion.test(words) ||
    Object.keys(guides).some(topic => reviewedParentFollowUp(words, topic as ReviewedParentTopic) !== null);
}

export function reviewedParentIntent(words: string): ReviewedParentTopic | null {
  if (/^(?:what (?:are|r) (?:my|our) rights|what rights do (?:i|we) have)(?: as (?:a parent|parents))?(?: (?:with|when dealing with|against) (?:cas|children s aid(?: society)?))?$/.test(words)) return '79';
  if (/\b(?:my|the|their|other) (?:ex|spouse|husband|wife|boyfriend|girlfriend|other parent|child s (?:dad|mom))\b/.test(words) &&
      !/\b(?:cas|children s aid|child protection|social services)\b/.test(words)) return null;
  if (/\b(?:16|17) (?:year old|years old|with consent)\b/.test(words) && /\b(?:consent|agreed|agrees)\b/.test(words)) return '89';
  if (/\b(?:psychological|mental health|psychiatric|parenting) (?:evaluation|assessment)\b/.test(words) &&
      /\b(?:cas|children s aid|judge|court|worker|made me|do i have to|say no)\b/.test(words)) return '98';
  if (/\b(?:visit|visits|see|contact) (?:with |to her |to him )?(?:my (?:child|kids?|son|daughter|baby|children)|them)\b/.test(words) &&
      /\b(?:cas|children s aid|taken|took|removed|foster care|court order)\b/.test(words)) return '105';
  if (/\b(?:was not|wasn t|were not|weren t) (?:taken|removed)\b|\b(?:did not|didn t) (?:take|remove)\b/.test(words) &&
      /\b(?:first hearing|court|go to court)\b/.test(words)) return '90';
  if (/\b(?:first (?:court date|hearing)|five days|5 days)\b/.test(words) && /\b(?:court|hear|hearing|cas|children s aid|taken|removed)\b/.test(words)) return '88';
  const removal = /\b(?:took|taken|removed|picked up) (?:away )?(?:my|our|the) (?:child|kid|kids|son|daughter|baby|children)\b|\b(?:my|our) (?:child|kid|kids|son|daughter|baby|children) (?:was|were|got) (?:taken|removed)\b/.test(words);
  if (removal && /\b(?:cas|children s aid|court|judge|foster care|hearing)\b/.test(words)) return '88';
  if (/\b(?:report|affidavit|paperwork|worker|cas)\b/.test(words) &&
      /\b(?:prove|proves|proof|evidence|judge believe|says i did)\b/.test(words)) return '93';
  if (/\b(?:judge|court)\b/.test(words) && /\b(?:why (?:the judge|the court)|give (?:me |us )?reasons|explain (?:the|their) (?:decision|order))\b/.test(words)) return '97';
  return null;
}
