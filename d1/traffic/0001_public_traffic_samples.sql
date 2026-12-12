-- Additive and isolated from campaign analytics, authentication, and case storage.
-- Apply to a dedicated QA D1 first; never apply to production without approval.
CREATE TABLE IF NOT EXISTS public_traffic_views (
  view_key TEXT PRIMARY KEY CHECK(length(view_key) = 64),
  visit_key TEXT NOT NULL CHECK(length(visit_key) = 64),
  captured_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  page TEXT NOT NULL,
  source TEXT NOT NULL,
  campaign TEXT NOT NULL,
  active_ms INTEGER NOT NULL CHECK(active_ms BETWEEN 0 AND 3600000),
  class_rank INTEGER NOT NULL CHECK(class_rank BETWEEN 0 AND 7)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS public_traffic_time ON public_traffic_views(captured_at);
CREATE INDEX IF NOT EXISTS public_traffic_visit ON public_traffic_views(visit_key);
