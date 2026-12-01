/**
 * Plain-language articles. WITHHELD: not published until every legal point is checked against the official
 * text (owner decision: unverified legal content stays unpublished). See PUBLISHED_LEARN_ARTICLES below.
 * Inline syntax (rendered by LearnArticlePage):
 *   {{label|74}}  link to CYFSA section 74 on Ontario e-Laws (anchor from CYFSA_ANCHORS)
 *   **bold**
 * Every "s. N" reference must be written as a {{...}} link; every "quoted" passage must appear word for word in the
 * statute (both enforced by learnArticles.test.ts against legal-reference/CYFSA_full_text_*.txt).
 */
export const CYFSA_URL = "https://www.ontario.ca/laws/statute/17c14";
export const CYFSA_CITATION = "Child, Youth and Family Services Act, 2017, S.O. 2017, c. 14, Sched. 1";
export const SOURCES_CHECKED = "Not verified online";
export const SOURCES_CHECKED_NOTE =
  "Quotations were compared with the copy of the Act held in the project's legal-reference folder. " +
  "The official e-Laws page could not be read to confirm them, and its section anchors could not be confirmed. " +
  "Each reference gives the section number and links to the statute as a whole.";

/**
 * Section anchors on the CYFSA e-Laws page are NOT verified (they did not resolve when checked).
 * Links therefore go to the statute page itself, and the section number is shown beside every link.
 */
export const CYFSA_ANCHORS: Record<string, string> = {};
export const sectionUrl = (_section: string) => CYFSA_URL;

export type Block =
  | { type: "h2"; text: string }
  | { type: "p"; text: string }
  | { type: "ul" | "ol"; items: string[] }
  | { type: "table"; head: string[]; rows: string[][] }
  | { type: "note"; text: string };

export interface LearnArticle {
  slug: string;
  title: string;
  description: string;
  h1: string;
  sections: string[];
  blocks: Block[];
  limits: string[];
}

const LAO = "Legal Aid Ontario (1-800-668-8258)";

