-- This RPC selects storage metadata only. It does not delete or modify anything.
-- The server-only Cloudflare scheduled trigger deletes via the Supabase Storage API.
-- Apply only after explicit production approval and a verified recovery plan.

BEGIN;

CREATE FUNCTION public.navigator_analysis_storage_expiry_candidates(p_since timestamptz, p_limit integer DEFAULT 25)
RETURNS TABLE (object_name text, object_id uuid, last_modified timestamptz, created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  v_cutoff timestamptz := pg_catalog.now() - interval '24 hours';
BEGIN
  IF p_since IS NULL OR p_since = '-infinity'::timestamptz OR p_since > pg_catalog.now()
    OR p_limit IS NULL OR p_limit < 1 OR p_limit > 25 THEN
    RAISE EXCEPTION 'Invalid Analyzer retention scope';
  END IF;

  -- Deleting a versioned object would only hide the payload behind a delete marker.
  IF NOT EXISTS (
    SELECT 1 FROM storage.buckets b
    WHERE b.id = 'analysis_jobs' AND b.public IS FALSE
      AND pg_catalog.to_jsonb(b)->>'versioning_status' = 'DISABLED'
  ) THEN
    RAISE EXCEPTION 'Analyzer retention requires a private, non-versioned job bucket';
  END IF;

  RETURN QUERY
    WITH objects AS (
      SELECT o.name, o.id, o.created_at AS creation,
        greatest(o.created_at, o.updated_at) AS object_modified,
        CASE
          WHEN o.name ~ '^inputs/[A-Za-z0-9_-]{8,128}\.json$' THEN split_part(split_part(o.name,'/',2),'.',1)
          WHEN o.name ~ '^checkpoints/[A-Za-z0-9_-]{8,128}/[a-z][A-Za-z0-9]{0,40}\.json$' THEN split_part(o.name,'/',2)
          WHEN o.name ~ '^[A-Za-z0-9_-]{8,128}\.json$' THEN split_part(o.name,'.',1)
          ELSE NULL
        END AS associated_job
      FROM storage.objects o
      WHERE o.bucket_id = 'analysis_jobs' AND o.created_at >= p_since AND o.created_at <= v_cutoff
        AND greatest(o.created_at, o.updated_at) <= v_cutoff
        AND pg_catalog.to_jsonb(o)->>'archived_at' IS NULL
        AND o.name ~ '^([A-Za-z0-9_-]{8,128}\.json|inputs/[A-Za-z0-9_-]{8,128}\.json|checkpoints/[A-Za-z0-9_-]{8,128}/[a-z][A-Za-z0-9]{0,40}\.json|assessment_sources/[0-9a-f]{64}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{64}\.json)$'
    )
    SELECT o.name, o.id, greatest(o.object_modified, j.updated_at), o.creation
    FROM objects o
    LEFT JOIN public.analyzer_jobs j ON j.job_id = o.associated_job
    WHERE j.job_id IS NULL OR (
      j.status IN ('completed','failed')
      AND (j.lease_expires_at IS NULL OR j.lease_expires_at <= pg_catalog.now())
      AND greatest(j.updated_at, j.completed_at) <= v_cutoff
    )
    ORDER BY greatest(o.object_modified, j.updated_at), o.name
    LIMIT p_limit;
END;
$$;

REVOKE ALL ON FUNCTION public.navigator_analysis_storage_expiry_candidates(timestamptz, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.navigator_analysis_storage_expiry_candidates(timestamptz, integer) TO service_role;
COMMIT;
