import { isInternalAnalyticsExcluded } from './analytics';
import {
  TRAFFIC_CONSENT_EVENT, isTrafficLiveHost, isTrafficQaPreview, TRAFFIC_QA_HOST, TRAFFIC_MAX_ACTIVE_MS, trafficAttribution, trafficPage,
  type TrafficAttribution, type TrafficSample,
} from '../../shared/trafficAnalytics';

export const TRAFFIC_CHOICE_KEY = 'cyfsa_traffic_choice_v1';
const SESSION = 'cyfsa_traffic_tab_v1';
const tabIdle = 30 * 60_000;
const tabMax = 2 * 60 * 60_000;
const pageIdle = 60_000;
const heartbeat = 30_000;
type TabVisit = TrafficAttribution & { id: string; first: number; last: number };
let tab: TabVisit | undefined;
let landing: TrafficAttribution | undefined;

export function trafficBuildEnabled() {
  return import.meta.env.VITE_TRAFFIC_ANALYTICS_ENABLED === 'true';
}
export function trafficChoice(): string | null {
  try { return localStorage.getItem(TRAFFIC_CHOICE_KEY); } catch { return null; }
}
export function setTrafficChoice(allow: boolean) {
  try {
    localStorage.setItem(TRAFFIC_CHOICE_KEY, allow ? 'yes' : 'no');
    if (!allow) discardTrafficTab();
  } catch { /* no storage means no consent */ }
  window.dispatchEvent(new Event(TRAFFIC_CONSENT_EVENT));
}

export function discardTrafficTab() {
  tab = undefined;
  try { sessionStorage.removeItem(SESSION); } catch { /* private browsing */ }
}

function getTab(now: number): TabVisit {
  if (!tab) {
    try { tab = JSON.parse(sessionStorage.getItem(SESSION) || 'null') || undefined; } catch { /* ephemeral fallback */ }
  }
  if (!tab || typeof tab.id !== 'string' || !Number.isFinite(tab.first) || !Number.isFinite(tab.last)
    || now < tab.first || now < tab.last || now - tab.first >= tabMax || now - tab.last >= tabIdle) {
    tab = { id: crypto.randomUUID(), first: now, last: now,
      ...(landing ?? trafficAttribution(location.search, document.referrer, location.hostname)) };
  }
  return tab;
}

function touchTab(v: TabVisit) {
  v.last = Date.now();
  try { sessionStorage.setItem(SESSION, JSON.stringify(v)); } catch { /* ephemeral fallback */ }
}

export function rememberTrafficLanding() {
  if (trafficBuildEnabled() && typeof window !== 'undefined' && !landing) {
    // Optional pre-consent attribution is held only in memory, reduced to allowlisted categories.
    landing = trafficAttribution(location.search, document.referrer, location.hostname);
  }
}

export function observePublicTraffic(path: string): (() => void) | undefined {
  const page = trafficPage(path);
  if (!trafficBuildEnabled() || trafficChoice() !== 'yes' || !page || typeof window === 'undefined'
      || (!isTrafficLiveHost(location.hostname) && location.hostname !== TRAFFIC_QA_HOST && !isTrafficQaPreview(location.hostname))) return;
  const v = getTab(Date.now());
  const view = crypto.randomUUID();
  let visible = document.visibilityState === 'visible';
  let previous = performance.now(), lastSignal = previous;
  let measured = 0, engaged = false;
  let pendingRetry = true, lastSignature = '';

  const step = (now = performance.now()) => {
    if (visible) {
      measured = Math.min(TRAFFIC_MAX_ACTIVE_MS, measured + Math.max(0, Math.min(now, lastSignal + pageIdle) - previous));
    }
    previous = now;
  };
  const flush = () => {
    if (trafficChoice() !== 'yes') return;
    step();
    const activeMs = Math.floor(measured);
    const signature = activeMs + ':' + engaged;
    if (!pendingRetry && signature === lastSignature) return;
    lastSignature = signature;
    pendingRetry = false;
    const payload: TrafficSample = { visit: v.id, view, page, source: v.source, campaign: v.campaign,
      activeMs, engaged, automated: navigator.webdriver === true, internal: isInternalAnalyticsExcluded() };
    touchTab(v);
    // fetch permits referrerPolicy=no-referrer: even same-site page queries never reach this intake.
    void fetch('/api/traffic-event', {
      method: 'POST', mode: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      keepalive: true, credentials: 'same-origin', referrerPolicy: 'no-referrer', cache: 'no-store',
    }).then(r => { if (!r.ok && r.status !== 400 && r.status !== 403) pendingRetry = true; }).catch(() => { pendingRetry = true; });
  };
  const onActivity = (e: Event) => {
    if (!e.isTrusted || !visible) return;
    const now = performance.now();
    step(now);
    lastSignal = now;
    if (!engaged) { engaged = true; flush(); }
  };
  const onVisibility = () => {
    step();
    visible = document.visibilityState === 'visible';
    if (visible) lastSignal = performance.now();
    else flush();
  };
  const onPageShow = () => {
    previous = performance.now();
    visible = document.visibilityState === 'visible';
    if (visible) lastSignal = previous;
  };
  // React development Strict Mode remounts effects: defer the first write until this instance survives.
  const onPageHide = () => { flush(); visible = false; };
  const initial = window.setTimeout(flush, 0);
  const interval = window.setInterval(flush, heartbeat);
  for (const type of ['pointerdown', 'keydown', 'touchstart', 'wheel']) window.addEventListener(type, onActivity, { passive: true });
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onPageShow);
  return () => {
    if (lastSignature !== '') flush();
    clearTimeout(initial);
    clearInterval(interval);
    for (const type of ['pointerdown', 'keydown', 'touchstart', 'wheel']) window.removeEventListener(type, onActivity);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('pageshow', onPageShow);
  };
}
