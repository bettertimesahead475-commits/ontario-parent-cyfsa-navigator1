-- Legal Assistant case review budget. Metadata only: no questions, names, documents, prompts or answers.
-- Apply to an approved database only. Neither this migration nor the API route activates paid inference.
CREATE TABLE IF NOT EXISTS workspace_legal_review_budget (
  attempt_id TEXT PRIMARY KEY,
  utc_day TEXT NOT NULL,
  anonymous_account TEXT NOT NULL,
  reserved_cents INTEGER NOT NULL CHECK (reserved_cents > 0)
);
CREATE INDEX IF NOT EXISTS workspace_legal_review_budget_day_account
  ON workspace_legal_review_budget (utc_day, anonymous_account);
