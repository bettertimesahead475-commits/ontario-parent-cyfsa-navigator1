import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const testModule = process.env.CYFSA_RETENTION_TEST_PGLITE;
if (!testModule) throw new Error('Set CYFSA_RETENTION_TEST_PGLITE to the disposable PGlite module location.');
const { PGlite } = await import(testModule);
const db = new PGlite();
try {
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA storage; GRANT USAGE ON SCHEMA storage TO service_role;
    CREATE TABLE storage.buckets(id text primary key, public boolean, versioning_status text);
    CREATE TABLE storage.objects(id uuid primary key, name text, bucket_id text, created_at timestamptz, updated_at timestamptz, archived_at timestamptz);
    CREATE TABLE public.analyzer_jobs(job_id text primary key, status text, lease_expires_at timestamptz, updated_at timestamptz, completed_at timestamptz);
    GRANT SELECT ON storage.buckets, storage.objects, public.analyzer_jobs TO service_role;
    INSERT INTO storage.buckets VALUES ('analysis_jobs', false, 'DISABLED');
    INSERT INTO public.analyzer_jobs VALUES
      ('complete-job1','completed',NULL, now()-interval '48h', now()-interval '48h'),
      ('pending-job01','queued',NULL, now()-interval '48h',NULL),
      ('leased-job001','running',now()+interval '5m', now()-interval '48h',NULL),
      ('recent-job001','completed',NULL, now()-interval '2h',now()-interval '2h');
    INSERT INTO storage.objects
    SELECT ('aaaaaaaa-aaaa-4aaa-8aaa-'||lpad(i::text,12,'0'))::uuid, name, bucket, now()-age, now()-age, archived
    FROM (VALUES
      (1,'complete-job1.json','analysis_jobs',interval '48h',NULL::timestamptz),
      (2,'inputs/complete-job1.json','analysis_jobs',interval '48h',NULL),
      (3,'checkpoints/complete-job1/extract.json','analysis_jobs',interval '48h',NULL),
      (4,'inputs/pending-job01.json','analysis_jobs',interval '48h',NULL),
      (5,'leased-job001.json','analysis_jobs',interval '48h',NULL),
      (6,'recent-job001.json','analysis_jobs',interval '48h',NULL),
      (7,'old-legacy-1.json','analysis_jobs',interval '5 days',NULL),
      (8,'unrelated/file.json','analysis_jobs',interval '48h',NULL),
      (9,'complete-job2.json','case_documents',interval '48h',NULL),
      (10,'fresh-object1.json','analysis_jobs',interval '2h',NULL),
      (11,'archive-job01.json','analysis_jobs',interval '48h',now())
    ) AS v(i,name,bucket,age,archived);`);
  const file = 'supabase/migrations_pending_approval/20261207041244_prepare_analysis_storage_retention.sql';
  await db.exec(readFileSync(file,'utf8'));
  const query = "select object_name from public.navigator_analysis_storage_expiry_candidates(now()-interval '3 days', 25)";
  await db.exec("set role service_role");
  const eligible = (await db.query(query)).rows.map(x=>x.object_name).sort();
  assert.deepEqual(eligible, ['checkpoints/complete-job1/extract.json','complete-job1.json','inputs/complete-job1.json']);
  await assert.rejects(db.query("select * from public.navigator_analysis_storage_expiry_candidates(now()-interval '3 days', 26)"), /Invalid Analyzer retention scope/);
  await db.exec("reset role; set role authenticated");
  await assert.rejects(db.query(query), /permission denied/);
  await db.exec("reset role; update storage.buckets set versioning_status='ENABLED'; set role service_role");
  await assert.rejects(db.query(query), /private, non-versioned/);
  await db.exec("reset role; " + readFileSync(file.replace(/\.sql$/,'.down.sql'),'utf8'));
  await assert.rejects(db.query(query), /does not exist/);
  console.log('PostgreSQL fixture passed: expired selection, no historical/recent/active/unrelated files, access control, bucket safety, rollback.');
} finally { await db.close(); }
