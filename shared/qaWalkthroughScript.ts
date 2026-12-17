/**
 * Scripted model answers for the three fictional files in e2e/fixtures/casecore (FairFile's walkthrough documents).
 * Pure functions with no network: the browser test, the unit test and the isolated QA site (QA_SCRIPTED_MODEL) use them.
 *
 * The assessment answer deliberately contains the mistakes a real model makes, so the Citation Firewall has
 * something to catch: an invented quotation, a quotation cited to the wrong paragraph, and a later change of
 * circumstances labelled as a contradiction. It also contains one real contradiction (left arm, right forearm).
 */

/** Finds the source id ("S7") of the paragraph that contains `phrase`, in an assessment prompt or any "[S1] text" list. */
export function sourceIdFor(prompt: string, phrase: string): string | undefined {
  const blocks = prompt.split(/\n(?=\[S\d+\] )/);
  const norm = (s: string) => s.replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").toLowerCase();
  for (const b of blocks) {
    const id = /^\[(S\d+)\]/.exec(b.trim())?.[1];
    if (id && norm(b).includes(norm(phrase))) return id;
  }
  return undefined;
}

/** The invented quotation. It is in none of the three files. */
export const FAKE_QUOTE = "Jordan Avery struck Sam with a belt on February 18";

export function walkthroughAssessment(prompt: string): string {
  const id = (phrase: string) => {
    const found = sourceIdFor(prompt, phrase);
    if (!found) throw new Error(`walkthrough script: no source holds "${phrase}"`);
    return found;
  };
  const bruise = id("bruise on his left arm");
  const leftAlone = id("left alone in the apartment");
  const home = id("kitchen floor was covered in garbage");
  const drinking = id("drinks alcohol to excess");
  const explanation = id("Sam fell at the playground");
  const livesWith = id("resides with Morgan Lee");
  const forearm = id("right forearm during morning drop-off");
  const fellAtPark = id("he fell at the park on the weekend");
  const moved = id("have since moved to 88 Birch Road");
  const detector = id("working smoke detector was installed");
  return JSON.stringify({
    allegations: [
      {
        text: "The Society alleges Sam had a bruise on his left arm when he arrived at daycare on February 20, 2026.",
        basis: "allegation", sources: [bruise], quote: "Sam had a bruise on his left arm",
        supports: [forearm], disputes: [explanation, fellAtPark], laterChanges: [],
      },
      {
        text: "A neighbour told the worker that Sam was left alone in the apartment for about an hour.",
        basis: "allegation", sources: [leftAlone], quote: "Sam was left alone in the apartment for about an hour",
        supports: [], disputes: [], laterChanges: [],
      },
      {
        text: "The worker says the home at 14 Cedar Lane had garbage on the kitchen floor and no working smoke detector.",
        basis: "allegation", sources: [home], quote: "there was no working smoke detector",
        supports: [], disputes: [detector], laterChanges: [],
      },
      {
        text: "A family friend reported that Jordan Avery drinks alcohol to excess on weekends. The worker has not seen this.",
        basis: "allegation", sources: [drinking], quote: "Jordan Avery drinks alcohol to excess on weekends",
        supports: [], disputes: [], laterChanges: [],
      },
    ],
    contradictions: [
      {
        text: "The affidavit says the bruise was on Sam's left arm; the daycare letter says it was on his right forearm.",
        basis: "analysis", sources: [bruise, forearm],
      },
      {
        // Mislabelled by the "model": this is a later change, not a contradiction.
        text: "The affidavit says Jordan Avery lives with Morgan Lee at 14 Cedar Lane; the case note says they moved to 88 Birch Road.",
        basis: "analysis", sources: [livesWith, moved],
      },
    ],
    verified_facts: [
      {
        // Invented quotation: must be held back, never shown as a finding.
        text: "The affidavit says Jordan Avery struck Sam with a belt on February 18.",
        basis: "verified", sources: [bruise], quote: FAKE_QUOTE,
      },
      {
        // Right words, wrong paragraph: must be re-pointed to the paragraph that holds them.
        text: "The daycare letter says Sam told the teacher he fell at the park.",
        basis: "verified", sources: [forearm], quote: "Sam told the teacher that he fell at the park on the weekend",
      },
    ],
    next_steps: [
      { text: "Ask your lawyer to request the daycare's incident report before the next court date.", basis: "analysis", sources: [fellAtPark] },
    ],
  });
}

/** The Case Assistant's scripted model for the walkthrough: answers from whatever passages it was given, citing them. */
export function walkthroughAssistantReply(prompt: string): string {
  const question = /PARENT'S MESSAGE:\n([\s\S]*)$/.exec(prompt)?.[1] ?? "";
  const cite = (phrase: string) => sourceIdFor(prompt, phrase);
  if (/how long|what happens next|process|first appearance/i.test(question) && !/Sam|Jordan/.test(question)) {
    return "In Ontario, a child protection case usually starts with a first court appearance within five days of a child being brought to a place of safety. This is general information about the process.";
  }
  const parts: string[] = [];
  const bruise = cite("bruise on his left arm");
  const alone = cite("left alone in the apartment");
  const home = cite("kitchen floor was covered in garbage");
  const drink = cite("drinks alcohol to excess");
  const forearm = cite("right forearm during morning drop-off");
  const enclosed = cite("incident report dated February 20, 2026 is enclosed");
  const moved = cite("have since moved to 88 Birch Road");
  const otherFamily = cite("Alex Moreau attended the access visit");
  if (bruise) parts.push(`The affidavit alleges Sam had a bruise on his left arm [${bruise}].`);
  if (alone) parts.push(`It says a neighbour reported Sam was left alone for about an hour [${alone}].`);
  if (home) parts.push(`It describes garbage on the kitchen floor and no working smoke detector [${home}].`);
  if (drink) parts.push(`It repeats a family friend's report about drinking, which the worker did not see [${drink}].`);
  if (forearm) parts.push(`The daycare letter puts the bruise on the right forearm instead [${forearm}].`);
  if (enclosed) parts.push(`The letter says an incident report is enclosed, but it is not among your documents [${enclosed}].`);
  if (moved) parts.push(`The later case note says the family has since moved [${moved}].`);
  if (otherFamily) parts.push(`A case note describes an access visit [${otherFamily}].`);
  if (!parts.length) return "Your documents here don't show that.";
  // Offer one note for the case when the letter's missing enclosure is in view. Nothing is saved unless the parent confirms.
  const suggestion = enclosed && /alleg/i.test(question)
    ? "\n\n```workspace-suggestions\n" + JSON.stringify([{
      kind: "QUESTION_FOR_LAWYER", title: "Ask for the daycare's incident report",
      details: "The daycare letter says its incident report is enclosed, but it is not among your documents. Ask your lawyer to request a copy.",
      sourceIds: [enclosed], quote: "Our incident report dated February 20, 2026 is enclosed with this letter.", date: "",
    }]) + "\n```"
    : "";
  return parts.join(" ") + suggestion;
}