export const LEARN_ARTICLES: LearnArticle[] = [
  {
    slug: "child-in-need-of-protection",
    title: "What \"Child in Need of Protection\" Means in Ontario (CYFSA s. 74(2))",
    description: "The grounds a children's aid society must rely on under CYFSA s. 74(2), in plain language, and the orders a court can make under s. 101 if a ground is found.",
    h1: "What \"child in need of protection\" means in Ontario",
    sections: ["74", "100", "101", "102"],
    blocks: [
      { type: "p", text: "When a children's aid society (CAS) takes a case to court, the first legal question is whether the child is \"in need of protection.\" The Child, Youth and Family Services Act, 2017 (CYFSA) answers that with a list of grounds in {{s. 74(2)|74}}. Knowing which ground the society relies on tells you what it is trying to prove, and what your evidence needs to answer." },
      { type: "h2", text: "The grounds are a set list" },
      { type: "p", text: "{{Section 74(2)|74}} begins: \"A child is in need of protection where,\" and then lists clauses (a) to (o). This table groups them in plain language. The exact wording of each clause matters, so read it on e-Laws." },
      { type: "table", head: ["Group", "Clauses of s. 74(2)", "In plain language"], rows: [
        ["Physical harm", "{{(a), (b)|74}}", "The child **has suffered** physical harm, or there is **a risk that the child is likely to suffer** it, caused by the person in charge of the child, or by that person's failure to care for, supervise or protect the child, or a pattern of neglect."],
        ["Sexual abuse or exploitation", "{{(c), (d), (d.1), (d.2)|74}}", "Sexual abuse or exploitation, or a risk of it. This includes cases where the person in charge \"knows or should know of the possibility\" and fails to protect the child, and child sex trafficking."],
        ["Medical treatment", "{{(e)|74}}", "The child needs treatment for physical harm or suffering and the parent or person in charge does not provide it or access to it, or, where the child cannot consent to treatment under the Health Care Consent Act, 1996 and the parent is the child's substitute decision-maker, the parent refuses or is unavailable or unable to consent."],
        ["Emotional harm", "{{(f), (g), (h), (i)|74}}", "Emotional harm shown by serious anxiety, depression, withdrawal, self-destructive or aggressive behaviour, or delayed development, or a risk of it. Under (f) and (h), the harm or risk results from the parent's actions, failure to act or pattern of neglect. Under (g) and (i), the harm or risk exists and the parent does not provide services or treatment or access to them, or (where the child cannot consent to treatment) refuses or is unavailable or unable to consent to it."],
        ["Developmental condition", "{{(j)|74}}", "A mental, emotional or developmental condition that, if not remedied, could seriously impair the child's development, and the parent does not provide treatment or access to it, or (where the child cannot consent to treatment) refuses or is unavailable or unable to consent to it."],
        ["Parent unavailable", "{{(k)|74}}", "The parent has died or is unavailable and has not made adequate provision for the child's care, or the child is in a residential placement and the parent refuses or is unable or unwilling to resume care."],
        ["Children under 12 who harm others", "{{(l), (m)|74}}", "A child younger than 12 has seriously harmed a person or property and needed services are not provided, or has done harm more than once with the encouragement of, or because of poor supervision by, the person in charge."],
        ["By consent", "{{(n)|74}}", "The parent is unable to care for the child and the child is brought before the court with the parent's consent (and the child's consent if 12 or older)."],
        ["Youth 16 or 17", "{{(o)|74}}", "The child is 16 or 17 and \"a prescribed circumstance or condition exists\" (the circumstances are set by regulation)."],
      ] },
      { type: "p", text: "Two points matter in most cases:" },
      { type: "ul", items: [
        "**Harm that happened versus risk of harm.** Some clauses are about harm the child \"has suffered.\" Others are about \"a risk that the child is likely to suffer\" harm in the future. Check which clause the society's application names.",
        "**Who caused or failed to prevent it.** Most clauses connect the harm to the parent or \"the person having charge of the child,\" through their actions, failure to act, or a pattern of neglect.",
      ] },
      { type: "h2", text: "What the court can order if a ground is found" },
      { type: "p", text: "A finding is not the end of the case. Under {{s. 101(1)|101}}, the court must also be \"satisfied that intervention through a court order is necessary to protect the child in the future.\" If it is, it makes one of these orders, or a custody order under {{s. 102|102}}, \"in the child's best interests\":" },
      { type: "ol", items: [
        "**Supervision order:** the child is placed with a parent or another person, supervised by the society, \"for a specified period of at least three months and not more than 12 months\" ({{s. 101(1), para. 1|101}}).",
        "**Interim society care:** the child is placed in the society's care \"for a specified period not exceeding 12 months\" ({{s. 101(1), para. 2|101}}).",
        "**Extended society care** ({{s. 101(1), para. 3|101}}).",
        "**Interim society care followed by supervision** ({{s. 101(1), para. 4|101}}).",
      ] },
      { type: "p", text: "Before making these orders, the court must \"obtain and consider a plan for the child's care prepared in writing by the society\" ({{s. 100|100}}). See our article on the plan of care." },
      { type: "h2", text: "Practical steps" },
      { type: "ul", items: [
        "Ask for the society's application and note which clause or clauses of {{s. 74(2)|74}} it names.",
        "For each clause, list what the society says happened and what you can show in response, such as documents, dates and witnesses.",
        "Keep your own notes separate from what other people told you, and write down dates.",
        `Get legal advice early. ${LAO} can tell you whether you qualify for help.`,
      ] },
    ],
    limits: [
      "This article summarizes the statute only. It does not explain how courts have interpreted each clause, the burden or standard of proof, or the best-interests factors in s. 74(3).",
      "The circumstances for clause (o) are set by regulation, which this article does not summarize.",
      "Section 101 has further rules (for example, about time limits on society care and the court's reasons) that are not covered here.",
    ],
  },
  {
    slug: "five-day-rule-cyfsa-s-88",
    title: "CAS Took My Child: What Must Happen Within Five Days (CYFSA s. 88)",
    description: "When a child is brought to a place of safety in Ontario, CYFSA s. 88 sets a five-day outer limit. What the section requires, how removal works under s. 81, and what parents can prepare.",
    h1: "CAS took my child: what must happen within five days",
    sections: ["81", "88", "90"],
    blocks: [
      { type: "p", text: "When a child protection worker removes a child from home, the Act calls it bringing the child \"to a place of safety.\" Section {{88|88}} sets a firm outer time limit on what must happen next." },
      { type: "h2", text: "How a child can be brought to a place of safety (s. 81)" },
      { type: "ul", items: [
        "**With a warrant ({{s. 81(2)|81}}).** A justice of the peace may issue a warrant if satisfied, on a worker's sworn information, that there are reasonable and probable grounds to believe the child is younger than 16, is in need of protection, and \"a less restrictive course of action is not available or will not protect the child adequately.\"",
        "**By court order ({{s. 81(4)|81}}).** On a person's application, with notice to the society, the court may order the child brought before the court or to a place of safety, if the conditions in that subsection are met.",
        "**Without a warrant ({{s. 81(7)|81}}).** A worker who believes on reasonable and probable grounds that the child is in need of protection, is younger than 16, and that \"there would be a substantial risk to the child's health or safety during the time necessary\" to get a hearing or a warrant \"may without a warrant bring the child to a place of safety.\"",
      ] },
      { type: "p", text: "The section also lets a worker call for police help ({{s. 81(8)|81}}), enter premises, by force if necessary ({{s. 81(6) and (10)|81}}), and authorize a medical examination where a parent's consent would otherwise be required ({{s. 81(9)|81}})." },
      { type: "h2", text: "The five-day limit (s. 88)" },
      { type: "p", text: "Section {{88|88}} says that \"As soon as practicable, but in any event within five days after a child is brought to a place of safety\" (under {{s. 81|81}} and certain other provisions), one of these must happen:" },
      { type: "ul", items: [
        "the matter is brought before a court for a child protection hearing under {{s. 90(1)|90}};",
        "the child is returned to the person who last had charge of the child or, if a custody order for the child is enforceable in Ontario, to the person entitled to custody under that order;",
        "for a child under an extra-provincial child protection order, the child is returned to the authority or person named in that order;",
        "a temporary care agreement is made under {{s. 75(1)|75}}; or",
        "an agreement is made under {{s. 77|77}} (agreements with 16 and 17 year olds).",
      ] },
      { type: "p", text: "Two points parents often miss:" },
      { type: "ul", items: [
        "**\"As soon as practicable\" comes first.** Five days is the latest point, not the target.",
        "**Going to court is not the final decision.** Under {{s. 90(1)|90}}, the court \"shall hold a hearing to determine the issue\" of whether the child is in need of protection, and make an order under {{s. 101|101}}.",
      ] },
      { type: "h2", text: "What you can prepare in those days" },
      { type: "p", text: "These are practical suggestions, not legal requirements:" },
      { type: "ul", items: [
        "Write down what happened during the removal while you remember it: date, time, who was there, what was said, and any document you were shown.",
        "Gather records about the child that may be useful, such as school and medical information.",
        "List relatives or friends who could care for the child or help with visits.",
        "Ask the worker, in writing, when and where the matter will be in court.",
        `Contact a lawyer or ${LAO} before the first court date.`,
      ] },
    ],
    limits: [
      "Section 88 does not say how the five days are counted (for example, weekends and holidays). Ask a lawyer how the period applies to your dates.",
      "Different time rules apply to 16 and 17 year olds (s. 89), and adjournments are governed by s. 94. Neither is summarized here.",
      "This article does not cover what happens at the first court appearance or temporary care orders.",
    ],
  },
  {
    slug: "cas-plan-of-care",
    title: "The Society's Plan of Care: What CYFSA s. 100 Requires",
    description: "Before certain CAS court orders, CYFSA s. 100 requires the society's written plan of care. What the plan must include, clause by clause, and how parents can use it.",
    h1: "The society's plan of care: what section 100 requires",
    sections: ["100", "101", "102", "114", "116"],
    blocks: [
      { type: "p", text: "If a children's aid society asks the court for a supervision order, society care, or certain other orders, it has to put its plan in writing. Section {{100|100}} of the CYFSA says what that plan must contain. The plan states what the society says needs to change, and how it will decide its involvement can end." },
      { type: "h2", text: "When the plan is required" },
      { type: "p", text: "The court \"shall, before making an order under section 101, 102, 114 or 116, obtain and consider a plan for the child's care prepared in writing by the society\" ({{s. 100|100}}). These include the protection orders in {{s. 101|101}} (supervision, interim society care, extended society care), custody orders under {{s. 102|102}}, and orders on later status reviews ({{ss. 114|114}} and {{116|116}})." },
      { type: "h2", text: "What the plan must include" },
      { type: "table", head: ["Clause", "The plan must include", "Questions a parent can ask"], rows: [
        ["{{s. 100(a)|100}}", "\"a description of the services to be provided to remedy the condition or situation on the basis of which the child was found to be in need of protection\"", "Which services, from whom, and when do they start? How do they match the concern?"],
        ["{{s. 100(b)|100}}", "\"a statement of the criteria by which the society will determine when its care or supervision is no longer required\"", "What exactly must be shown, and how will it be measured?"],
        ["{{s. 100(c)|100}}", "\"an estimate of the time required to achieve the purpose of the society's intervention\"", "Is the estimate realistic, given wait times for the services named?"],
        ["{{s. 100(d)(i)|100}}", "where the society \"proposes to remove or has removed the child from a person's care\": \"an explanation of why the child cannot be adequately protected while in the person's care, and a description of any past efforts to do so\"", "Which past efforts are described, and are they accurate?"],
        ["{{s. 100(d)(ii)|100}}", "in the same situation: \"a statement of what efforts, if any, are planned to maintain the child's contact with the person\"", "What contact is planned, how often, and where?"],
        ["{{s. 100(e)|100}}", "where the society proposes to remove or has removed the child permanently: \"a description of the arrangements made or being made for the child's long-term stable placement\"", "Where would the child live long term, and with whom?"],
        ["{{s. 100(f)|100}}", "\"a description of the arrangements made or being made to recognize the importance of the child's culture and to preserve the child's heritage, traditions and cultural identity\"", "What is planned for the child's culture, language and community?"],
      ] },
      { type: "h2", text: "Using the plan" },
      { type: "p", text: "These are practical suggestions, not legal requirements:" },
      { type: "ul", items: [
        "Ask for the plan in writing and keep every version.",
        "Compare the services in clause (a) with the concern the court found. If a service does not seem to relate to it, ask why.",
        "Track the criteria in clause (b). Keep dated proof of each step you complete, such as attendance letters and certificates.",
        "If the plan seems to leave out something the section requires, raise it with your lawyer.",
      ] },
    ],
    limits: [
      "Section 100 lists what the plan must include. It does not say what happens if a plan leaves something out; that is a question for your lawyer.",
      "Children in care also have plans of care under other parts of the Act and its regulations. This article covers only the court plan in s. 100.",
    ],
  },
  {
    slug: "access-orders-cas",
    title: "Visits With Your Child in CAS Care: Access Orders Under CYFSA s. 104",
    description: "How access (visits and contact) works under CYFSA s. 104 when a child is in a children's aid society's care or supervision: what the court can order, who can apply, notice, and the limits.",
    h1: "Visits with your child in CAS care: access orders",
    sections: ["104", "105"],
    blocks: [
      { type: "p", text: "In the CYFSA, visits and other contact are called \"access.\" Section {{104|104}} lets the court make, change or end access orders, and says who can ask." },
      { type: "h2", text: "What the court can do (s. 104(1))" },
      { type: "p", text: "The court \"may, in the child's best interests,\" when making an order under the child protection part of the Act or on an application, \"make, vary or terminate an order respecting a person's access to the child or the child's access to a person, and may impose such terms and conditions on the order as the court considers appropriate\" ({{s. 104(1)|104}})." },
      { type: "ul", items: [
        "**The test is the child's best interests.**",
        "**Access runs both ways:** a person's access to the child, and the child's access to a person.",
        "**The court can add terms and conditions** to an access order.",
      ] },
      { type: "h2", text: "Who can apply (s. 104(2))" },
      { type: "p", text: "Where a child is in a society's care and custody or supervision, these may apply \"at any time\" ({{s. 104(2)|104}}):" },
      { type: "ol", items: [
        "the child;",
        "any other person, \"including a sibling of the child\" and, for a First Nations, Inuk or Métis child, a representative chosen by each of the child's bands and communities;",
        "the society.",
      ] },
      { type: "h2", text: "Notice (s. 104(3) and (4))" },
      { type: "p", text: "A person applying under paragraph 2 must give notice to the society ({{s. 104(3)|104}}). A society making or receiving an application must give notice to the child (subject to {{s. 79(4) and (5)|79}}), the child's parent, the person caring for the child, and, for a First Nations, Inuk or Métis child, a representative chosen by each of the child's bands and communities ({{s. 104(4)|104}})." },
      { type: "h2", text: "Limits on access applications" },
      { type: "ul", items: [
        "**Youth 16 or older:** \"No order respecting access to a person 16 or older shall be made under subsection (1) without the person's consent\" ({{s. 104(5)|104}}).",
        "**Six-month wait:** a person other than the society cannot apply within six months of certain events, such as a protection order under {{s. 101|101}} or the end of their previous access application, whichever is later ({{s. 104(6)|104}}).",
        "**Adoption placement:** no one can apply where the child is in extended society care, has been placed in a home for adoption, and still lives there ({{s. 104(7)|104}}).",
        "**Removal from a parent's care:** further access rules apply when an order removes a child from the person who had charge of them ({{s. 105|105}}).",
      ] },
      { type: "h2", text: "Practical steps" },
      { type: "p", text: "These are practical suggestions, not legal requirements:" },
      { type: "ul", items: [
        "Keep a simple log of each visit: date, length, who supervised, what went well, and any concern raised.",
        "If a visit is cancelled, note who cancelled it and why.",
        `If you want more or different access, ask a lawyer or ${LAO} whether an application under {{s. 104(2)|104}} fits your situation.`,
      ] },
    ],
    limits: [
      "This article does not summarize s. 105 (access after a child is removed, including in extended society care) or how access is usually handled at the temporary care stage.",
      "Access in family cases that do not involve a society is governed by other laws.",
    ],
  },
  {
    slug: "appeal-child-protection-order",
    title: "Appealing a Child Protection Order in Ontario (CYFSA s. 121)",
    description: "Who can appeal an Ontario child protection order under CYFSA s. 121, which court hears it, the 10-day stay, and other rules in the section. Deadlines are set by court rules, so get legal advice quickly.",
    h1: "Appealing a child protection order in Ontario",
    sections: ["121", "79", "98"],
    blocks: [
      { type: "note", text: "Appeals have strict deadlines. They are set by court rules, not by this section of the Act. If you are thinking about an appeal, contact a lawyer or Legal Aid Ontario (1-800-668-8258) right away." },
      { type: "p", text: "Section {{121|121}} of the CYFSA says who can appeal an order made in a child protection case, which court hears it, and what happens to the child's care while it is pending." },
      { type: "h2", text: "Who can appeal (s. 121(1))" },
      { type: "ul", items: [
        "the child, if entitled to participate in the proceeding under {{s. 79(6)|79}};",
        "\"any parent of the child\";",
        "\"the person who had charge of the child immediately before intervention under this Part\";",
        "a Director or local director; or",
        "for a First Nations, Inuk or Métis child, any of those people or a representative chosen by each of the child's bands and communities.",
      ] },
      { type: "p", text: "Exception: {{s. 121(1)|121}} \"does not apply to an order for an assessment under section 98\" ({{s. 121(2)|121}}; see {{s. 98|98}})." },
      { type: "h2", text: "Which court hears it (s. 121(2.1))" },
      { type: "ul", items: [
        "Order made at the **Ontario Court of Justice**: appeal to the **Superior Court of Justice**.",
        "Order made at the **Family Court of the Superior Court of Justice**: appeal to the **Divisional Court**.",
      ] },
      { type: "p", text: "The appeal is heard \"in the county or district in which the order appealed from was made\" ({{s. 121(7)|121}})." },
      { type: "h2", text: "The child's care while the appeal is pending (s. 121(3) and (4))" },
      { type: "p", text: "When a decision about a child's care and custody is appealed, \"execution of the decision shall be stayed for the 10 days immediately following service of the notice of appeal on the court that made the decision\" ({{s. 121(3)|121}}). If the child was in the society's care and custody when the decision was made, the child stays in the society's care until the 10 days end or the appeal court makes a temporary order, whichever is earlier. The appeal court may make a temporary order for the child's care and custody, in the child's best interests, until the appeal is decided ({{s. 121(4)|121}})." },
      { type: "h2", text: "Other rules in the section" },
      { type: "ul", items: [
        "**New evidence:** \"The court may receive further evidence relating to events after the appealed decision\" ({{s. 121(6)|121}}).",
        "**Adoption:** \"No extension of the time for an appeal shall be granted where the child has been placed for adoption\" ({{s. 121(5)|121}}).",
      ] },
      { type: "h2", text: "Practical steps" },
      { type: "p", text: "These are practical suggestions, not legal requirements:" },
      { type: "ul", items: [
        "Get a copy of the order and the court's reasons as soon as possible.",
        "Contact a lawyer right away about the deadline and the forms.",
        "Keep records of events after the decision; the appeal court may receive evidence about them.",
      ] },
    ],
    limits: [
      "This article does not state the appeal deadline or the forms. They are set by court rules, and the right rules depend on the court.",
      "Section 121(9) keeps the older version of the section for appeals filed before March 1, 2021; this article describes the current version.",
      "Appeals of temporary orders and further appeals are not covered.",
    ],
  },
];

/**
 * Publication switch. Off: no article is linked, routed or listed. The text stays in this file so it can be
 * verified and then published by changing this one line. Enabling it requires the official e-Laws text to be
 * confirmed for each section cited (see engineering/PROGRESS.md).
 */
export const LEARN_ARTICLES_PUBLISHED = false;
export const PUBLISHED_LEARN_ARTICLES: LearnArticle[] = LEARN_ARTICLES_PUBLISHED ? LEARN_ARTICLES : [];

export const LEARN_INDEX_META = {
  title: "Plain-Language CYFSA Articles for Ontario Parents",
  description: "Short articles on Ontario's CYFSA: child in need of protection, the five-day rule, plans of care, access orders and appeals. Each claim links to the section of the Act.",
};
