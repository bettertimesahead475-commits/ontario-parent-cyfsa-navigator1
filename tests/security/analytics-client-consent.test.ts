import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class MemoryStorage {
  private data = new Map<string, string>();
  getItem(k: string) { return this.data.has(k) ? this.data.get(k)! : null; }
  setItem(k: string, v: string) { this.data.set(k, String(v)); }
  removeItem(k: string) { this.data.delete(k); }
}

function installBrowser(pathname = '/pricing', search = '', hostname = 'cyfsanavigator.com') {
  const localStorage = new MemoryStorage();
  const sendBeacon = vi.fn(() => true);
  const fetchSpy = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
  vi.stubGlobal('window', { localStorage, location: { pathname, search, hostname } });
  vi.stubGlobal('navigator', { sendBeacon });
  vi.stubGlobal('fetch', fetchSpy);
  return { localStorage, sendBeacon, fetchSpy };
}

describe('browser analytics client', () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('sends nothing when the build flag is off, even with consent', async () => {
    vi.stubEnv('VITE_ANALYTICS_ENABLED', 'false');
    const { localStorage, sendBeacon } = installBrowser();
    const mod = await import('../../src/lib/analytics');
    localStorage.setItem('cyfsa_analytics_consent', 'granted');
    mod.trackEvent('page_view');
    expect(sendBeacon).not.toHaveBeenCalled();
  });

  it('sends nothing without consent, even when the build flag is on', async () => {
    vi.stubEnv('VITE_ANALYTICS_ENABLED', 'true');
    const { sendBeacon } = installBrowser();
    const mod = await import('../../src/lib/analytics');
    mod.trackEvent('page_view');
    expect(mod.hasAnalyticsConsent()).toBe(false);
    expect(sendBeacon).not.toHaveBeenCalled();
  });

  it('sends one sanitized event with path only and no query string once consent is granted', async () => {
    vi.stubEnv('VITE_ANALYTICS_ENABLED', 'true');
    const { sendBeacon } = installBrowser('/document-analyzer', '?file=affidavit.pdf');
    const mod = await import('../../src/lib/analytics');
    mod.setAnalyticsConsent(true);
    mod.trackEvent('analysis_completed');
    expect(sendBeacon).toHaveBeenCalledTimes(1);
    const blob = (sendBeacon.mock.calls[0] as unknown as [string, Blob])[1];
    const body = JSON.parse(await blob.text());
    expect(body).toEqual({ event: 'analysis_completed', path: '/document-analyzer' });
  });

  it('keeps first-touch attribution and attaches it to later events', async () => {
    vi.stubEnv('VITE_ANALYTICS_ENABLED', 'true');
    const env = installBrowser('/', '?utm_source=facebook&utm_campaign=spring');
    const mod = await import('../../src/lib/analytics');
    mod.setAnalyticsConsent(true);
    mod.captureFirstTouch('?utm_source=facebook&utm_campaign=spring');
    mod.captureFirstTouch('?utm_source=tiktok&utm_campaign=later');
    mod.trackEvent('signup_completed', { pathname: '/signup' });
    const blob = (env.sendBeacon.mock.calls[0] as unknown as [string, Blob])[1];
    const body = JSON.parse(await blob.text());
    expect(body.attribution).toEqual({ utm_source: 'facebook', utm_campaign: 'spring' });
    expect(body.path).toBe('/signup');
  });

  it('withdrawing consent erases stored attribution and stops sending', async () => {
    vi.stubEnv('VITE_ANALYTICS_ENABLED', 'true');
    const { localStorage, sendBeacon } = installBrowser();
    const mod = await import('../../src/lib/analytics');
    mod.setAnalyticsConsent(true);
    mod.captureFirstTouch('?utm_source=youtube');
    expect(localStorage.getItem('cyfsa_first_touch')).not.toBeNull();
    mod.setAnalyticsConsent(false);
    expect(localStorage.getItem('cyfsa_first_touch')).toBeNull();
    mod.trackEvent('page_view');
    expect(sendBeacon).not.toHaveBeenCalled();
  });
});

