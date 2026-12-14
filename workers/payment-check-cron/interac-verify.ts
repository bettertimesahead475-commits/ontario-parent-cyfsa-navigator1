// Proof checks for an Interac e-Transfer notification before it may approve an order automatically.
//
// A notification is trusted only when ALL of these hold; anything else falls back to the owner alert (manual review):
// 1. Authenticity: the From address is notify@payments.interac.ca's domain, and the newest Authentication-Results
//    header (the one Google's own mail servers add on arrival, so a sender cannot forge it) shows DKIM pass for an
//    Interac signing domain and DMARC pass for the Interac From domain. SPF is not required, because forwarding breaks it.
// 2. Money actually landed: the email says the funds were deposited automatically (Autodeposit). A transfer that still
//    has to be accepted can be cancelled by the sender, so it never approves anything on its own.
// 3. One reference, one amount: the payer's message holds exactly one PS-XXXXX reference, and every amount stated
//    outside the payer's message agrees. The payer's message is removed before amounts and the deposit wording are
//    read, so text typed into the memo cannot claim a deposit or an amount.
import type { GmailHeader, GmailPart } from "./types";

export const INTERAC_FROM_DOMAIN = "payments.interac.ca";
const INTERAC_SIGNING_DOMAINS = ["payments.interac.ca", "interac.ca"];
const GOOGLE_AUTHSERV_ID = "mx.google.com";

export const REFERENCE_IN_MEMO = /\bPS-[A-Z0-9]{4,12}\b/g;
// Text is whitespace-normalised (single spaces) before these run, so none needs a repeated whitespace class.
const AUTODEPOSIT = /\b(?:automatically deposited|deposited automatically|fonds (?:ont été )?déposés automatiquement)\b/i;
// "sent you $19.99 (CAD)", "Amount: $19.99", "Amount $19.99 CAD". Thousands separators are allowed.
const AMOUNT_PHRASES = [
  /\bsent you \$ ?(\d{1,3}(?:,\d{3})*(?:\.\d{2})?)/gi,
  /\bamount:? \$ ?(\d{1,3}(?:,\d{3})*(?:\.\d{2})?)/gi,
];

/** Collapses every run of whitespace to one space, in one linear pass (no regular expression). */
export function squashSpaces(text: string): string {
  let out = "";
  let pendingSpace = false;
  for (const ch of text) {
    if (ch === " " || ch === "\t" || ch === "\u00a0" || ch === "\f" || ch === "\v") { pendingSpace = out.length > 0; continue; }
    if (pendingSpace) { out += " "; pendingSpace = false; }
    out += ch;
  }
  return out;
}

/** Removes everything between < and > in one linear pass. */
function stripTags(html: string): string {
  let out = "";
  let inTag = false;
  for (const ch of html) {
    if (ch === "<") { inTag = true; out += " "; continue; }
    if (ch === ">" && inTag) { inTag = false; continue; }
    if (!inTag) out += ch;
  }
  return out;
}

function headerValues(headers: GmailHeader[] | undefined, name: string): string[] {
  const wanted = name.toLowerCase();
  return (headers ?? []).filter((h) => (h.name ?? "").toLowerCase() === wanted).map((h) => h.value ?? "");
}

function isInteracDomain(domain: string): boolean {
  const d = domain.trim().toLowerCase().replace(/\.$/, "");
  return INTERAC_SIGNING_DOMAINS.some((allowed) => d === allowed || d.endsWith(`.${allowed}`));
}

/** The address inside a From header ("Interac <notify@payments.interac.ca>" or a bare address). */
export function fromAddress(value: string): string | null {
  const open = value.lastIndexOf("<");
  const close = value.lastIndexOf(">");
  const bare = open >= 0 && close > open ? value.slice(open + 1, close).trim() : value.trim();
  return /^[^\s@<>]+@[^\s@<>]+$/.test(bare) ? bare.toLowerCase() : null;
}

export type AuthCheck = { ok: true } | { ok: false; reason: string };

