-- Campaign analytics store (Cloudflare D1, staging first). Holds ONLY allowlisted campaign-level values.
-- Never add case content, names, emails, phones, URLs, user ids or free text to this table.
CREATE TABLE IF NOT EXISTS campaign_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  event TEXT NOT NULL CHECK (event IN ('page_view', 'analysis_completed', 'analysis_failed', 'signup_completed', 'purchase_completed')),
  path TEXT NOT NULL,
  tier TEXT CHECK (tier IS NULL OR tier IN ('free', 'paid')),
  utm_source TEXT NOT NULL DEFAULT '',
  utm_medium TEXT NOT NULL DEFAULT '',
  utm_campaign TEXT NOT NULL DEFAULT '',
  utm_content TEXT NOT NULL DEFAULT '',
  value_cents INTEGER NOT NULL DEFAULT 0 CHECK (value_cents >= 0)
);
CREATE INDEX IF NOT EXISTS campaign_events_time_event ON campaign_events (occurred_at, event);
