import { expect, test } from '@playwright/test';
import { mockNetwork, RPC } from './flowMocks';
import { generateKeys, ORIGIN } from './helpers';

test('Scan discloses only the primary handshake when a rejected second RPC prevents indexer access', async ({ page, context }) => {
  await mockNetwork(context, {});
  const origins: string[] = [];
  const methods: string[] = [];
  await context.routeWebSocket('**/*', (socket) => {
    origins.push(new URL(socket.url()).origin);
    return socket.close();
  });
  context.on('request', (request) => {
    const url = new URL(request.url());
    if (!url.protocol.startsWith('http') || url.origin === ORIGIN) return;
    origins.push(url.origin);
    if (request.method() === 'OPTIONS') return;
    methods.push(request.method() === 'POST' ? (request.postDataJSON() as { method: string }).method : request.method());
  });

  // Old settings can retain a rejected socket as a blocker. It must not silently disable verification.
  await page.addInitScript((rpc) => {
    localStorage.setItem('ghostpay.settings.v1', JSON.stringify({
      rpcUrls: { '84532': rpc },
      rpcUrlsSecondary: { '84532': 'wss://e2eLegacyUser:e2eLegacyPass@blocked.example/rpc' },
    }));
    localStorage.setItem('ghostpay.scanPrivacy.v1', JSON.stringify({
      source: 'indexer', indexerUrls: { '84532': 'https://indexer.example/' },
    }));
  }, RPC);
  await page.goto('/');
  await generateKeys(page);
  await page.locator('nav button[data-view="scan"]').click();
  const scan = page.locator('section[aria-labelledby="scan-h"]');
  await scan.getByLabel('Chain', { exact: true }).selectOption('84532');
  await scan.getByLabel('Start block', { exact: true }).fill('0');
  const start = scan.getByRole('button', { name: 'Start scan', exact: true });
  await expect(start).toBeEnabled();
  const contacts = scan.locator('[data-scan-contacts="list"]');
  await expect(contacts.getByRole('listitem')).toHaveText([`Scan RPC: ${RPC}`]);
  await expect(start).toHaveAccessibleDescription(`RPC privacy Scan RPC: ${RPC}`);

  const disclosure = scan.locator('details').filter({ hasText: 'What each party learns with your scan privacy settings' });
  await disclosure.locator('summary').click();
  await expect(disclosure.locator('li', { hasText: 'Scan RPC:' })).toContainText('your IP address');
  await expect(disclosure).not.toContainText(/Second RPC:|Indexer operator:/);
  const withheld = /e2eLegacyUser|e2eLegacyPass|blocked\.example|indexer\.example|rejected-websocket-second-rpc/;
  expect(await page.locator('body').innerHTML()).not.toMatch(withheld);
  expect(origins).toEqual([]);

  await start.click();
  await expect(scan.getByRole('alert')).toContainText('Scan blocked: the second RPC configured for this chain could not be used');
  expect(await page.locator('body').innerHTML()).not.toMatch(withheld);
  expect([...new Set(origins)]).toEqual([RPC]);
  expect(methods).toEqual(['eth_chainId']);
});
