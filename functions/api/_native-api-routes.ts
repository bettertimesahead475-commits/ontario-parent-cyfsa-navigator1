/**
 * Methods served by native Pages Functions, per route. Pages sends a request whose method has no
 * handler (for example a GET or an OPTIONS preflight to a POST-only endpoint) to the [[path]]
 * catch-all. Without this map the catch-all answered every such request with the misleading
 * "Cloudflare staging API is not yet configured", which hid the real cause (a method mismatch).
 *
 * api/cloudflare-native-api-routes.test.ts keeps this in sync with the exports in functions/api.
 * 'ALL' means the module exports a method-independent onRequest.
 */
import { trimCharacters } from '../../shared/linearText';

export const NATIVE_API_ROUTES: Record<string, readonly string[]> = {
  '/api/access-pricing': ['GET'],
  '/api/activate-code': ['POST'],
  '/api/admin/analyzer-provider-check': ['ALL'],
  '/api/admin/gemini-models': ['GET'],
  '/api/admin/traffic-analytics': ['GET', 'POST'],
  '/api/admin/trust-interac': ['ALL'],
  '/api/analyze': ['POST'],
  '/api/isolated-staging/jobs': ['POST'],
  '/api/analyzer-usage': ['GET'],
  '/api/case-timeline': ['POST'],
  '/api/claim-purchase': ['POST'],
  '/api/analytics-event': ['POST'],
  '/api/csp-report': ['POST'],
  '/api/deep-scan': ['POST'],
  '/api/extract-evidence': ['POST'],
  '/api/extract-text': ['POST'],
  '/api/final-case-assessment': ['ALL'],
  '/api/health': ['GET'],
  '/api/lawyer-intake': ['POST'],
  '/api/my-payments': ['GET'],
  '/api/request-access': ['POST'],
  '/api/rag-query': ['POST'],
  '/api/review-matters': ['GET'],
  '/api/search-connectors': ['POST'],
  '/api/status': ['GET'],
  '/api/traffic-event': ['POST'],
  '/api/traffic-verify': ['POST'],
  '/api/transcribe-audio': ['POST'],
  '/api/transcribe': ['POST'],
  '/api/v2/legal-chat': ['ALL'],
  '/api/v2/legal-chat-history': ['ALL'],
  '/api/v2/legal-chat-document-review': ['ALL'],
  '/api/v2/navigator-chat': ['ALL'],
  '/api/v2/navigator-history': ['ALL'],
  '/api/v2/navigator-memory': ['ALL'],
  '/api/v2/navigator-speech': ['ALL'],
  '/api/document-reanalysis': ['ALL'],
  '/api/trust-interac-confirm': ['POST'],
  '/api/workspace/cases': ['GET', 'POST'],
};

/** Allowed methods for a native route path (ignoring a trailing slash), or null when not native. */
export function nativeRouteMethods(pathname: string): readonly string[] | null {
  // trimCharacters: linear equivalent of .replace(/\/+$/, ''), which rescanned every run of slashes in the path.
  const normalized = pathname.length > 1 ? trimCharacters(pathname, '/', { end: true }) : pathname;
  if (/^\/api\/analyze\/job\/[^/]+$/.test(normalized)) return ['GET'];
  return NATIVE_API_ROUTES[normalized] ?? null;
}
