import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function fixture() {
  const storage = (data = new Map<string, string>()) => ({
    getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v), removeItem: (k: string) => data.delete(k),
  });
  const localStorage = storage(), sessionStorage = storage();
  const fetch = vi.fn(async (_input: string, _options: RequestInit) => new Response(null, { status: 204 }));
  let t = 0;
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible', referrer: 'https://facebook.com/profile?id=private' });
  const location = { hostname: 'cyfsanavigator.com', search: '?utm_campaign=ontario_parent_30d&case=must-not-track' };
  const window = Object.assign(new EventTarget(), {
    localStorage, location,
    setTimeout, setInterval, clearTimeout, clearInterval,
  });
  for (const [k, v] of Object.entries({ window, document, location, localStorage, sessionStorage, navigator: { webdriver: false }, fetch,
    performance: { now: () => t } })) vi.stubGlobal(k, v);
  return {
    document, sessionStorage, fetch, location,
    step: async (ms: number) => { t += ms; await vi.advanceTimersByTimeAsync(ms); },
    sent: () => fetch.mock.calls.map(([, o]) => JSON.parse(o.body as string)),
  };
}
beforeEach(() => { vi.resetModules(); vi.useFakeTimers(); vi.stubEnv('VITE_TRAFFIC_ANALYTICS_ENABLED', 'true'); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('traffic consent and active time in the browser', () => {
  it('does not assume a previous campaign consent and does not watch private surfaces', async () => {
    const f = fixture();
    window.localStorage.setItem('cyfsa_analytics_consent', 'granted');
    const lib = await import('../../src/lib/trafficAnalytics');
    expect(lib.observePublicTraffic('/')).toBeUndefined();
    lib.setTrafficChoice(true);
    for (const path of ['/legal-chat', '/document-analyzer', '/case-workspace/unknown', '/admin']) {
      expect(lib.observePublicTraffic(path)).toBeUndefined();
    }
    await f.step(1000);
    expect(f.sent()).toEqual([]);
    f.location.hostname = 'cyfsa-navigator-git-staging.pages.dev';
    expect(lib.observePublicTraffic('/')).toBeUndefined();
  });

  it('does not count time while hidden, safeguards the referrer and stops after withdrawal', async () => {
    const f = fixture();
    const lib = await import('../../src/lib/trafficAnalytics');
    lib.rememberTrafficLanding();
    lib.setTrafficChoice(true);
    const stop = lib.observePublicTraffic('/')!;
    await f.step(0);
    expect(f.sent().at(-1)).toMatchObject({ source: 'facebook', campaign: 'ontario_parent_30d', activeMs: 0, engaged: false });
    expect(f.fetch.mock.calls[0][1].referrerPolicy).toBe('no-referrer');
    expect(JSON.stringify(f.sent())).not.toMatch(/profile|must-not-track/);
    await f.step(10_000);
    f.document.visibilityState = 'hidden';
    f.document.dispatchEvent(new Event('visibilitychange'));
    expect(f.sent().at(-1).activeMs).toBe(10_000);
    await f.step(120_000);
    expect(f.sent().at(-1).activeMs).toBe(10_000);
    f.document.visibilityState = 'visible';
    f.document.dispatchEvent(new Event('visibilitychange'));
    await f.step(75_000);
    expect(f.sent().at(-1).activeMs).toBeLessThanOrEqual(70_000);
    lib.setTrafficChoice(false);
    const n = f.sent().length;
    await f.step(30_000);
    stop();
    expect(f.sent().length).toBe(n);
    expect(f.sessionStorage.getItem('cyfsa_traffic_tab_v1')).toBeNull();
  });

  it('uses the same visit across route transitions but rotates the view id', async () => {
    const f = fixture();
    const lib = await import('../../src/lib/trafficAnalytics');
    lib.setTrafficChoice(true);
    const first = lib.observePublicTraffic('/')!;
    await f.step(1);
    first();
    const second = lib.observePublicTraffic('/pricing')!;
    await f.step(1);
    second();
    const initial = f.sent().find(x => x.page === '/');
    const price = f.sent().find(x => x.page === '/pricing');
    expect(initial.visit).toBe(price.visit);
    expect(initial.view).not.toBe(price.view);
    expect(initial.source).toBe(price.source);
  });
});
