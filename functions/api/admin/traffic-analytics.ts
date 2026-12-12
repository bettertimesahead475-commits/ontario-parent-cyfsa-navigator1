import { requireAdmin, DEFAULT_ADMIN_EMAILS, type AdminAuthEnv } from '../_admin-auth';
import { makeModeCookie, trafficConfigured, sameOriginWrite, trafficHeaders, trafficPayload, type TrafficEnv } from '../_traffic-runtime';
import { TRAFFIC_CLASSES, TRAFFIC_WINDOW_DAYS, type TrafficClass } from '../../../shared/trafficAnalytics';

type Env = TrafficEnv & AdminAuthEnv & { TRAFFIC_OWNER_EMAIL?: string };
type Context = { request: Request; env: Env };
type Verify = typeof requireAdmin;

const selection = `WITH samples AS (
  SELECT visit_key, captured_at, page, source, campaign, active_ms, class_rank
  FROM public_traffic_views WHERE captured_at >= ? AND captured_at < ?
), visits AS (
  SELECT visit_key, MAX(class_rank) AS rank, COUNT(*) AS views, SUM(active_ms) AS ms,
    MIN(captured_at) AS first_seen, MIN(source) AS source, MIN(campaign) AS campaign
  FROM samples GROUP BY visit_key
)`;
type Metrics = { visits: number; views: number; ms: number };
type Dimension = Metrics & { label: string; campaign?: string };
const zero = { visits: 0, views: 0, ms: 0 };
const reply = (b: unknown, status = 200, cookie?: string) =>
  Response.json(b, { status, headers: { ...trafficHeaders, ...(cookie ? { 'Set-Cookie': cookie } : {}) } });
const owner = (env: Env) => (env.TRAFFIC_OWNER_EMAIL || DEFAULT_ADMIN_EMAILS[0]).trim().toLowerCase();

export async function trafficAdminGet({ request, env }: Context, verify: Verify = requireAdmin, now = new Date()): Promise<Response> {
  const auth = await verify(request, env);
  if ('response' in auth) return auth.response;
  const u = new URL(request.url);
  const canMarkOwner = auth.admin.email === owner(env);
  if (!trafficConfigured(env, u)) return reply({ configured: false, canMarkOwner });
  const days = u.searchParams.get('days') || '7';
  if (!['7', String(TRAFFIC_WINDOW_DAYS)].includes(days)) return reply({ error: 'Choose a 7- or 30-day period.' }, 400);
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  const start = new Date(end.getTime() - Number(days) * 86_400_000);
  const endISO = end.toISOString();
  const startISO = start.toISOString();
  const verifiedRank = TRAFFIC_CLASSES.indexOf('verified-account');
  const guestRank = TRAFFIC_CLASSES.indexOf('likely-visitor');
  const src = `SELECT rank, source AS label, campaign, COUNT(*) AS visits, SUM(views) AS views, SUM(ms) AS ms
    FROM visits WHERE rank IN (?, ?) GROUP BY rank, source, campaign ORDER BY visits DESC, source, campaign`;
  const pages = `SELECT v.rank, s.page AS label, COUNT(DISTINCT s.visit_key) AS visits, COUNT(*) AS views, SUM(s.active_ms) AS ms
    FROM samples s JOIN visits v ON v.visit_key = s.visit_key WHERE v.rank IN (?, ?)
    GROUP BY v.rank, s.page ORDER BY views DESC, s.page`;
  const daysSql = `SELECT rank, substr(first_seen,1,10) AS label, COUNT(*) AS visits, SUM(views) AS views, SUM(ms) AS ms
    FROM visits WHERE rank IN (?, ?) GROUP BY rank, label ORDER BY label DESC`;
  const classes = `SELECT rank, COUNT(*) AS visits, SUM(views) AS views, SUM(ms) AS ms FROM visits GROUP BY rank`;
  type Ranked = Dimension & { rank: number };
  async function report<T>(sql: string, ...ranks: number[]): Promise<T[]> {
    return (await env.TRAFFIC_DB!.prepare(selection + '\n' + sql).bind(startISO, endISO, ...ranks).all<T>()).results ?? [];
  }
  try {
    const ranks = [verifiedRank, guestRank];
    const [raw, sources, byPage, dates] = await Promise.all([
      report<Metrics & { rank: number }>(classes), report<Ranked>(src, ...ranks),
      report<Ranked>(pages, ...ranks), report<Ranked>(daysSql, ...ranks),
    ]);
    const forRank = (rows: Ranked[], rank: number) =>
      rows.filter(r => r.rank === rank).map(({ rank: _rank, ...row }) => row);
    const dimensions = (rank: number) => ({ sources: forRank(sources, rank), pages: forRank(byPage, rank), days: forRank(dates, rank) });
    const segments = Object.fromEntries(TRAFFIC_CLASSES.map((label, rank) => {
      const row = raw.find(v => v.rank === rank);
      return [label, row ? { visits: row.visits, views: row.views, ms: row.ms } : zero];
    })) as Record<TrafficClass, Metrics>;
    return reply({ configured: true, canMarkOwner, range: { from: startISO.slice(0, 10), through: new Date(end.getTime() - 1).toISOString().slice(0, 10), zone: 'UTC' },
      segments, verified: dimensions(verifiedRank), guests: dimensions(guestRank) });
  } catch {
    return reply({ error: 'Engagement storage is unavailable. No zero totals were assumed.' }, 503);
  }
}

export async function trafficAdminPost({ request, env }: Context, verify: Verify = requireAdmin): Promise<Response> {
  const auth = await verify(request, env);
  if ('response' in auth) return auth.response;
  if (!sameOriginWrite(request)) return reply({ error: 'Origin not allowed.' }, 403);
  const input = await trafficPayload(request);
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 1 || !Object.hasOwn(input, 'mode')) {
    return reply({ error: 'Select a browser label.' }, 400);
  }
  const { mode } = input as { mode: unknown };
  if (mode !== 'owner' && mode !== 'product-test' && mode !== 'clear') return reply({ error: 'Unknown browser label.' }, 400);
  if (mode === 'owner' && auth.admin.email !== owner(env)) return reply({ error: 'Only the owner can set the owner label.' }, 403);
  if (mode !== 'clear' && !trafficConfigured(env, new URL(request.url))) return reply({ error: 'Traffic tagging is disabled.' }, 503);
  const cookie = await makeModeCookie(mode, env.TRAFFIC_HMAC_KEY || '');
  return reply({ ok: true, mode }, 200, cookie);
}

export const onRequestGet = (c: Context) => trafficAdminGet(c);
export const onRequestPost = (c: Context) => trafficAdminPost(c);
