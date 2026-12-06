from __future__ import annotations

from datetime import date, timedelta
from typing import List, Optional, Tuple

from dateutil.relativedelta import relativedelta

from src.models import DeadlineItem, DeadlineRequest, DeadlineResponse


FLR_URL = "https://www.ontario.ca/laws/regulation/990114"
CYFSA_URL = "https://www.ontario.ca/laws/statute/17c14"
OREG_155_URL = "https://www.ontario.ca/laws/regulation/r18155"


def _easter_sunday(year: int) -> date:
    """Anonymous Gregorian algorithm for Easter Sunday."""
    a = year % 19
    b = year // 100
    c = year % 100
    d = b // 4
    e = b % 4
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i = c // 4
    k = c % 4
    l = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l) // 451
    month = (h + l - 7 * m + 114) // 31
    day = ((h + l - 7 * m + 114) % 31) + 1
    return date(year, month, day)


def _nth_weekday(year: int, month: int, weekday: int, n: int) -> date:
    first = date(year, month, 1)
    offset = (weekday - first.weekday()) % 7
    return first + timedelta(days=offset + 7 * (n - 1))


def _observed(d: date) -> date:
    if d.weekday() == 5:  # Saturday -> Monday
        return d + timedelta(days=2)
    if d.weekday() == 6:  # Sunday -> Monday
        return d + timedelta(days=1)
    return d


def ontario_court_holidays(year: int) -> set[date]:
    """Ontario court holidays under Family Law Rules Rule 2(1) / Courts of Justice Act."""
    easter = _easter_sunday(year)
    good_friday = easter - timedelta(days=2)
    easter_monday = easter + timedelta(days=1)

    # Victoria Day: Monday preceding May 25
    may_24 = date(year, 5, 24)
    victoria_day = may_24 - timedelta(days=(may_24.weekday() - 0) % 7)

    holidays = {
        _observed(date(year, 1, 1)),               # New Year's Day
        _nth_weekday(year, 2, 0, 3),               # Family Day (3rd Monday Feb)
        good_friday,                               # Good Friday
        easter_monday,                             # Easter Monday (court office holiday)
        victoria_day,                              # Victoria Day
        _observed(date(year, 7, 1)),               # Canada Day
        _nth_weekday(year, 8, 0, 1),               # Civic Holiday
        _nth_weekday(year, 9, 0, 1),               # Labour Day
        _observed(date(year, 9, 30)),              # National Day for Truth & Reconciliation
        _nth_weekday(year, 10, 0, 2),              # Thanksgiving
        _observed(date(year, 11, 11)),             # Remembrance Day
        _observed(date(year, 12, 25)),             # Christmas Day
        _observed(date(year, 12, 26)),             # Boxing Day
    }
    return holidays


def is_court_closed(d: date) -> bool:
    return d.weekday() >= 5 or d in ontario_court_holidays(d.year)


def calculate_flr_deadline(start_date: date, days: int) -> Tuple[date, str]:
    """Calculates a deadline under Ontario Family Law Rules Rule 3(1)-(3):
    - Exclude first day, include last day.
    - If period <= 7 days: exclude Saturdays, Sundays, and holidays.
    - If period > 7 days: count calendar days; if last day is weekend/holiday, roll to next open court day.
    """
    if days <= 7:
        counted = 0
        cur = start_date
        while counted < days:
            cur += timedelta(days=1)
            if not is_court_closed(cur):
                counted += 1
        return cur, f"Rule 3(1)-(2) (<=7 days): excluded start date, weekends, and Ontario court holidays."
    else:
        raw_due = start_date + timedelta(days=days)
        adjusted = raw_due
        rolled = False
        while is_court_closed(adjusted):
            adjusted += timedelta(days=1)
            rolled = True
        note = "Rule 3(1) (>7 days): counted calendar days from day after trigger"
        if rolled:
            note += f"; rolled forward from {raw_due.isoformat()} (weekend/holiday) to next open court day."
        else:
            note += "."
        return adjusted, note


