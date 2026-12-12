import { isTrafficLiveHost, isTrafficQaPreview, TRAFFIC_QA_HOST, TRAFFIC_MAX_BYTES, TRAFFIC_PROOF, type TrafficVerification } from '../../shared/trafficAnalytics';

export type TrafficStatement = {
  bind(...values: unknown[]): TrafficStatement;
  run(): Promise<unknown>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
};
export type TrafficDb = { prepare(sql: string): TrafficStatement };
export type TrafficEnv = {
  TRAFFIC_DB?: TrafficDb;
  TRAFFIC_HMAC_KEY?: string;
  TRAFFIC_ENABLED?: string;
  TRAFFIC_SCOPE?: 'production' | 'isolated-qa';
  TRAFFIC_QA_PREVIEW_HOST?: string;
  TRAFFIC_RETENTION_READY?: string;
};
export type TrafficMode = 'owner' | 'product-test';
const TAG = '__Secure-cyfsa-traffic-mode';
const tagAge = 30 * 24 * 3600;
const enc = new TextEncoder();

export function trafficConfigured(env: TrafficEnv, url: URL): boolean {
  if (env.TRAFFIC_ENABLED !== 'true' || env.TRAFFIC_RETENTION_READY !== 'true' || !env.TRAFFIC_DB
    || (env.TRAFFIC_HMAC_KEY?.length ?? 0) < 32 || url.protocol !== 'https:') return false;
  return env.TRAFFIC_SCOPE === 'production' ? isTrafficLiveHost(url.hostname)
    : env.TRAFFIC_SCOPE === 'isolated-qa' && (url.hostname === TRAFFIC_QA_HOST
      || (isTrafficQaPreview(url.hostname) && url.hostname === env.TRAFFIC_QA_PREVIEW_HOST));
}

export function sameOriginWrite(request: Request): boolean {
  return request.headers.get('origin') === new URL(request.url).origin
    && ['', 'same-origin'].includes(request.headers.get('sec-fetch-site') || '');
}

export async function trafficPayload(request: Request): Promise<unknown> {
  if (!/^application\/json(?:;|$)/i.test(request.headers.get('content-type') || '')) return null;
  const declared = request.headers.get('content-length');
  if (declared && (!/^\d{1,6}$/.test(declared) || Number(declared) > TRAFFIC_MAX_BYTES)) return null;
  // Bound streamed bodies too. An absent Content-Length must not allow unbounded request buffering.
  const reader = request.body?.getReader();
  if (!reader) return null;
  const sink = new Uint8Array(TRAFFIC_MAX_BYTES);
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (size + chunk.value.length > sink.length) { await reader.cancel(); return null; }
      sink.set(chunk.value, size);
      size += chunk.value.length;
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(sink.subarray(0, size)));
  } catch { return null; }
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}
async function key(secret: string) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
export async function transientTrafficRateKey(secret: string, address: string): Promise<string> {
  return hex(await crypto.subtle.sign('HMAC', await key(secret), enc.encode('rate:' + address)));
}

export async function trafficKeys(secret: string, visit: string, view: string) {
  const k = await key(secret);
  const signed = (s: string) => crypto.subtle.sign('HMAC', k, enc.encode(s)).then(hex);
  return Promise.all([signed('visit:' + visit), signed('view:' + visit + ':' + view)]);
}

export async function makeModeCookie(mode: TrafficMode | 'clear', secret: string, now = Date.now()): Promise<string> {
  const attrs = '; Path=/api/traffic-event; Secure; HttpOnly; SameSite=Strict';
  if (mode === 'clear') return TAG + '=; Max-Age=0' + attrs;
  const value = mode + '.' + (Math.floor(now / 1000) + tagAge);
  const mac = hex(await crypto.subtle.sign('HMAC', await key(secret), enc.encode('mode:' + value)));
  return TAG + '=' + value + '.' + mac + '; Max-Age=' + tagAge + attrs;
}

export async function verifiedTrafficMode(request: Request, secret: string, now = Date.now()): Promise<TrafficMode | undefined> {
  const tag = request.headers.get('cookie')?.split(';').map(x => x.trim()).find(x => x.startsWith(TAG + '='));
  const result = /^(owner|product-test)\.(\d{10})\.([0-9a-f]{64})$/.exec(tag?.slice(TAG.length + 1) ?? '');
  if (!result) return;
  const [, mode, expiry, mac] = result;
  const t = Math.floor(now / 1000);
  if (Number(expiry) <= t || Number(expiry) > t + tagAge) return;
  const bytes = Uint8Array.from(mac.match(/../g)!, x => parseInt(x, 16));
  if (await crypto.subtle.verify('HMAC', await key(secret), bytes, enc.encode('mode:' + mode + '.' + expiry))) return mode as TrafficMode;
}

export const trafficHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

// These proofs are tab-bound, short-lived, and contain no identity. They have no authority
// outside the analytics intake and are not written to D1 or cached on disk.
const verifyAge = 120;
export async function makeTrafficProof(visit: string, type: TrafficVerification, secret: string, now = Date.now()) {
  const until = Math.floor(now / 1000) + verifyAge;
  const label = type + '.' + until;
  const mac = hex(await crypto.subtle.sign('HMAC', await key(secret), enc.encode('verified-traffic:v1:' + visit + ':' + label)));
  return { proof: label + '.' + mac, expiresAt: until * 1000 };
}

export async function checkTrafficProof(proof: string | undefined, visit: string, secret: string, now = Date.now()): Promise<TrafficVerification | undefined> {
  if (!proof || !TRAFFIC_PROOF.test(proof)) return;
  const [type, until, mac] = proof.split('.');
  const t = Math.floor(now / 1000);
  if (Number(until) <= t || Number(until) > t + verifyAge) return;
  const bytes = Uint8Array.from(mac.match(/../g)!, x => parseInt(x, 16));
  if (await crypto.subtle.verify('HMAC', await key(secret), bytes,
    enc.encode('verified-traffic:v1:' + visit + ':' + type + '.' + until))) return type as TrafficVerification;
}
