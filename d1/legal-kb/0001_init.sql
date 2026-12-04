-- Legal knowledge base schema for Cloudflare D1. Mirrors legal-intelligence-engine/src/kb/store.py.
-- NOT APPLIED to any D1 database. Create the database and apply this only after Chris approves.
-- Loader: shared/legal-intelligence/d1-kb.ts. Learning-queue writes must be human-reviewed before promotion.

CREATE TABLE IF NOT EXISTS authorities (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  short_name TEXT NOT NULL,
  tier TEXT NOT NULL,
  hierarchy_level INTEGER NOT NULL,
  jurisdiction TEXT NOT NULL,
  citation TEXT NOT NULL,
  effective_date TEXT NOT NULL,
  repeal_date TEXT,
  source_url TEXT NOT NULL,
  source_reliability TEXT NOT NULL,
  verification_status TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sections (
  section_id TEXT PRIMARY KEY,
  authority_id TEXT NOT NULL REFERENCES authorities(id),
  section_number TEXT NOT NULL,
  title TEXT NOT NULL,
  tier TEXT NOT NULL,
  hierarchy_level INTEGER NOT NULL,
  effective_date TEXT NOT NULL,
  superseded_date TEXT,
  source_url TEXT NOT NULL,
  text TEXT NOT NULL,
  keywords_json TEXT NOT NULL,
  cross_references_json TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  corpus_version TEXT NOT NULL
);

-- Unique: the database enforces one section per content hash, so a racing duplicate promotion fails atomically.
CREATE UNIQUE INDEX IF NOT EXISTS sections_content_hash_uq ON sections (content_hash);

CREATE TABLE IF NOT EXISTS learning_queue (
  queue_id INTEGER PRIMARY KEY AUTOINCREMENT,
  submitted_at TEXT NOT NULL,
  submitted_by TEXT NOT NULL,
  authority_title TEXT NOT NULL,
  section_number TEXT NOT NULL,
  proposed_text TEXT NOT NULL,
  source_url TEXT NOT NULL,
  effective_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_human_review',
  review_notes TEXT
);
