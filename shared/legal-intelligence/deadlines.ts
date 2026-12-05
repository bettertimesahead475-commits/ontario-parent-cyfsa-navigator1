// TypeScript port of legal-intelligence-engine/src/deadlines/calculator.py.
// Pure and deterministic: no I/O, no clock reads. Dates are calendar dates (YYYY-MM-DD)
// handled in UTC so results do not depend on the server's timezone.
// Behaviour is pinned by fixtures/deadlines.golden.json, exported from the Python engine.

export const FLR_URL = "https://www.ontario.ca/laws/regulation/990114";
export const CYFSA_URL = "https://www.ontario.ca/laws/statute/17c14";
export const OREG_155_URL = "https://www.ontario.ca/laws/regulation/r18155";

export interface DeadlineRequest {
  trigger_event: string;
  trigger_date: string; // YYYY-MM-DD
  child_age_years?: number | null;
  extension_days?: number;
  is_apprehension?: boolean;
}

export interface DeadlineItem {
  step_name: string;
  due_date: string;
  days_allowed: number;
  counting_method: string;
  authority: string;
  source_url: string;
  calculation_explanation: string;
  missed_deadline_note: string;
}

export interface DeadlineResponse {
  trigger_event: string;
  trigger_date: string;
  deadlines: DeadlineItem[];
  missing_information: string[];
}

// ---- date helpers (UTC, day precision) ----

const DAY_MS = 86_400_000;

function utc(y: number, m1: number, d: number): Date {
  return new Date(Date.UTC(y, m1 - 1, d));
}

function parseIso(s: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) throw new Error(`Invalid date: ${s}`);
  const d = utc(Number(m[1]), Number(m[2]), Number(m[3]));
  if (toIso(d) !== s) throw new Error(`Invalid date: ${s}`);
  return d;
}

