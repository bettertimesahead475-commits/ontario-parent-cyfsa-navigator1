-- Release preflight: apply only to the approved Supabase target with a verified backup.
-- Case document bytes are accessed by the owner-checked server API using its service role.
-- Do not add public or direct client policies. Roll back the application without deleting the bucket.
BEGIN;

INSERT INTO storage.buckets (id, name, public)
VALUES ('case_documents', 'case_documents', false)
ON CONFLICT (id) DO NOTHING;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM storage.buckets
    WHERE id = 'case_documents' AND name = 'case_documents' AND public IS FALSE
  ) THEN
    RAISE EXCEPTION 'case_documents must be a private bucket';
  END IF;
END
$$;

COMMIT;
