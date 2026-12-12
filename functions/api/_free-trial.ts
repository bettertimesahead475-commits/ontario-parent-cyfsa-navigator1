/**
 * Free-trial entitlements (owner policy 2026-11-27, narrowed by owner directive #272 on 2026-12-10): every eligible
 * verified account gets ONE free Quick Document Review and ONE free Forensic Deep Scan, lifetime, never replenished,
 * both of the same single demonstration document (`fdd:<h>` below). Final Case Assessment and audio transcription
 * are paid only. Engineering record: engineering/FREE_TRIAL_POLICY_20261127.md.
 *
 * Enforcement reuses the live, qualified free_reserve_scan / free_finalize_scan / free_release_scan functions
 * (per-key advisory lock, one transaction, idempotent per request id), so no schema change is needed. Counter keys
 * (rows of public.free_usage; none collides with a Firebase uid, which has no ':'):
 * - `fq:<h>` / `ff:<h>`: the Quick / Forensic trial, h = sha256 of the normalized verified email. Keying on the email
 *   (not the uid) means deleting and re-creating an account, or a Gmail dot/+tag alias, never gets a second trial.
 * - the legacy uid counter: an account that started under the earlier 3-free-Quick-Reviews offer keeps what it was
 *   granted (3 minus what it used), reserved on that same counter.
 * - `fdd:<h>`: the demonstration document; its one reservation's request id is `doc_<canonical document id>`.
 * - `fox:<h>`: lifetime OCR extractions for an account without a paid session (OCR is only for entitled processing).
 * - `fip:<h>:<yyyymmdd>` / `fim:<h>:<yyyymm>`: trials started per client IP per day / month (abuse detection).
 * - `plat:<lane>:<yyyymmdd>`: platform-wide daily caps checked before any provider call (lanes: paid, fq, ff, ocr).
 *   Free lanes stop first, and stop entirely once paid volume reaches FREE_TRIAL_PAUSE_AT_PAID_DAILY, so paid
 *   customers keep the capacity when the budget is constrained.
 * The reservation id is `free_res_<key>_<32 hex>`, so release and finalize recover the key from it (queue consumer).
 */
import type { CreditRpc } from './_paid-credit-reservation';
import { normalizeApiKey } from './_supabase-key';
import { resolveSupabaseTarget, type SupabaseTargetEnv } from './_supabase-target';
import { reserveFreeScan } from './_free-credit-reservation';
import { finalizeFreeScan, releaseFreeScan } from './_free-credit-lifecycle';

export type FreeTrialKind = 'quick' | 'forensic';

export const FREE_TRIAL_LIMITS: Record<FreeTrialKind, number> = { quick: 1, forensic: 1 };
/** Free Quick Reviews granted under the superseded offer; honoured for accounts that already started using it. */
export const LEGACY_FREE_QUICK_LIMIT = 3;
/** Per free scan: 10 MB file, 30 pages (owner decision). Paid limits are unchanged (_document-extraction.ts). */
export const FREE_TRIAL_MAX_BYTES = 10 * 1024 * 1024;
export const FREE_TRIAL_MAX_PAGES = 30;
/** Text accepted by a free analysis: 30 pages at ~3,500 characters a page; Quick keeps its 75,000 ceiling. */
export const FREE_TRIAL_MAX_CHARS: Record<FreeTrialKind, number> = { quick: 75_000, forensic: 105_000 };
/**
 * OCR reads per account without a paid session, lifetime: one read for each free analysis, and none beyond them.
 * OCR is only in support of an authorised analysis (owner decision 2026-11-27), so there is no standalone allowance.
 */
export const FREE_OCR_LIFETIME_LIMIT = FREE_TRIAL_LIMITS.quick + FREE_TRIAL_LIMITS.forensic;
/**
 * Provider runs one free entitlement may start in its lifetime. A failed run returns the entitlement, so without this
 * a document that always fails could be retried at our expense forever. A request still running is joined and spends nothing.
 */
export const FREE_TRIAL_MAX_ATTEMPTS = 3;
/** The run-count key of a free reservation; queue redeliveries spend from the same lifetime budget. */
export function freeAttemptKey(reservationId: string | null | undefined, uid: string): string {
  return `fat:${freeCounterKey(reservationId, uid)}`;
}

