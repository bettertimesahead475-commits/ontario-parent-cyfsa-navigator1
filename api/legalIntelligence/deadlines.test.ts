import { describe, expect, it } from "vitest";
import golden from "../../shared/legal-intelligence/fixtures/deadlines.golden.json";
import {
  calculateDeadlines,
  calculateFlrDeadline,
  ontarioCourtHolidays,
  type DeadlineRequest,
} from "../../shared/legal-intelligence/deadlines";

// Golden outputs come from the Python engine (legal-intelligence-engine/scripts/export_golden_deadlines.py).
// Any mismatch means the TypeScript port has drifted from the tested Python behaviour.

type GoldenHolidays = Record<string, string[]>;
type GoldenFlr = { start: string; days: number; due: string; method: string };
type GoldenCalc = { request: DeadlineRequest; response: unknown };

const fixture = golden as unknown as {
  holidays: GoldenHolidays;
  flr: GoldenFlr[];
  calculate: GoldenCalc[];
};

describe("legal intelligence deadlines: Ontario court holidays", () => {
  it("matches the Python holiday set for every year in the fixture", () => {
    for (const [year, expected] of Object.entries(fixture.holidays)) {
      const actual = [...ontarioCourtHolidays(Number(year))].sort();
      expect(actual, `holidays ${year}`).toEqual(expected);
    }
  });
});

describe("legal intelligence deadlines: Family Law Rules Rule 3 counting", () => {
  it("matches Python for every start date and duration in the fixture", () => {
    expect(fixture.flr.length).toBeGreaterThan(5000);
    for (const row of fixture.flr) {
      const [y, m, d] = row.start.split("-").map(Number);
      const { due, method } = calculateFlrDeadline(new Date(Date.UTC(y, m - 1, d)), row.days);
      const dueIso = due.toISOString().slice(0, 10);
      expect({ start: row.start, days: row.days, due: dueIso }).toEqual({
        start: row.start,
        days: row.days,
        due: row.due,
      });
      expect(method, `${row.start}+${row.days}`).toBe(row.method);
    }
  });
});

describe("legal intelligence deadlines: calculateDeadlines", () => {
  it.each(fixture.calculate.map((c, i) => [i, c] as const))(
    "case %i matches the Python response",
    (_i, c) => {
      expect(calculateDeadlines(c.request)).toEqual(c.response);
    },
  );

  it("rejects an impossible calendar date instead of rolling it over", () => {
    expect(() => calculateDeadlines({ trigger_event: "apprehension", trigger_date: "2026-02-30" })).toThrow(
      /Invalid date/,
    );
  });
});
