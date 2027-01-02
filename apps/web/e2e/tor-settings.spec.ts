import { expect, test, type Page, type Route } from '@playwright/test';
import { CORS } from './flowMocks';
import { createInvoice, generateKeys, openFresh } from './helpers';

// Ordinary Chromium on a clearnet origin. Neither the .example endpoints nor a Tor network is contacted.
const endpoints = ['https://first.example/', 'https://second.example/'] as const;

// Home re-fetches its own entry for the build fingerprint. Allow only static site assets.
function isStaticAsset(url: URL, method: string, baseURL: string | undefined): boolean {
  return url.origin === baseURL && method === 'GET' && !url.search &&
    (['/', '/appearance.css', '/cdl-mark.svg', '/favicon.svg'].includes(url.pathname) ||
      /^\/assets\/[\w.-]+\.(?:js|css|woff2|svg)$/.test(url.pathname));
}

async function saveTorPreferences(page: Page, scanEndpoint?: string): Promise<void> {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Settings' }).click();
  await page.getByLabel('Base Sepolia RPC URL', { exact: true }).fill(endpoints[0]);
  await page.getByLabel('Base Sepolia second RPC URL (optional)').fill(endpoints[1]);
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByText('Settings saved.', { exact: true })).toBeVisible();
  await page.getByLabel('Scan transport').selectOption('tor-browser');
  if (scanEndpoint !== undefined) await page.getByLabel('Base Sepolia scan endpoint', { exact: true }).fill(scanEndpoint);
  await page.getByRole('button', { name: 'Save scan privacy' }).click();
  await expect(page.getByText('Scan privacy settings saved. They apply to the next scan.')).toBeVisible();
}