/**
 * Free demonstration document (owner directive #272, 2026-12-10): the free Quick Review and the free Forensic Deep Scan
 * cover ONE document per verified email, lifetime. The binding is the free_usage counter `fdd:<h>` (limit 1) whose
 * reservation request id is the canonical document id, so the existing reserve function decides it atomically:
 * reserved (first document; finalized at once), joined/consumed (the same document again), limit (another document).
 * Accounts on the earlier 3-Quick offer keep those Quick Reviews on any document.
 */
export const FREE_DEMO_DOCUMENTS = 1;

export interface FreeTrialEnv extends SupabaseTargetEnv {
  STAGING_SUPABASE_URL?: string;
  STAGING_SUPABASE_SERVICE_ROLE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  FREE_TRIAL_REQUIRE_CAPTCHA?: string;
  FREE_TRIAL_IP_DAILY_LIMIT?: string;
  FREE_TRIAL_IP_MONTHLY_LIMIT?: string;
  FREE_QUICK_PLATFORM_DAILY_LIMIT?: string;
  FREE_FORENSIC_PLATFORM_DAILY_LIMIT?: string;
  FREE_OCR_PLATFORM_DAILY_LIMIT?: string;
  PAID_PLATFORM_DAILY_LIMIT?: string;
  FREE_TRIAL_PAUSE_AT_PAID_DAILY?: string;
  FREE_TRIAL_MAX_ATTEMPTS?: string;
  PAID_TRANSCRIBE_ACCOUNT_DAILY_LIMIT?: string;
  PAID_TRANSCRIBE_PLATFORM_DAILY_LIMIT?: string;
  PAID_OCR_ACCOUNT_DAILY_LIMIT?: string;
  PAID_OCR_PLATFORM_DAILY_LIMIT?: string;
}

/** Defaults; each is overridable by the env var of the same name (a non-negative integer; 0 disables that cap). */
export const SPEND_LIMIT_DEFAULTS = {
  FREE_TRIAL_IP_DAILY_LIMIT: 6,
  FREE_TRIAL_IP_MONTHLY_LIMIT: 15,
  FREE_QUICK_PLATFORM_DAILY_LIMIT: 25,
  FREE_FORENSIC_PLATFORM_DAILY_LIMIT: 10,
  FREE_OCR_PLATFORM_DAILY_LIMIT: 30,
  PAID_PLATFORM_DAILY_LIMIT: 300,
  FREE_TRIAL_PAUSE_AT_PAID_DAILY: 200,
  FREE_TRIAL_MAX_ATTEMPTS,
  PAID_TRANSCRIBE_ACCOUNT_DAILY_LIMIT: 20,
  PAID_TRANSCRIBE_PLATFORM_DAILY_LIMIT: 200,
  PAID_OCR_ACCOUNT_DAILY_LIMIT: 40,
  PAID_OCR_PLATFORM_DAILY_LIMIT: 400,
} as const;
export type SpendLimitName = keyof typeof SPEND_LIMIT_DEFAULTS;

/** A configured whole number (0 blocks everything), "off" to disable the cap, otherwise the default. */
export function spendLimit(env: FreeTrialEnv | undefined, name: SpendLimitName): number {
  const raw = (env as Record<string, string | undefined> | undefined)?.[name];
  if (raw?.trim().toLowerCase() === 'off') return Number.POSITIVE_INFINITY;
  const n = Number(raw);
  return raw !== undefined && raw !== '' && Number.isInteger(n) && n >= 0 ? n : SPEND_LIMIT_DEFAULTS[name];
}

const hex = async (s: string, n: number) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, n);

/** Lowercase; drop a +tag; for Gmail also drop dots and map googlemail.com. Null when not an email address. */
export function normalizeEmail(email: string | null | undefined): string | null {
  const e = (email ?? '').trim().toLowerCase();
  const at = e.lastIndexOf('@');
  if (at < 1 || at === e.length - 1 || /\s/.test(e)) return null;
  let local = e.slice(0, at).split('+')[0];
  let domain = e.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return local ? `${local}@${domain}` : null;
}

