"""Export golden outputs from the Python deadline calculator for the TypeScript port.

Run from this directory:  PYTHONPATH=. python3 scripts/export_golden_deadlines.py
Writes ../shared/legal-intelligence/fixtures/deadlines.golden.json
"""
import json
from datetime import date, timedelta
from pathlib import Path

from src.deadlines.calculator import DeadlineCalculator, calculate_flr_deadline, ontario_court_holidays
from src.models import DeadlineRequest

OUT = Path(__file__).resolve().parents[2] / "shared/legal-intelligence/fixtures/deadlines.golden.json"


def daterange(start: date, end: date):
    d = start
    while d <= end:
        yield d
        d += timedelta(days=1)


holidays = {str(y): sorted(d.isoformat() for d in ontario_court_holidays(y)) for y in range(2024, 2036)}

flr = []
for start in daterange(date(2025, 1, 1), date(2026, 12, 31)):
    for days in (1, 5, 7, 8, 30, 35, 80, 120):
        due, method = calculate_flr_deadline(start, days)
        flr.append({"start": start.isoformat(), "days": days, "due": due.isoformat(), "method": method})

requests = [
    {"trigger_event": "apprehension", "trigger_date": "2026-03-02"},
    {"trigger_event": "apprehension", "trigger_date": "2026-12-20", "extension_days": 3},
    {"trigger_event": "place of safety", "trigger_date": "2026-05-18", "is_apprehension": True},
    {"trigger_event": "application start", "trigger_date": "2026-07-01"},
    {"trigger_event": "ICRP complaint", "trigger_date": "2026-01-09"},
    {"trigger_event": "complaint", "trigger_date": "2026-02-27", "extension_days": 2},
    {"trigger_event": "interim society care", "trigger_date": "2024-02-29", "child_age_years": 4},
    {"trigger_event": "interim society care", "trigger_date": "2026-06-15", "child_age_years": 6.5},
    {"trigger_event": "care order s.122", "trigger_date": "2026-06-15"},
    {"trigger_event": "unknown event", "trigger_date": "2026-06-15"},
]
calc = DeadlineCalculator()
responses = []
for r in requests:
    resp = calc.calculate(DeadlineRequest(**r))
    responses.append({"request": r, "response": resp.model_dump()})

OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_text(json.dumps({"holidays": holidays, "flr": flr, "calculate": responses}, indent=1, sort_keys=True) + "\n")
print("wrote", OUT, len(flr), "flr cases;", len(responses), "calculate cases")