class DeadlineCalculator:
    """Deterministic CYFSA & Ontario Family Law Rules deadline engine."""

    def calculate(self, req: DeadlineRequest) -> DeadlineResponse:
        start = date.fromisoformat(req.trigger_date)
        deadlines: List[DeadlineItem] = []
        missing: List[str] = []
        trig_lower = req.trigger_event.lower()

        if req.is_apprehension or "apprehen" in trig_lower or "place of safety" in trig_lower or "start" in trig_lower or "application" in trig_lower:
            if req.is_apprehension or "apprehen" in trig_lower or "place of safety" in trig_lower:
                d5, m5 = calculate_flr_deadline(start, 5 + req.extension_days)
                deadlines.append(
                    DeadlineItem(
                        step_name="First court hearing after apprehension (5-day rule)",
                        due_date=d5.isoformat(),
                        days_allowed=5 + req.extension_days,
                        counting_method=m5,
                        authority="CYFSA s. 88(1); Family Law Rules Rule 33(1) & Rule 3(1)-(2)",
                        source_url=CYFSA_URL,
                        calculation_explanation=f"5 court-business days after {start.isoformat()} (excluding weekends and holidays).",
                        missed_deadline_note="Missing the 5-day deadline does not automatically dismiss the protection application, but raises serious procedural fairness / Charter s. 7 (K.L.W.) concerns and supports an immediate motion for return or costs/adjournment opposition.",
                    )
                )

            for label, base_days in [
                ("Service and filing of Answer and Plan of Care", 30),
                ("Temporary Care and Custody Hearing", 35),
                ("Settlement Conference", 80),
                ("Protection Hearing / Trial", 120),
            ]:
                due, method = calculate_flr_deadline(start, base_days + req.extension_days)
                deadlines.append(
                    DeadlineItem(
                        step_name=label,
                        due_date=due.isoformat(),
                        days_allowed=base_days + req.extension_days,
                        counting_method=method,
                        authority="Family Law Rules, O. Reg. 114/99, Rule 33(1) & Rule 3(1),(5)",
                        source_url=FLR_URL,
                        calculation_explanation=f"{base_days + req.extension_days} days from start of case ({start.isoformat()}).",
                        missed_deadline_note="Under Rule 3(5), a court may lengthen Rule 33(1) timelines ONLY if the child's best interests require it. A missed deadline does not automatically invalidate the proceeding.",
                    )
                )

        if "complaint" in trig_lower or "icrp" in trig_lower:
            d7, m7 = calculate_flr_deadline(start, 7 + req.extension_days)
            deadlines.append(
                DeadlineItem(
                    step_name="CAS response to written complaint (7-day rule)",
                    due_date=d7.isoformat(),
                    days_allowed=7 + req.extension_days,
                    counting_method=m7,
                    authority="CYFSA s. 119; O. Reg. 155/18, ss. 22-23; CFSRB Rule 20.1",
                    source_url=OREG_155_URL,
                    calculation_explanation=f"7 business/rule days from complaint receipt ({start.isoformat()}).",
                    missed_deadline_note="If the Society fails to respond within 7 days, the complainant may apply directly to the Child and Family Services Review Board (CFSRB).",
                )
            )

        if "interim" in trig_lower or "care" in trig_lower or "122" in trig_lower:
            if req.child_age_years is None:
                missing.append(
                    "Child's age on the date of the order is required to determine whether the 12-month (under age 6) or 24-month (age 6+) continuous care limit under CYFSA s. 122(1) applies."
                )
            else:
                months = 12 if req.child_age_years < 6 else 24
                cap_date = start + relativedelta(months=months)
                deadlines.append(
                    DeadlineItem(
                        step_name=f"Maximum continuous Interim Society Care ({months}-month statutory limit)",
                        due_date=cap_date.isoformat(),
                        days_allowed=months * 30,
                        counting_method=f"CYFSA s. 122(1) ({'child under 6' if months == 12 else 'child 6 or older'}): {months} calendar months.",
                        authority="CYFSA s. 122(1), (4)-(5)",
                        source_url=CYFSA_URL,
                        calculation_explanation=f"{months} months from {start.isoformat()} = {cap_date.isoformat()}.",
                        missed_deadline_note="Court may extend by up to 6 months under s. 122(5) if in the child's best interests, or transition to a permanency order.",
                    )
                )

        if not deadlines and not missing:
            missing.append(
                "Trigger event was not recognized. Specify 'apprehension', 'application start', 'complaint', or 'interim society care' to calculate exact statutory timelines."
            )

        return DeadlineResponse(
            trigger_event=req.trigger_event,
            trigger_date=req.trigger_date,
            deadlines=deadlines,
            missing_information=missing,
        )