function toIso(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function addDays(d: Date, n: number): Date {
  return new Date(d.getTime() + n * DAY_MS);
}

/** Python-style relativedelta(months=n): clamps to the last day of the target month. */
function addMonths(d: Date, months: number): Date {
  const y = d.getUTCFullYear();
  const m0 = d.getUTCMonth() + months;
  const targetYear = y + Math.floor(m0 / 12);
  const targetMonth0 = ((m0 % 12) + 12) % 12;
  const lastDay = utc(targetYear, targetMonth0 + 2, 0).getUTCDate();
  const day = Math.min(d.getUTCDate(), lastDay);
  return utc(targetYear, targetMonth0 + 1, day);
}

/** Monday=0 ... Sunday=6, matching Python's date.weekday(). */
function weekday(d: Date): number {
  return (d.getUTCDay() + 6) % 7;
}

function nthWeekday(year: number, month: number, wd: number, n: number): Date {
  const first = utc(year, month, 1);
  const offset = (wd - weekday(first) + 7) % 7;
  return addDays(first, offset + 7 * (n - 1));
}

function observed(d: Date): Date {
  const wd = weekday(d);
  if (wd === 5) return addDays(d, 2); // Saturday -> Monday
  if (wd === 6) return addDays(d, 1); // Sunday -> Monday
  return d;
}

/** Anonymous Gregorian algorithm for Easter Sunday. */
function easterSunday(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return utc(year, month, day);
}

export function ontarioCourtHolidays(year: number): Set<string> {
  const easter = easterSunday(year);
  const goodFriday = addDays(easter, -2);
  const easterMonday = addDays(easter, 1);
  const may24 = utc(year, 5, 24);
  const victoriaDay = addDays(may24, -weekday(may24));
  return new Set(
    [
      observed(utc(year, 1, 1)),
      nthWeekday(year, 2, 0, 3),
      goodFriday,
      easterMonday,
      victoriaDay,
      observed(utc(year, 7, 1)),
      nthWeekday(year, 8, 0, 1),
      nthWeekday(year, 9, 0, 1),
      observed(utc(year, 9, 30)),
      nthWeekday(year, 10, 0, 2),
      observed(utc(year, 11, 11)),
      observed(utc(year, 12, 25)),
      observed(utc(year, 12, 26)),
    ].map(toIso),
  );
}

export function isCourtClosed(d: Date): boolean {
  return weekday(d) >= 5 || ontarioCourtHolidays(d.getUTCFullYear()).has(toIso(d));
}

/** Family Law Rules Rule 3(1)-(3). Returns the due date and a plain-language counting note. */
export function calculateFlrDeadline(start: Date, days: number): { due: Date; method: string } {
  if (days <= 7) {
    let counted = 0;
    let cur = start;
    while (counted < days) {
      cur = addDays(cur, 1);
      if (!isCourtClosed(cur)) counted += 1;
    }
    return {
      due: cur,
      method: "Rule 3(1)-(2) (<=7 days): excluded start date, weekends, and Ontario court holidays.",
    };
  }
  const rawDue = addDays(start, days);
  let adjusted = rawDue;
  let rolled = false;
  while (isCourtClosed(adjusted)) {
    adjusted = addDays(adjusted, 1);
    rolled = true;
  }
  let note = "Rule 3(1) (>7 days): counted calendar days from day after trigger";
  note += rolled
    ? `; rolled forward from ${toIso(rawDue)} (weekend/holiday) to next open court day.`
    : ".";
  return { due: adjusted, method: note };
}

export function calculateDeadlines(req: DeadlineRequest): DeadlineResponse {
  const start = parseIso(req.trigger_date);
  const startIso = toIso(start);
  const ext = req.extension_days ?? 0;
  const deadlines: DeadlineItem[] = [];
  const missing: string[] = [];
  const trig = req.trigger_event.toLowerCase();

  if (
    req.is_apprehension ||
    trig.includes("apprehen") ||
    trig.includes("place of safety") ||
    trig.includes("start") ||
    trig.includes("application")
  ) {
    if (req.is_apprehension || trig.includes("apprehen") || trig.includes("place of safety")) {
      const { due, method } = calculateFlrDeadline(start, 5 + ext);
      deadlines.push({
        step_name: "First court hearing after apprehension (5-day rule)",
        due_date: toIso(due),
        days_allowed: 5 + ext,
        counting_method: method,
        authority: "CYFSA s. 88(1); Family Law Rules Rule 33(1) & Rule 3(1)-(2)",
        source_url: CYFSA_URL,
        calculation_explanation: `5 court-business days after ${startIso} (excluding weekends and holidays).`,
        missed_deadline_note:
          "Missing the 5-day deadline does not automatically dismiss the protection application, but raises serious procedural fairness / Charter s. 7 (K.L.W.) concerns and supports an immediate motion for return or costs/adjournment opposition.",
      });
    }

    const steps: Array<[string, number]> = [
      ["Service and filing of Answer and Plan of Care", 30],
      ["Temporary Care and Custody Hearing", 35],
      ["Settlement Conference", 80],
      ["Protection Hearing / Trial", 120],
    ];
    for (const [label, base] of steps) {
      const { due, method } = calculateFlrDeadline(start, base + ext);
      deadlines.push({
        step_name: label,
        due_date: toIso(due),
        days_allowed: base + ext,
        counting_method: method,
        authority: "Family Law Rules, O. Reg. 114/99, Rule 33(1) & Rule 3(1),(5)",
        source_url: FLR_URL,
        calculation_explanation: `${base + ext} days from start of case (${startIso}).`,
        missed_deadline_note:
          "Under Rule 3(5), a court may lengthen Rule 33(1) timelines ONLY if the child's best interests require it. A missed deadline does not automatically invalidate the proceeding.",
      });
    }
  }

  if (trig.includes("complaint") || trig.includes("icrp")) {
    const { due, method } = calculateFlrDeadline(start, 7 + ext);
    deadlines.push({
      step_name: "CAS response to written complaint (7-day rule)",
      due_date: toIso(due),
      days_allowed: 7 + ext,
      counting_method: method,
      authority: "CYFSA s. 119; O. Reg. 155/18, ss. 22-23; CFSRB Rule 20.1",
      source_url: OREG_155_URL,
      calculation_explanation: `7 business/rule days from complaint receipt (${startIso}).`,
      missed_deadline_note:
        "If the Society fails to respond within 7 days, the complainant may apply directly to the Child and Family Services Review Board (CFSRB).",
    });
  }

  if (trig.includes("interim") || trig.includes("care") || trig.includes("122")) {
    if (req.child_age_years === undefined || req.child_age_years === null) {
      missing.push(
        "Child's age on the date of the order is required to determine whether the 12-month (under age 6) or 24-month (age 6+) continuous care limit under CYFSA s. 122(1) applies.",
      );
    } else {
      const months = req.child_age_years < 6 ? 12 : 24;
      const cap = addMonths(start, months);
      deadlines.push({
        step_name: `Maximum continuous Interim Society Care (${months}-month statutory limit)`,
        due_date: toIso(cap),
        days_allowed: months * 30,
        counting_method: `CYFSA s. 122(1) (${months === 12 ? "child under 6" : "child 6 or older"}): ${months} calendar months.`,
        authority: "CYFSA s. 122(1), (4)-(5)",
        source_url: CYFSA_URL,
        calculation_explanation: `${months} months from ${startIso} = ${toIso(cap)}.`,
        missed_deadline_note:
          "Court may extend by up to 6 months under s. 122(5) if in the child's best interests, or transition to a permanency order.",
      });
    }
  }

  if (deadlines.length === 0 && missing.length === 0) {
    missing.push(
      "Trigger event was not recognized. Specify 'apprehension', 'application start', 'complaint', or 'interim society care' to calculate exact statutory timelines.",
    );
  }

  return {
    trigger_event: req.trigger_event,
    trigger_date: req.trigger_date,
    deadlines,
    missing_information: missing,
  };
}
