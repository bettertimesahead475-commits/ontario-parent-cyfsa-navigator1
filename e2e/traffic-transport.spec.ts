import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from '@playwright/test';
import { TRAFFIC_REQUEST_POLICY } from '../shared/trafficAnalytics';

test('browser sends the genuine Origin without the referring URL on both traffic POSTs', async ({ page }) => {
  const seen: Array<{ path: string; origin?: string; referer?: string; fetchSite?: string }> = [];
  let origin: string;
  const server = createServer((req, res) => {
    if (req.method === 'POST') {
      const { origin: requestOrigin, referer, 'sec-fetch-site': fetchSite } = req.headers;
      seen.push({ path: req.url ?? '', origin: requestOrigin, referer, fetchSite: String(fetchSite) });
      req.resume();
      if (requestOrigin !== origin || fetchSite !== 'same-origin') res.writeHead(403).end();
      else if (req.url === '/redirect') res.writeHead(307, { Location: '/unexpected' }).end();
      else res.writeHead(204).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Synthetic traffic transport</title>');
  });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const binding = server.address();
    if (!binding || typeof binding === 'string') throw new Error('Synthetic traffic test port missing');
    origin = 'http://127.0.0.1:' + binding.port;
    await page.goto(origin + '/public-page?fictional=must-not-leave-the-page');
    const statuses = await page.evaluate(async policy => {
      const send = (path: string, options: RequestInit) =>
        fetch(path, { ...options, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
          .then(response => response.status);
      const event = await send('/api/traffic-event', policy);
      const verify = await send('/api/traffic-verify', policy);
      const redirectBlocked = await send('/redirect', policy).then(() => false, () => true);
      return [event, verify, redirectBlocked];
    }, TRAFFIC_REQUEST_POLICY);
    expect(statuses).toEqual([204, 204, true]);
    expect(seen).toEqual([
      { path: '/api/traffic-event', origin, referer: undefined, fetchSite: 'same-origin' },
      { path: '/api/traffic-verify', origin, referer: undefined, fetchSite: 'same-origin' },
      { path: '/redirect', origin, referer: undefined, fetchSite: 'same-origin' },
    ]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
