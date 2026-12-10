-- Pause the scheduled cleaner before removing its read-only candidate RPC.
DROP FUNCTION IF EXISTS public.navigator_analysis_storage_expiry_candidates(timestamptz, integer);