export const freeTrialKey = async (kind: FreeTrialKind, normalizedEmail: string) => `${kind === 'quick' ? 'fq' : 'ff'}:${await hex(normalizedEmail, 40)}`;
export const freeDemoKey = async (normalizedEmail: string) => `fdd:${await hex(normalizedEmail, 40)}`;
/** The one free single-document Final Report of the demonstration document. */
export const FREE_FINAL_REPORTS = 1;
export const freeFinalReportKey = async (normalizedEmail: string) => `ffr:${await hex(normalizedEmail, 40)}`;
/** Same id for the same document however it was extracted: case, spacing, punctuation and Unicode form are ignored. */
export async function canonicalDocumentId(text: string): Promise<string> {
  const letters = text.replace(/\[Page \d+\]/gi, ' ').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  return hex(letters || text.trim(), 64);
}
export const freeOcrKey = async (normalizedEmail: string) => `fox:${await hex(normalizedEmail, 40)}`;
const utcDay = (now: Date) => now.toISOString().slice(0, 10).replace(/-/g, '');
export const ipDayKey = async (ip: string, now: Date) => `fip:${await hex(ip, 32)}:${utcDay(now)}`;
export const ipMonthKey = async (ip: string, now: Date) => `fim:${await hex(ip, 32)}:${utcDay(now).slice(0, 6)}`;
export const platformDailyKey = (lane: 'paid' | 'fq' | 'ff' | 'ocr' | PaidUsageLane, now: Date) => `plat:${lane}:${utcDay(now)}`;

/** Paid provider features without a credit of their own: audio transcription and OCR. */
export type PaidUsageLane = 'tr' | 'pocr';
const PAID_LANE_LIMITS = {
  tr: ['PAID_TRANSCRIBE_ACCOUNT_DAILY_LIMIT', 'PAID_TRANSCRIBE_PLATFORM_DAILY_LIMIT'],
  pocr: ['PAID_OCR_ACCOUNT_DAILY_LIMIT', 'PAID_OCR_PLATFORM_DAILY_LIMIT'],
} as const;

/**
 * One unit of a paid feature, taken per account and then platform-wide before the provider call. Paid work is served
 * first, so only a reached cap refuses; an unreadable counter does not block a paying customer.
 */
export async function takePaidUsageUnit(env: FreeTrialEnv, lane: PaidUsageLane, uid: string, rpc: CreditRpc, now = new Date()): Promise<'ok' | 'account_limit' | 'platform_limit'> {
  const requestId = crypto.randomUUID();
  const [account, platform] = PAID_LANE_LIMITS[lane];
  if ((await takeCapUnit(`acct:${lane}:${uid}:${utcDay(now)}`, requestId, spendLimit(env, account), rpc)) === 'limit') return 'account_limit';
  if ((await takeCapUnit(platformDailyKey(lane, now), requestId, spendLimit(env, platform), rpc)) === 'limit') return 'platform_limit';
  return 'ok';
}

export const PAID_USAGE_REFUSAL = {
  account_limit: ['ACCOUNT_DAILY_LIMIT', "You have reached today's limit for your account. Please try again tomorrow. Nothing was charged."],
  platform_limit: ['PLATFORM_DAILY_LIMIT', "Today's capacity has been reached. Please try again tomorrow. Nothing was charged."],
} as const;

/** The counter key a free reservation belongs to (`free_res_<key>_<32 hex>`); falls back to the account uid. */
export function freeCounterKey(reservationId: string | null | undefined, uid: string): string {
  const m = /^free_res_(.+)_[0-9a-f]{32}$/.exec(reservationId ?? '');
  return m ? m[1] : uid;
}

export const finalizeFreeReservation = (uid: string, requestId: string, reservationId: string | null | undefined, rpc: CreditRpc) =>
  finalizeFreeScan(freeCounterKey(reservationId, uid), requestId, rpc);

export const releaseFreeReservation = (uid: string, requestId: string, reservationId: string, rpc: CreditRpc) =>
  releaseFreeScan(freeCounterKey(reservationId, uid), requestId, reservationId, rpc);

/**
 * Takes one unit of a cap for this request, consumed at once: provider spend is not refunded by a failure, so a cap
 * unit is never returned. A repeat of the same request id is not counted twice. limit 0 disables the cap.
 */
