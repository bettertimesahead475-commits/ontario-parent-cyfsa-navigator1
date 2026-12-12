/**
 * Cloudflare Pages Functions — official court-form registry, read-only.
 *
 * GET /api/official-forms                                   active forms (optional ?cyfsaRelevant=true|false)
 * GET /api/official-forms/:formId/current-version           the explicitly verified CURRENT version, or 404
 * GET /api/official-forms/versions/:versionId/templates     template metadata for a version (no storage location)
 * GET /api/official-forms/templates/:templateId             one template's public metadata (no storage location)
 *
 * Public reference data (blank government forms), so no sign-in is required. The service-role key is read
 * server-side only and is never returned. Storage bucket and path are never exposed. Storage itself is not
 * wired yet: see OfficialFormsEnv.OFFICIAL_FORMS_BUCKET below and legal-reference/official-forms/VERIFICATION_2026-12-04.md.
 */
import { normalizeApiKey } from '../_supabase-key';
import { resolveSupabaseTarget, type SupabaseTargetEnv } from '../_supabase-target';

export interface OfficialFormsEnv extends SupabaseTargetEnv {
  STAGING_SUPABASE_URL?: string;
  STAGING_SUPABASE_SERVICE_ROLE_KEY?: string;
  /** Optional R2 binding for template bytes. Not configured on the account yet, so nothing reads it. */
  OFFICIAL_FORMS_BUCKET?: unknown;
}
export interface OfficialFormsDependencies { fetcher?: typeof fetch }

class RegistryError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
const HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: HEADERS });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FORM_COLUMNS = 'id,jurisdiction,form_number,official_title,rule_family,category,cyfsa_relevant,is_active,is_synthetic';
const VERSION_COLUMNS = 'id,form_id,version_label,official_revision_date,effective_from,effective_to,currentness_status,supersedes_version_id,first_verified_at,last_verified_at';
const TEMPLATE_COLUMNS = 'id,form_version_id,file_format,mime_type,byte_size,sha256_hex,is_synthetic,trust_status';

export async function handleOfficialForms(request: Request, env: OfficialFormsEnv, deps: OfficialFormsDependencies = {}): Promise<Response> {
  try {
    if (request.method !== 'GET') throw new RegistryError(405, 'METHOD_NOT_ALLOWED', 'Only GET is supported.');
    // Route through the environment guard (#234): APP_ENVIRONMENT=production selects the production pair and never falls back to staging.
    const target = resolveSupabaseTarget(env);
    const key = normalizeApiKey(target.serviceRoleKey);
    if (!target.url || !key) throw new RegistryError(503, 'REGISTRY_UNAVAILABLE', 'The official form registry is not available right now.');
    const fetcher = deps.fetcher || fetch;
    const url = new URL(request.url);
    const parts = url.pathname.replace(/^\/api\/official-forms\/?/, '').split('/').filter(Boolean);

    async function query(table: string, params: Record<string, string>): Promise<any[]> {
      const endpoint = new URL('/rest/v1/' + table, target.url);
      for (const [k, v] of Object.entries(params)) endpoint.searchParams.set(k, v);
      const res = await fetcher(endpoint.toString(), {
        method: 'GET',
        headers: { apikey: key!, Authorization: 'Bearer ' + key!, Accept: 'application/json' },
        // Workers reject redirect:'error'; manual never follows redirects and non-2xx fails closed below.
        redirect: 'manual',
        signal: AbortSignal.timeout(8000)
      });
      if (!res.ok) throw new RegistryError(503, 'REGISTRY_UNAVAILABLE', 'The official form registry is not available right now.');
      const body = await res.json();
      if (!Array.isArray(body)) throw new RegistryError(503, 'REGISTRY_UNAVAILABLE', 'The official form registry is not available right now.');
      return body;
    }
    const requireId = (value: string | undefined, label: string) => {
      if (!value || !uuid.test(value)) throw new RegistryError(400, 'INVALID_INPUT', `${label} must be a UUID.`);
      return value;
    };

    if (parts.length === 0) {
      const filter = url.searchParams.get('cyfsaRelevant');
      const params: Record<string, string> = { select: FORM_COLUMNS, is_active: 'eq.true', order: 'form_number.asc', limit: '500' };
      if (filter === 'true' || filter === 'false') params.cyfsa_relevant = 'eq.' + filter;
      return json(await query('navigator_official_forms', params).then(rows => rows.map(mapForm)));
    }
    if (parts.length === 2 && parts[1] === 'current-version') {
      const formId = requireId(parts[0], 'formId');
      const rows = await query('navigator_official_form_versions', { select: VERSION_COLUMNS, form_id: 'eq.' + formId, currentness_status: 'eq.CURRENT', last_verified_at: 'not.is.null', limit: '2' });
      if (rows.length !== 1) throw new RegistryError(404, 'NO_VERIFIED_CURRENT_VERSION', 'No explicitly verified current version is available for this form.');
      return json(mapVersion(rows[0]));
    }
    if (parts.length === 3 && parts[0] === 'versions' && parts[2] === 'templates') {
      const versionId = requireId(parts[1], 'versionId');
      const rows = await query('navigator_official_form_templates', { select: TEMPLATE_COLUMNS, form_version_id: 'eq.' + versionId, limit: '100' });
      return json(rows.map(mapTemplate));
    }
    if (parts.length === 2 && parts[0] === 'templates') {
      const templateId = requireId(parts[1], 'templateId');
      const rows = await query('navigator_official_form_templates', { select: TEMPLATE_COLUMNS, id: 'eq.' + templateId, limit: '1' });
      if (rows.length !== 1) throw new RegistryError(404, 'NOT_FOUND', 'Official form template not found.');
      return json(mapTemplate(rows[0]));
    }
    throw new RegistryError(404, 'API_ROUTE_NOT_FOUND', 'No official-form route matches this request.');
  } catch (e) {
    if (e instanceof RegistryError) return json({ code: e.code, error: e.message }, e.status);
    return json({ code: 'INTERNAL_ERROR', error: 'An unexpected error occurred.' }, 500);
  }
}

function mapForm(r: any) {
  return { id: r.id, jurisdiction: r.jurisdiction, formNumber: r.form_number, officialTitle: r.official_title, ruleFamily: r.rule_family, category: r.category, cyfsaRelevant: r.cyfsa_relevant, isActive: r.is_active, isSynthetic: r.is_synthetic };
}
function mapVersion(r: any) {
  return { id: r.id, formId: r.form_id, versionLabel: r.version_label, officialRevisionDate: r.official_revision_date, effectiveFrom: r.effective_from, effectiveTo: r.effective_to, currentnessStatus: r.currentness_status, supersedesVersionId: r.supersedes_version_id, firstVerifiedAt: r.first_verified_at, lastVerifiedAt: r.last_verified_at };
}
function mapTemplate(r: any) {
  return { id: r.id, formVersionId: r.form_version_id, fileFormat: r.file_format, mimeType: r.mime_type, byteSize: r.byte_size, sha256Hex: r.sha256_hex, isSynthetic: r.is_synthetic, trustStatus: r.trust_status };
}

export const onRequestGet = ({ request, env }: { request: Request; env: OfficialFormsEnv }) => handleOfficialForms(request, env);
