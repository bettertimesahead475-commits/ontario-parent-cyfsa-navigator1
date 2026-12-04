import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { buildCampaignSummary, loadCampaignSummary, resolveSummaryRange, SUMMARY_MAX_DAYS } from '../../shared/campaignSummary';
import { INSERT_SQL } from '../../functions/api/analytics-event';
import { sanitizeAnalyticsEvent, toInsertParams } from '../../shared/campaignAnalytics';

// A D1-shaped adapter over Node's built-in SQLite, so the real migration and the real statements run.
function d1Like(db: DatabaseSync) {
  return {
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      return {
        bind(...values: unknown[]) {
          return {
            all: async () => ({ results: stmt.all(...(values as any[])) as Record<string, unknown>[] }),
            run: async () => { stmt.run(...(values as any[])); return {}; },
          };
        },
      };
    },
  };
}

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync('d1/analytics/0001_campaign_events.sql', 'utf8'));
  return db;
}

const now = new Date();
const today = now.toISOString().slice(0, 10);
const yesterday = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);

async function record(db: DatabaseSync, payload: unknown) {
  const event = sanitizeAnalyticsEvent(payload);
  expect(event).not.toBeNull();
  await d1Like(db).prepare(INSERT_SQL).bind(...toInsertParams(event!)).run();
}

describe('resolveSummaryRange', () => {
  it('defaults to the last 30 days and returns half-open UTC bounds', () => {
    const r = resolveSummaryRange(undefined, undefined, new Date('2026-12-04T12:00:00Z'))!;
    expect(r.start).toBe('2026-11-05T00:00:00.000Z');
    expect(r.end).toBe('2026-12-05T00:00:00.000Z');
  });

  it('rejects malformed dates, reversed ranges and ranges longer than the maximum', () => {
    expect(resolveSummaryRange('2026-1-1', '2026-12-04')).toBeNull();
    expect(resolveSummaryRange('2026-12-04', '2026-12-01')).toBeNull();
    expect(resolveSummaryRange('2024-01-01', '2026-12-31')).toBeNull();
    expect(SUMMARY_MAX_DAYS).toBe(366);
  });
});

describe('campaign summary over the real schema', () => {
  it('aggregates allowlisted events by campaign and excludes rows outside the range', async () => {
    const db = freshDb();
    for (let i = 0; i < 5; i++) await record(db, { event: 'page_view', path: '/', attribution: { utm_source: 'facebook', utm_campaign: 'spring' } });
    for (let i = 0; i < 3; i++) await record(db, { event: 'page_view', path: '/rights', attribution: { utm_source: 'youtube' } });
    for (let i = 0; i < 2; i++) await record(db, { event: 'signup_completed', path: '/signup', attribution: { utm_source: 'facebook', utm_campaign: 'spring' } });
    await record(db, { event: 'analysis_completed', path: '/document-analyzer', tier: 'free', attribution: { utm_source: 'facebook', utm_campaign: 'spring' } });
    await record(db, { event: 'analysis_completed', path: '/document-analyzer', tier: 'free', attribution: { utm_source: 'facebook', utm_campaign: 'spring' } });
    await record(db, { event: 'analysis_completed', path: '/document-analyzer', tier: 'paid', attribution: { utm_source: 'youtube' } });
    await record(db, { event: 'purchase_completed', path: '/pricing', valueCents: 1999, attribution: { utm_source: 'youtube' } });
    // A row from long before the window must not count.
    db.prepare("INSERT INTO campaign_events (occurred_at, event, path) VALUES ('2026-01-01T00:00:00.000Z', 'page_view', '/')").run();

    const range = resolveSummaryRange(yesterday, today)!;
    const s = await loadCampaignSummary(d1Like(db), range);

    expect(s.visits).toBe(8);
    expect(s.registrations).toBe(2);
    expect(s.analyses).toEqual({ total: 3, succeeded: 3, failed: 0, free: 2, paid: 1, unknownTier: 0, successRate: 1 });
    expect(s.purchases).toEqual({ count: 1, reportedValueCents: 1999 });
    expect(s.conversion.registrationsPerVisit).toBe(0.25);
    expect(s.conversion.analysesPerVisit).toBe(0.375);
    expect(s.conversion.purchasesPerVisit).toBe(0.125);
    expect(s.campaigns.map((c) => [c.source, c.campaign, c.visits, c.registrations, c.analyses, c.purchases])).toEqual([
      ['facebook', 'spring', 5, 2, 2, 0],
      ['youtube', '(none)', 3, 0, 1, 1],
    ]);
  });

  it('reports no conversion rate when there are no visits, rather than a misleading zero', async () => {
    const db = freshDb();
    const s = await loadCampaignSummary(d1Like(db), resolveSummaryRange(yesterday, today)!);
    expect(s.visits).toBe(0);
    expect(s.conversion).toEqual({ registrationsPerVisit: null, analysesPerVisit: null, purchasesPerVisit: null });
  });

  it('the database itself refuses events outside the allowlist', () => {
    const db = freshDb();
    expect(() => db.prepare("INSERT INTO campaign_events (event, path) VALUES ('case_uploaded', '/')").run()).toThrow();
    expect(() => db.prepare("INSERT INTO campaign_events (event, path, tier) VALUES ('analysis_completed', '/', 'enterprise')").run()).toThrow();
  });

  it('counts analyzer failures and reports the success rate across attempts', async () => {
    const db = freshDb();
    await record(db, { event: 'analysis_completed', path: '/document-analyzer', tier: 'free' });
    await record(db, { event: 'analysis_failed', path: '/document-analyzer' });
    await record(db, { event: 'analysis_failed', path: '/document-analyzer' });
    await record(db, { event: 'analysis_failed', path: '/document-analyzer' });
    const s = await loadCampaignSummary(d1Like(db), resolveSummaryRange(yesterday, today)!);
    expect(s.analyses).toMatchObject({ total: 1, succeeded: 1, failed: 3, successRate: 0.25 });
  });

  it('keeps unknown-tier analyses separate instead of counting them as free', () => {
    const s = buildCampaignSummary(resolveSummaryRange(yesterday, today)!, {
      byEvent: [{ event: 'analysis_completed', n: 3, value_cents: 0 }],
      byCampaign: [],
      byTier: [{ tier: 'free', n: 1 }],
    });
    expect(s.analyses).toEqual({ total: 3, succeeded: 3, failed: 0, free: 1, paid: 0, unknownTier: 2, successRate: 1 });
  });
});