test('Tor timing on checkout and the Settings test never redirects a failed read to another provider', async ({ context, page, baseURL }) => {
  const reads: string[] = [];
  const unexpected: string[] = [];
  await context.routeWebSocket('**/*', (socket) => { unexpected.push('websocket'); return socket.close(); });
  await context.route('**/*', (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (isStaticAsset(url, req.method(), baseURL)) return route.continue();
    if (url.href === endpoints[0]) {
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
      if (req.method() === 'POST') {
        reads.push((req.postDataJSON() as { method: string }).method);
        return route.fulfill({ status: 503, headers: CORS, body: 'private provider details' });
      }
    }
    unexpected.push(req.resourceType());
    return route.abort();
  });
  await page.goto('/');
  await generateKeys(page);
  const link = await createInvoice(page);
  await saveTorPreferences(page, 'https://scan-only.example/');
  expect(reads).toEqual([]);
  await page.getByRole('button', { name: 'Test primary RPC for Base Sepolia', exact: true }).click();
  await expect(page.getByRole('status', { name: 'Test primary RPC for Base Sepolia', exact: true })).toContainText('Failed:');
  expect(reads).toEqual(Array<string>(4).fill('eth_chainId'));
  await openFresh(page, link);
  await expect(page.getByRole('heading', { name: 'Review payment' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry chain verification' })).toBeVisible();
  expect(reads).toEqual(Array<string>(8).fill('eth_chainId'));
  await expect(page.locator('body')).not.toContainText('private provider details');
  expect(unexpected).toEqual([]);
});

test('a private-path requirement saved in another tab stops an in-flight checkout from retrying', async ({ context, page, baseURL }) => {
  const requests: string[] = [];
  let pending: Route | undefined;
  await context.routeWebSocket('**/*', (socket) => { requests.push('websocket'); return socket.close(); });
  await context.route('**/*', (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (isStaticAsset(url, req.method(), baseURL)) return route.continue();
    if (url.href === endpoints[0]) {
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
      if (req.method() === 'POST') {
        requests.push((req.postDataJSON() as { method: string }).method);
        if (!pending) { pending = route; return; }
        return route.fulfill({ status: 503, headers: CORS });
      }
    }
    requests.push(req.resourceType());
    return route.abort();
  });
  await page.goto('/');
  await generateKeys(page);
  const link = await createInvoice(page);
  await saveTorPreferences(page);
  const checkout = await context.newPage();
  await checkout.goto(link);
  await expect.poll(() => requests).toEqual(['eth_chainId']);
  await page.getByLabel('Scan transport').selectOption('local-proxy');
  await page.getByLabel('Base Sepolia scan endpoint', { exact: true }).fill('http://127.0.0.1:1/');
  await page.getByLabel('Require the private path').check();
  await page.getByRole('button', { name: 'Save scan privacy' }).click();
  await expect(checkout.getByRole('button', { name: 'Use the Settings RPC for this invoice' })).toBeVisible();
  if (!pending) throw new Error('Expected the checkout chain check to be in flight');
  await pending.fulfill({ status: 503, headers: CORS });
  await checkout.bringToFront();
  // Even the longest first Tor retry delay (500 ms) has elapsed.
  await checkout.waitForTimeout(750);
  await expect(checkout.getByRole('button', { name: 'Continue', exact: true })).toBeDisabled();
  expect(requests).toEqual(['eth_chainId']);
});

for (const target of [0, 1] as const) {
  test(`Tor Browser scan preference applies to Settings RPC ${target + 1} through exhaustion and cancellation`, async ({ context, page, baseURL }, testInfo) => {
    test.setTimeout(90_000);
    const unexpected: string[] = [];
    const trace: { endpoint: number; ms: number; method: string }[] = [];
    const start = performance.now();
    let attempts = 0;
    let cancelling = false;
    let pending: Route | undefined;
    await context.routeWebSocket('**/*', (socket) => { unexpected.push('websocket'); return socket.close(); });
    await context.route('**/*', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (isStaticAsset(url, req.method(), baseURL)) return route.continue();
      const endpoint = endpoints.findIndex((endpointUrl) => endpointUrl === url.href);
      if (endpoint >= 0 && req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
      if (endpoint < 0 || req.method() !== 'POST') {
        unexpected.push(req.resourceType());
        return route.abort();
      }
      const { method, id } = req.postDataJSON() as { method: string; id: number };
      trace.push({ endpoint, ms: Math.round(performance.now() - start), method });
      if (endpoint !== target) return route.fulfill({ headers: CORS, json: { id, jsonrpc: '2.0', result: '0x14a34' } });
      attempts++;
      // Leave the first request unanswered until the transport's own timeout. In the second run cancel mid-read.
      if (attempts === 1) return;
      if (cancelling) {
        pending = route;
        return;
      }
      return route.fulfill({ headers: CORS, status: attempts === 2 ? 429 : 503 });
    });

    await page.goto('/');
    await generateKeys(page);
    const nav = page.getByRole('navigation', { name: 'Main' });
    await saveTorPreferences(page);
    await nav.getByRole('button', { name: 'Scan and receive' }).click();
    await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
    await page.getByLabel('Start block').fill('0');
    expect(trace).toEqual([]);

    // Fix the single-word retry jitter sample at 0.5 after key generation. Timers and network waits stay real.
    const schedule = await page.evaluateHandle((url) => {
      const random = crypto.getRandomValues.bind(crypto);
      crypto.getRandomValues = (array) => {
        if (array instanceof Uint32Array && array.length === 1) {
          array[0] = 0x80000000;
          return array;
        }
        return random(array);
      };
      const delays: number[] = [];
      // Playwright can deliver route callbacks late. Measure dispatch in the browser that runs the retry timers.
      const starts: number[] = [];
      window.fetch = new Proxy(window.fetch.bind(window), {
        apply(fn, receiver, args: Parameters<typeof window.fetch>) {
          const input = args[0];
          if ((input instanceof Request ? input.url : String(input)) === url) starts.push(performance.now());
          return Reflect.apply(fn, receiver, args);
        },
      });
      window.setTimeout = new Proxy(window.setTimeout.bind(window), {
        apply(fn, receiver, args: Parameters<typeof window.setTimeout>) {
          if (args[1] !== undefined) delays.push(args[1]);
          return Reflect.apply(fn, receiver, args);
        },
      });
      return { delays, starts };
    }, endpoints[target]);
    const scan = page.getByRole('button', { name: 'Start scan' });
    await scan.click();
    await expect.poll(() => attempts, { timeout: 48_000 }).toBe(4);
    await expect(scan).toBeEnabled();
    expect(trace.map((r) => r.endpoint)).toEqual(target === 0 ? [0, 0, 0, 0] : [0, 1, 1, 1, 1]);
    await expect(page.getByRole('alert').filter({ hasText: target === 0 ? 'answered with an error (HTTP 503)' : 'the second RPC configured' })).toBeVisible();
    const { delays: requested, starts } = await schedule.jsonValue();
    // Ignore unrelated UI timers, but require the exact retry and timeout schedule in order.
    let next = 0;
    for (const delay of [...(target === 1 ? [30_000] : []), 30_000, 250, 30_000, 500, 30_000, 1000, 30_000]) {
      const index = requested.indexOf(delay, next);
      expect(index, JSON.stringify(requested)).toBeGreaterThanOrEqual(next);
      next = index + 1;
    }
    const reads = trace.filter((r) => r.endpoint === target);
    expect(starts).toHaveLength(reads.length);
    // First gap includes the 30s timeout. Full jitter then waits floor(0.5 * 500 * 2^attempt).
    for (const [index, delay] of [30_250, 500, 1000].entries()) {
      const elapsed = starts[index + 1]! - starts[index]!;
      expect(elapsed).toBeGreaterThanOrEqual(delay - 75);
      expect(elapsed).toBeLessThan(delay + 2000);
    }

    cancelling = true;
    await scan.click();
    await expect.poll(() => attempts).toBe(5);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.getByText('Cancelled. The scan stopped before completing.').first()).toBeVisible();
    // A late retryable response must not restart the cancelled scan. Observe past the next retry slot.
    if (!pending) throw new Error('Expected the selected request to be in flight');
    await pending.fulfill({ headers: CORS, status: 503 });
    await page.waitForTimeout(750);
    await testInfo.attach('redacted-rpc-trace', { body: JSON.stringify(trace), contentType: 'application/json' });
    expect(trace.map((r) => r.endpoint)).toEqual(target === 0 ? [0, 0, 0, 0, 0] : [0, 1, 1, 1, 1, 0, 1]);
    expect(trace.every((r) => r.method === 'eth_chainId')).toBe(true);
    expect(unexpected).toEqual([]);
  });
}