describe('analytics failure never reaches the user flow', () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('does not throw when sendBeacon and fetch both throw', async () => {
    vi.stubEnv('VITE_ANALYTICS_ENABLED', 'true');
    installBrowser();
    const mod = await import('../../src/lib/analytics');
    mod.setAnalyticsConsent(true);
    vi.stubGlobal('navigator', { sendBeacon: () => { throw new Error('blocked'); } });
    vi.stubGlobal('fetch', () => { throw new Error('offline'); });
    expect(() => mod.trackEvent('signup_completed', { pathname: '/signup' })).not.toThrow();
  });

  it('does not throw when storage is unavailable', async () => {
    vi.stubEnv('VITE_ANALYTICS_ENABLED', 'true');
    vi.stubGlobal('window', { get localStorage() { throw new Error('denied'); }, location: { pathname: '/', search: '' } });
    const mod = await import('../../src/lib/analytics');
    expect(() => mod.trackEvent('page_view')).not.toThrow();
    expect(() => mod.captureFirstTouch('?utm_source=facebook')).not.toThrow();
  });

  it('a declined choice is recorded as a decision, so the banner is not shown again', async () => {
    vi.stubEnv('VITE_ANALYTICS_ENABLED', 'true');
    const { localStorage } = installBrowser();
    const mod = await import('../../src/lib/analytics');
    expect(mod.hasAnalyticsDecision()).toBe(false);
    mod.setAnalyticsConsent(false);
    expect(mod.hasAnalyticsDecision()).toBe(true);
    expect(mod.hasAnalyticsConsent()).toBe(false);
    expect(localStorage.getItem('cyfsa_analytics_consent')).toBe('denied');
  });
});

 describe('internal browser exclusion', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  it('blocks consented events and attribution until explicitly cleared', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_ANALYTICS_ENABLED', 'true');
    const { localStorage, sendBeacon, fetchSpy } = installBrowser();
    const mod = await import('../../src/lib/analytics');
    mod.setAnalyticsConsent(true);
    mod.captureFirstTouch('?utm_source=facebook');
    mod.setInternalAnalyticsExcluded(true);
    mod.captureFirstTouch('?utm_source=youtube');
    mod.trackEvent('page_view');
    mod.trackEvent('analysis_completed');
    expect(localStorage.getItem('cyfsa_first_touch')).toBeNull();
    expect(sendBeacon).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.resetModules();
    const reloaded = await import('../../src/lib/analytics');
    expect(reloaded.isInternalAnalyticsExcluded()).toBe(true);
    reloaded.trackEvent('page_view');
    expect(sendBeacon).not.toHaveBeenCalled();
    reloaded.setInternalAnalyticsExcluded(false);
    reloaded.trackEvent('page_view');
    expect(sendBeacon).toHaveBeenCalledTimes(1);
  });
});

describe('non-production hosts are never counted', () => {
  beforeEach(() => { vi.resetModules(); });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it.each(['localhost', '127.0.0.1', 'cyfsa-navigator-git-staging.pages.dev', 'preview-123.cyfsa-navigator-git-staging.pages.dev'])('sends nothing from %s', async (host) => {
    vi.stubEnv('VITE_ANALYTICS_ENABLED', 'true');
    const { localStorage, sendBeacon } = installBrowser('/', '?utm_source=facebook', host);
    const mod = await import('../../src/lib/analytics');
    localStorage.setItem('cyfsa_analytics_consent', 'granted');
    mod.captureFirstTouch('?utm_source=facebook');
    mod.trackEvent('page_view');
    expect(localStorage.getItem('cyfsa_first_touch')).toBeNull();
    expect(sendBeacon).not.toHaveBeenCalled();
  });

  it('still counts the production host', async () => {
    vi.stubEnv('VITE_ANALYTICS_ENABLED', 'true');
    const { sendBeacon } = installBrowser('/', '', 'cyfsanavigator.com');
    const mod = await import('../../src/lib/analytics');
    mod.setAnalyticsConsent(true);
    mod.trackEvent('page_view');
    expect(sendBeacon).toHaveBeenCalledTimes(1);
  });
});
