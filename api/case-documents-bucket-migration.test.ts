import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Case files are private to each account. Only the owner-checked server API reads the bucket, with its service
// role; no browser key may read or list it directly. These checks keep the pending migration that way.
const sql = readFileSync(new URL('../supabase/migrations_pending_approval/create_private_case_document_bucket.sql', import.meta.url), 'utf8');
const code = sql.split('\n').filter(line => !line.trim().startsWith('--')).join('\n');

describe('case_documents bucket migration', () => {
  it('creates the bucket as private and refuses to finish if it is public', () => {
    expect(code).toMatch(/VALUES \('case_documents', 'case_documents', false\)/);
    expect(code).toMatch(/public IS FALSE/);
    expect(code).toMatch(/RAISE EXCEPTION/);
  });

  it('grants no direct browser access: no storage policies, grants or public switch', () => {
    expect(code).not.toMatch(/CREATE\s+POLICY/i);
    expect(code).not.toMatch(/\bGRANT\b/i);
    expect(code).not.toMatch(/public\s*=\s*true/i);
    expect(code).not.toMatch(/DISABLE\s+ROW\s+LEVEL\s+SECURITY/i);
  });
});