/** Checks the sender address and Google's own authentication verdict for this message. */
export function verifyInteracSender(headers: GmailHeader[] | undefined): AuthCheck {
  const froms = headerValues(headers, "From");
  if (froms.length !== 1) return { ok: false, reason: "message does not have exactly one From header" };
  const address = fromAddress(froms[0]);
  if (!address || address.split("@")[1] !== INTERAC_FROM_DOMAIN) return { ok: false, reason: "sender is not an Interac notification address" };

  // Gmail lists headers top first, and the receiving server prepends its verdict, so the first one is Google's.
  const results = headerValues(headers, "Authentication-Results");
  if (results.length === 0) return { ok: false, reason: "no authentication results on the message" };
  const top = results[0].trim();
  if (!top.toLowerCase().startsWith(`${GOOGLE_AUTHSERV_ID};`)) return { ok: false, reason: "newest authentication results were not added by Google" };

  const clauses = top.split(";").slice(1).map((c) => c.trim().toLowerCase());
  const dkimOk = clauses.some((c) => {
    if (!/^dkim=pass\b/.test(c)) return false;
    const domain = /\bheader\.(?:i=@?|d=)([a-z0-9.-]+)/.exec(c)?.[1];
    return !!domain && isInteracDomain(domain);
  });
  if (!dkimOk) return { ok: false, reason: "no passing DKIM signature from Interac" };
  const dmarcOk = clauses.some((c) => /^dmarc=pass\b/.test(c) && /\bheader\.from=([a-z0-9.-]+)/.exec(c)?.[1] === INTERAC_FROM_DOMAIN);
  if (!dmarcOk) return { ok: false, reason: "DMARC did not pass for the Interac sender" };
  return { ok: true };
}

/** Turns an HTML body into plain lines (block tags become line breaks, entities decoded). */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|td|th|li|h[1-6]|table)>/gi, "\n")
    .split("\n").map(stripTags).join("\n")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#36;/g, "$");
}

/** The plain-text body when there is one, otherwise the HTML body as text. */
export function messageText(payload: GmailPart | undefined, decode: (data: string) => string): string {
  const plain: string[] = [];
  const html: string[] = [];
  const walk = (part: GmailPart | undefined) => {
    if (!part) return;
    if (part.body?.data && part.mimeType === "text/plain") plain.push(decode(part.body.data));
    if (part.body?.data && part.mimeType === "text/html") html.push(decode(part.body.data));
    part.parts?.forEach(walk);
  };
  walk(payload);
  return plain.length ? plain.join("\n") : htmlToText(html.join("\n"));
}

export type DepositCheck =
  | { ok: true; reference: string; amount: number; memo: string }
  | { ok: false; reason: string; reference?: string };

/** Finds the payer's message, the order reference in it, the deposited amount and the Autodeposit wording. */
export function readInteracDeposit(text: string): DepositCheck {
  const lines = text.split("\n").map((l) => squashSpaces(l.replace("\r", "")).trim());
  const memoIndexes: number[] = [];
  let memo = "";
  for (let i = 0; i < lines.length; i++) {
    const label = /^(?:message|memo) ?:/i.exec(lines[i]);
    if (!label) continue;
    const value = lines[i].slice(label[0].length).trim();
    memoIndexes.push(i);
    if (value) memo = value;
    else {
      // Label and value in separate table cells: the value is the next non-empty line.
      let j = i + 1;
      while (j < lines.length && !lines[j]) j++;
      if (j < lines.length) { memo = lines[j]; memoIndexes.push(j); }
    }
    break;
  }
  if (!memoIndexes.length || !memo) return { ok: false, reason: "no payer message found in the notification" };

  const references = [...new Set((memo.toUpperCase().match(REFERENCE_IN_MEMO) ?? []))];
  if (references.length === 0) return { ok: false, reason: "payer message has no PS- reference" };
  if (references.length > 1) return { ok: false, reason: "payer message names more than one reference" };
  const reference = references[0];

  // Only Interac's own wording counts from here on. The deposit statement and an amount must appear before the payer's
  // message (Interac puts them at the top), so a memo that runs onto later lines cannot supply either.
  const before = lines.slice(0, memoIndexes[0]).join("\n");
  const rest = lines.filter((_, i) => !memoIndexes.includes(i)).join("\n");
  if (!AUTODEPOSIT.test(before)) return { ok: false, reason: "funds are not shown as automatically deposited", reference };

  const amountsIn = (text: string) => {
    const found = new Set<number>();
    for (const pattern of AMOUNT_PHRASES) {
      for (const m of text.matchAll(pattern)) found.add(Number.parseFloat(m[1].replace(/,/g, "")));
    }
    return found;
  };
  if (amountsIn(before).size === 0) return { ok: false, reason: "no deposited amount found", reference };
  // Every amount outside the payer's message must agree, so a conflicting figure anywhere sends it to manual review.
  const amounts = amountsIn(rest);
  if (amounts.size > 1) return { ok: false, reason: "the notification states different amounts", reference };
  const amount = [...amounts][0];
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, reason: "deposited amount is not valid", reference };
  return { ok: true, reference, amount, memo };
}