export async function takeCapUnit(key: string, requestId: string, limit: number, rpc: CreditRpc): Promise<'ok' | 'limit' | 'unavailable'> {
  if (!Number.isFinite(limit)) return 'ok';
  if (limit <= 0) return 'limit';
  try {
    const r = await reserveFreeScan(key, requestId, rpc, limit);
    if (r.status === 'limit') return 'limit';
    if (r.status === 'joined' || r.status === 'consumed') return 'ok';
    if (r.status !== 'reserved') return 'unavailable';
    return (await finalizeFreeScan(key, requestId, rpc)).status === 'consumed' ? 'ok' : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

/** Cloudflare Turnstile server-side check (free service). Fails closed on any error. */
export async function verifyTurnstile(secret: string, token: string | null, ip: string | null, fetcher: typeof fetch = fetch): Promise<boolean> {
  if (!token || token.length > 4096) return false;
  try {
    const form = new FormData();
    form.set('secret', secret);
    form.set('response', token);
    if (ip) form.set('remoteip', ip);
    const res = await fetcher('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return false;
    const body = (await res.json()) as { success?: unknown };
    return body?.success === true;
  } catch {
    return false;
  }
}

export const captchaRequired = (env: FreeTrialEnv) => Boolean(normalizeApiKey(env.TURNSTILE_SECRET_KEY)) || env.FREE_TRIAL_REQUIRE_CAPTCHA === 'true';

export interface FreeTrialBalance {
  emailVerified: boolean;
  legacy: boolean;
  quickLimit: number;
  quickUsed: number | null;
  forensicUsed: number | null;
}

/** What reserveFreeTrial would allow, read without reserving. Null counts when the ledger cannot be read. */
export async function readFreeTrialBalance(env: FreeTrialEnv, uid: string, email: string | null, emailVerified: boolean, fetcher: typeof fetch = fetch): Promise<FreeTrialBalance> {
  const normalized = emailVerified ? normalizeEmail(email) : null;
  if (!normalized) return { emailVerified: false, legacy: false, quickLimit: FREE_TRIAL_LIMITS.quick, quickUsed: FREE_TRIAL_LIMITS.quick, forensicUsed: FREE_TRIAL_LIMITS.forensic };
  const [legacyUsed, quick, forensic] = await Promise.all([
    readCounter(env, uid, fetcher), readCounter(env, await freeTrialKey('quick', normalized), fetcher), readCounter(env, await freeTrialKey('forensic', normalized), fetcher),
  ]);
  const legacy = (legacyUsed ?? 0) > 0;
  return {
    emailVerified: true,
    legacy,
    quickLimit: legacy ? LEGACY_FREE_QUICK_LIMIT : FREE_TRIAL_LIMITS.quick,
    quickUsed: legacyUsed === null || quick === null ? null : legacy ? Math.min(LEGACY_FREE_QUICK_LIMIT, legacyUsed) : Math.min(FREE_TRIAL_LIMITS.quick, quick),
    forensicUsed: forensic === null ? null : Math.min(FREE_TRIAL_LIMITS.forensic, forensic),
  };
}

export type FreeTrialReservation =
  | { status: 'reserved'; reservationId: string }
  | { status: 'joined' | 'consumed' | 'limit' | 'other_document' | 'email_unverified' | 'captcha_failed' | 'ip_limit' | 'attempt_limit' | 'paused' | 'unavailable' };

export interface FreeTrialRequest {
  kind: FreeTrialKind;
  uid: string;
  email: string | null;
  emailVerified: boolean;
  ip: string | null;
  captchaToken: string | null;
  requestId: string;
  /** canonicalDocumentId of the text to analyse. Required for every entitlement bound to the demonstration document. */
  documentId: string | null;
  rpc: CreditRpc;
  env: FreeTrialEnv;
  fetcher?: typeof fetch;
  now?: Date;
}

/** Binds the account's demonstration document, or says it is already bound to this one ('same') or another ('other'). */
async function bindFreeDemoDocument(key: string, documentId: string, rpc: CreditRpc): Promise<'same' | 'other' | 'unavailable'> {
  if (!/^[0-9a-f]{64}$/.test(documentId)) return 'unavailable';
  const requestId = `doc_${documentId}`;
  const r = await reserveFreeScan(key, requestId, rpc, FREE_DEMO_DOCUMENTS).catch(() => ({ status: 'unavailable' } as { status: string; reservation_id?: string | null }));
  if (r.status === 'consumed') return 'same';
  if (r.status === 'limit') return 'other';
  // 'joined': another request holds a temporary reservation that may yet be released, so this one is not bound.
  if (r.status !== 'reserved') return 'unavailable';
  const settled = await finalizeFreeScan(key, requestId, rpc).catch(() => ({ status: 'unavailable' }));
  if (settled.status === 'consumed') return 'same';
  if (r.reservation_id) await releaseFreeScan(key, requestId, r.reservation_id, rpc).catch(() => undefined);
  return 'unavailable';
}

/**
 * Reserves the account's one free analysis of this kind, or says why it cannot. Order matters: the entitlement is
 * reserved first so a retry of the same request joins its reservation (and needs no new CAPTCHA token); every later
 * refusal releases it. Every unexpected state fails closed.
 */
export async function reserveFreeTrial(req: FreeTrialRequest): Promise<FreeTrialReservation> {
  const { env, rpc, requestId } = req;
  const fetcher = req.fetcher ?? fetch;
  const now = req.now ?? new Date();
  const email = req.emailVerified ? normalizeEmail(req.email) : null;
  if (!email) return { status: 'email_unverified' };

  let key: string;
  let limit: number;
  if (req.kind === 'quick') {
    const legacyUsed = await readCounter(env, req.uid, fetcher);
    if (legacyUsed === null) return { status: 'unavailable' };
    const legacy = legacyUsed > 0;
    key = legacy ? req.uid : await freeTrialKey('quick', email);
    limit = legacy ? LEGACY_FREE_QUICK_LIMIT : FREE_TRIAL_LIMITS.quick;
  } else {
    key = await freeTrialKey('forensic', email);
    limit = FREE_TRIAL_LIMITS.forensic;
  }
  const r = await reserveFreeScan(key, requestId, rpc, limit).catch(() => ({ status: 'unavailable' } as { status: string; reservation_id?: string | null }));
  if (r.status === 'limit' || r.status === 'joined' || r.status === 'consumed') return { status: r.status };
  if (r.status !== 'reserved' || !r.reservation_id) return { status: 'unavailable' };
  const reservationId = r.reservation_id;
  const refuse = async (status: Exclude<FreeTrialReservation['status'], 'reserved'>): Promise<FreeTrialReservation> => {
    await releaseFreeScan(key, requestId, reservationId, rpc).catch(() => undefined);
    return { status } as FreeTrialReservation;
  };

  // One demonstration document: the legacy 3-Quick allowance (keyed on the uid) is the only entitlement not bound to it.
  // It is checked first but bound only after the CAPTCHA and spend caps pass, so a refused run does not choose it.
  const demoBound = key !== req.uid;
  const demoKey = await freeDemoKey(email);
  if (demoBound) {
    if (!req.documentId) return refuse('unavailable');
    const state = await demoDocumentState(demoKey, req.documentId, rpc);
    if (state === 'other') return refuse('other_document');
    if (state === 'unavailable') return refuse('unavailable');
  }

  if (captchaRequired(env)) {
    const secret = normalizeApiKey(env.TURNSTILE_SECRET_KEY);
    if (!secret) return refuse('unavailable');
    if (!(await verifyTurnstile(secret, req.captchaToken, req.ip, fetcher))) return refuse('captcha_failed');
  }
  const capped = await takeFreeRunCaps(req, key, req.kind === 'quick' ? 'fq' : 'ff', fetcher, now);
  if (capped) return refuse(capped);
  if (demoBound) {
    const bound = await bindFreeDemoDocument(demoKey, req.documentId!, rpc);
    if (bound !== 'same') return refuse(bound === 'other' ? 'other_document' : 'unavailable');
  }
  return { status: 'reserved', reservationId };
}

/** The spend caps every free run takes after its entitlement: paid priority, platform, IP, then attempts. Null when all pass. */
async function takeFreeRunCaps(
  req: { env: FreeTrialEnv; rpc: CreditRpc; requestId: string; ip: string | null },
  key: string, lane: 'fq' | 'ff', fetcher: typeof fetch, now: Date,
): Promise<'paused' | 'ip_limit' | 'attempt_limit' | 'unavailable' | null> {
  const { env, rpc, requestId } = req;
  // Paid priority: free trials pause once paid volume today reaches the threshold.
  const pauseAt = spendLimit(env, 'FREE_TRIAL_PAUSE_AT_PAID_DAILY');
  if (Number.isFinite(pauseAt)) {
    const paidToday = await readCounter(env, platformDailyKey('paid', now), fetcher);
    if (paidToday === null) return 'unavailable';
    if (paidToday >= pauseAt) return 'paused';
  }
  const platform = await takeCapUnit(platformDailyKey(lane, now), requestId, spendLimit(env, lane === 'fq' ? 'FREE_QUICK_PLATFORM_DAILY_LIMIT' : 'FREE_FORENSIC_PLATFORM_DAILY_LIMIT'), rpc);
  if (platform !== 'ok') return platform === 'limit' ? 'paused' : 'unavailable';
  if (req.ip) {
    for (const [capKey, name] of [[await ipDayKey(req.ip, now), 'FREE_TRIAL_IP_DAILY_LIMIT'], [await ipMonthKey(req.ip, now), 'FREE_TRIAL_IP_MONTHLY_LIMIT']] as const) {
      const unit = await takeCapUnit(capKey, requestId, spendLimit(env, name), rpc);
      if (unit !== 'ok') return unit === 'limit' ? 'ip_limit' : 'unavailable';
    }
  }
  // Last, so a refusal above spends no run. Every fresh reservation is a new provider run, including a released
  // request id sent again, so the unit id is unique per reservation; a request still running joined above instead.
  const runId = `${requestId.slice(0, 80)}_run_${crypto.randomUUID().replace(/-/g, '')}`;
  const attempts = await takeCapUnit(`fat:${key}`, runId, spendLimit(env, 'FREE_TRIAL_MAX_ATTEMPTS'), rpc);
  if (attempts !== 'ok') return attempts === 'limit' ? 'attempt_limit' : 'unavailable';
  return null;
}

/** Whether the email's demonstration document is this one, another one, or not chosen yet. Never binds it. */
async function demoDocumentState(key: string, documentId: string, rpc: CreditRpc): Promise<'same' | 'other' | 'unbound' | 'unavailable'> {
  if (!/^[0-9a-f]{64}$/.test(documentId)) return 'unavailable';
  const requestId = `doc_${documentId}`;
  const r = await reserveFreeScan(key, requestId, rpc, FREE_DEMO_DOCUMENTS).catch(() => ({ status: 'unavailable' } as { status: string; reservation_id?: string | null }));
  if (r.status === 'consumed') return 'same';
  if (r.status === 'limit') return 'other';
  if (r.status === 'reserved' && r.reservation_id) {
    const released = await releaseFreeScan(key, requestId, r.reservation_id, rpc).catch(() => ({ status: 'unavailable' }));
    return released.status === 'released' ? 'unbound' : 'unavailable';
  }
  return 'unavailable';
}

export type FreeFinalReportReservation =
  | { status: 'reserved'; reservationId: string }
  | { status: 'joined' | 'consumed' | 'limit' | 'other_document' | 'demo_not_started' | 'email_unverified' | 'ip_limit' | 'attempt_limit' | 'paused' | 'unavailable' };

/**
 * Reserves the one free single-document Final Report. It is only for the email's demonstration document, which a free
 * Quick Review or Forensic Deep Scan (with its CAPTCHA) must already have chosen; this never chooses it. Fails closed.
 */
export async function reserveFreeFinalReport(req: {
  uid: string; email: string | null; emailVerified: boolean; ip: string | null; requestId: string;
  documentId: string; rpc: CreditRpc; env: FreeTrialEnv; fetcher?: typeof fetch; now?: Date;
}): Promise<FreeFinalReportReservation> {
  const { rpc, requestId } = req;
  const email = req.emailVerified ? normalizeEmail(req.email) : null;
  if (!email) return { status: 'email_unverified' };
  const key = await freeFinalReportKey(email);
  const r = await reserveFreeScan(key, requestId, rpc, FREE_FINAL_REPORTS).catch(() => ({ status: 'unavailable' } as { status: string; reservation_id?: string | null }));
  if (r.status === 'limit' || r.status === 'joined' || r.status === 'consumed') return { status: r.status };
  if (r.status !== 'reserved' || !r.reservation_id) return { status: 'unavailable' };
  const reservationId = r.reservation_id;
  const refuse = async (status: Exclude<FreeFinalReportReservation['status'], 'reserved'>): Promise<FreeFinalReportReservation> => {
    await releaseFreeScan(key, requestId, reservationId, rpc).catch(() => undefined);
    return { status } as FreeFinalReportReservation;
  };
  const demo = await demoDocumentState(await freeDemoKey(email), req.documentId, rpc);
  if (demo !== 'same') return refuse(demo === 'other' ? 'other_document' : demo === 'unbound' ? 'demo_not_started' : 'unavailable');
  const capped = await takeFreeRunCaps(req, key, 'ff', req.fetcher ?? fetch, req.now ?? new Date());
  return capped ? refuse(capped) : { status: 'reserved', reservationId };
}

/** analyses_used for one counter row, 0 when the row does not exist yet, null when it cannot be read. */
export async function readCounter(env: SupabaseTargetEnv, key: string, fetcher: typeof fetch = fetch): Promise<number | null> {
  const target = resolveSupabaseTarget(env);
  if (!target.url || !target.serviceRoleKey) return null;
  try {
    const url = new URL('/rest/v1/free_usage', target.url);
    url.searchParams.set('uid', `eq.${key}`);
    url.searchParams.set('select', 'analyses_used');
    const res = await fetcher(url.toString(), {
      headers: { apikey: (normalizeApiKey(target.serviceRoleKey) ?? ''), Authorization: `Bearer ${(normalizeApiKey(target.serviceRoleKey) ?? '')}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const rows = (await res.json()) as Array<{ analyses_used?: number }>;
    if (!Array.isArray(rows)) return null;
    const used = rows[0]?.analyses_used ?? 0;
    return typeof used === 'number' && Number.isFinite(used) ? used : null;
  } catch {
    return null;
  }
}


export type FreeOcrOutcome = 'ok' | 'email_unverified' | 'no_entitlement' | 'ocr_limit' | 'paused' | 'unavailable';

/**
 * Idempotency key of one OCR document for one account. It is derived from the document bytes, so a retry of the same
 * document reuses the same key and is not counted again, while every different document (including an edited copy)
 * takes a new unit of the lifetime budget. The budget therefore bounds distinct documents, not calls.
 */
export async function ocrRequestIdFor(uid: string, documentBase64: string): Promise<string> {
  return `ocr-${await hex(`${uid}\n${documentBase64}`, 40)}`;
}

/** Provider reads one free document may use in total (first read plus retries). Bounds a free account at 2 x 3 reads. */
export const FREE_OCR_READS_PER_DOCUMENT = 3;
/** Counter of provider reads for one account's document, keyed by the ocrRequestIdFor id (already a hash). */
export const freeOcrDocumentKey = (documentRequestId: string) => `fod:${documentRequestId.replace(/^ocr-/, '').slice(0, 64)}`;

/**
 * OCR for an account without a paid session is allowed only while it has a free analysis left, at most
 * FREE_OCR_LIFETIME_LIMIT distinct documents per verified email, and within the platform's daily free OCR cap.
 * `requestId` must come from `ocrRequestIdFor` so that retries of one document are idempotent.
 */
export async function authorizeFreeOcr(env: FreeTrialEnv, uid: string, email: string | null, emailVerified: boolean, rpc: CreditRpc, requestId: string, fetcher: typeof fetch = fetch, now = new Date()): Promise<FreeOcrOutcome> {
  const normalized = emailVerified ? normalizeEmail(email) : null;
  if (!normalized) return 'email_unverified';
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(requestId)) return 'unavailable';
  const b = await readFreeTrialBalance(env, uid, email, emailVerified, fetcher);
  if (b.quickUsed === null || b.forensicUsed === null) return 'unavailable';
  if (b.quickUsed >= b.quickLimit && b.forensicUsed >= FREE_TRIAL_LIMITS.forensic) return 'no_entitlement';
  // 1. Distinct documents (idempotent per document): a new document takes a lifetime unit, a repeat does not.
  //    A refusal here spends nothing, so refused requests cannot drain the shared daily capacity below.
  const lifetime = await takeCapUnit(await freeOcrKey(normalized), requestId, FREE_OCR_LIFETIME_LIMIT, rpc);
  if (lifetime !== 'ok') return lifetime === 'limit' ? 'ocr_limit' : 'unavailable';
  // 2. From here every provider call counts (a fresh id per call). Without this, the document-derived id above made
  //    every repeat of an already-read document free and uncapped (independent review finding, 2026-11-28).
  const callId = `ocrcall-${crypto.randomUUID()}`;
  const perDocument = await takeCapUnit(freeOcrDocumentKey(requestId), callId, FREE_OCR_READS_PER_DOCUMENT, rpc);
  if (perDocument !== 'ok') return perDocument === 'limit' ? 'ocr_limit' : 'unavailable';
  // 3. Platform daily capacity, counted per provider call.
  const platform = await takeCapUnit(platformDailyKey('ocr', now), callId, spendLimit(env, 'FREE_OCR_PLATFORM_DAILY_LIMIT'), rpc);
  return platform === 'ok' ? 'ok' : platform === 'limit' ? 'paused' : 'unavailable';
}
