import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { FAKE_ANNOUNCER, FAKE_FEE_RECIPIENT, FAKE_ROUTER } from '../src/test/fakeManifest';
import { CORS, FAKE_CODE, MOCK_HEAD, mockNetwork, RPC, SEL, word } from './flowMocks';
import { generateKeys, ORIGIN } from './helpers';

// P14 RPC provider disclosure (core-privacy retention, conversational P14). Runs under both build profiles:
//   GHOSTPAY_LOCAL_BUILD_PROFILE=lean npx playwright test e2e/rpc-provider-disclosure.spec.ts --project=desktop
// Asserts, in a real browser with all off-origin traffic refused unless mocked:
//  1. Before any RPC request the Scan screen names every provider origin Start scan will contact, and what each learns.
//  2. Opening Scan, choosing a chain and reading the disclosure send no RPC request; only Start scan does.
//  3. The origins actually contacted are exactly the named ones, and each named party maps to an egress-inventory surface.
const RPC2 = 'https://rpc2.e2e.test:9443';
const PROFILE = process.env['GHOSTPAY_LOCAL_BUILD_PROFILE'] ?? 'full';
// The tab-only primary carries synthetic provider keys in its path and query. Scan must show only the origin.
const PRIMARY_URL = `${RPC}/v2/e2eProviderKey123?apikey=e2eSecret987`;
const SECONDARY_URL = `${RPC2}/rpc`;
const INVENTORY = JSON.parse(readFileSync(fileURLToPath(new URL('../../../docs/privacy/network-egress-inventory.json', import.meta.url)), 'utf8')) as {
  surfaces: { id: string; flows: string[]; destination: string; profile: string[] }[];
};
// Named party (English source label) -> the egress-inventory surface that documents that scan request.
const INVENTORY_SURFACE: Record<string, string> = {
  'Scan RPC': 'evm-scan-bulk',
  'Second RPC': 'evm-secondary-verification',
};

/** The second provider must agree with the shared synthetic manifest, chain, head and hashes. */
async function mockSecondRpc(context: BrowserContext): Promise<void> {
  await context.route(SECONDARY_URL, async (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const body = route.request().postDataJSON() as { id: number; method: string; params: unknown[] };
    const h = (x: number): string => `0x${x.toString(16).padStart(64, '0')}`;
    const result = ((): unknown => {
      switch (body.method) {
        case 'eth_chainId': return '0x14a34';
        case 'eth_blockNumber': return `0x${MOCK_HEAD.toString(16)}`;
        case 'eth_getCode': return FAKE_CODE[String(body.params[0]).toLowerCase()] ?? '0x';
        case 'eth_call': {
          const { to, data } = body.params[0] as { to: string; data: string };
          if (to.toLowerCase() !== FAKE_ROUTER) return null;
          if (data === SEL('FEE_RECIPIENT()')) return word(FAKE_FEE_RECIPIENT);
          if (data === SEL('ANNOUNCER()')) return word(FAKE_ANNOUNCER);
          if (data === SEL('FEE_BPS()')) return word((25).toString(16));
          return null;
        }
        case 'eth_getBlockByNumber': {
          const n = parseInt(String(body.params[0]), 16);
          return { number: `0x${n.toString(16)}`, hash: h(n), parentHash: h(n - 1) };
        }
        case 'eth_getLogs': return [];
        default: return null;
      }
    })();
    return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: body.id, result }) });
  });
}

/** Observe attempted off-origin traffic, including workers and any unexpected requests refused by mockNetwork. */
async function recordEgress(context: BrowserContext) {
  await mockNetwork(context, {});
  await mockSecondRpc(context);
  const origins: string[] = [];
  const logs: string[] = [];
  await context.routeWebSocket('**/*', (socket) => {
    origins.push(new URL(socket.url()).origin);
    return socket.close();
  });
  context.on('request', (request) => {
    const url = new URL(request.url());
    if (!url.protocol.startsWith('http') || url.origin === ORIGIN) return;
    origins.push(url.origin);
    if (request.method() === 'POST' && (request.postDataJSON() as { method?: string }).method === 'eth_getLogs') {
      logs.push(url.origin);
    }
  });
  return { origins, logs };
}

async function openScan(page: Page, requirePrivatePath = false) {
  await page.goto('/');
  await generateKeys(page);
  await page.locator('nav button[data-view="settings"]').click();
  await page.getByLabel('Base Sepolia RPC URL', { exact: true }).fill(PRIMARY_URL);
  await page.getByLabel('Keep the Base Sepolia endpoint for this session only').check();
  await page.getByLabel('Base Sepolia second RPC URL (optional)').fill(SECONDARY_URL);
  await page.getByRole('button', { name: 'Save settings', exact: true }).click();
  await expect(page.getByText('Settings saved.', { exact: true })).toBeVisible();
  if (requirePrivatePath) {
    await page.getByLabel('Require the private path').check();
    await page.getByRole('button', { name: 'Save scan privacy', exact: true }).click();
    await expect(page.getByText('Scan privacy settings saved. They apply to the next scan.', { exact: true })).toBeVisible();
  }
  await page.locator('nav button[data-view="scan"]').click();
  const scan = page.locator('section[aria-labelledby="scan-h"]');
  await scan.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
  await scan.getByLabel('Start block', { exact: true }).fill('0');
  const start = scan.getByRole('button', { name: 'Start scan', exact: true });
  await expect(start).toBeEnabled();
  return { scan, start };
}

test(`P14: Scan names each RPC provider origin and what it learns before any request, then contacts only those (${PROFILE})`, async ({ page, context }) => {
  const { origins, logs } = await recordEgress(context);
  const { scan, start } = await openScan(page);

  // 1. Named before any request: role and origin, visible without opening anything.
  const contacts = scan.locator('[data-scan-contacts="list"]');
  await expect(contacts).toBeVisible();
  await expect(contacts).toHaveAccessibleName('RPC privacy');
  await expect(contacts).toHaveId('scan-contacts');
  await expect(start).toHaveAttribute('aria-describedby', /\bscan-contacts\b/);
  await expect(start).toHaveAccessibleDescription(`RPC privacy Scan RPC: ${RPC} Second RPC: ${RPC2}`);
  await expect(contacts.getByRole('listitem')).toHaveText([`Scan RPC: ${RPC}`, `Second RPC: ${RPC2}`]);
  await expect(contacts.getByRole('link')).toHaveCount(0);
  const namedOrigins = await contacts.locator('li bdi[dir="ltr"]').allInnerTexts();
  expect(namedOrigins).toEqual([RPC, RPC2]);
  // Origin only: the provider key in the URL's path and query never reaches Scan.
  await expect(page.locator('body')).not.toContainText('e2eProviderKey123');
  await expect(page.locator('body')).not.toContainText('e2eSecret987');

  // What each named party learns, from the same disclosure the scan's settings produce.
  const disclosure = scan.locator('details').filter({ has: page.getByText('What each party learns with your scan privacy settings', { exact: true }) });
  await disclosure.locator('summary').click();
  for (const party of ['Scan RPC', 'Second RPC']) {
    await expect(disclosure.locator('li', { hasText: `${party}:` })).toContainText('your IP address');
  }

  // 2. Consent gate: nothing has been sent to any provider yet.
  expect(origins).toEqual([]);
  await start.click();
  await expect(scan.getByRole('note').filter({ hasText: 'Finished. 0 announcements checked, 0 payments found.' })).toBeVisible();

  // 3. Contacted origins are exactly the named ones; each named party is a documented egress surface for this profile.
  expect([...new Set(origins)].sort()).toEqual([...namedOrigins].sort());
  expect([...new Set(logs)].sort()).toEqual([...namedOrigins].sort());
  for (const [party, id] of Object.entries(INVENTORY_SURFACE)) {
    const surface = INVENTORY.surfaces.find((s) => s.id === id);
    expect(surface, `${party} has an egress-inventory surface`).toBeDefined();
    expect(surface?.flows).toContain('evm-scan');
    expect(surface?.profile).toContain(PROFILE);
  }
});

test(`P14: a blocked scan names no provider and sends nothing, even after Start scan (${PROFILE})`, async ({ page, context }) => {
  const { origins } = await recordEgress(context);
  // Private path required but the transport is Direct: planScan blocks, so no provider may be named or contacted.
  const { scan, start } = await openScan(page, true);
  await expect(scan.locator('[data-scan-contacts="list"]')).toHaveCount(0);
  await expect(start).not.toHaveAttribute('aria-describedby', /\bscan-contacts\b/);
  await expect(scan).not.toContainText(RPC);
  await expect(scan).not.toContainText(RPC2);
  expect(origins).toEqual([]);
  await start.click();
  await expect(scan.getByRole('alert')).toContainText('Scan blocked: "Require the private path" is on, but the scan transport is Direct.');
  expect(origins).toEqual([]);
});

test(`P14: withdraw stale providers when a saved route changes before a storage event (${PROFILE})`, async ({ page, context }) => {
  const { origins } = await recordEgress(context);
  const { scan, start } = await openScan(page);
  const contacts = scan.locator('[data-scan-contacts="list"]');
  await expect(contacts).toContainText(RPC2);
  // A same-document removal simulates the interval before the peer tab's storage event.
  await page.evaluate(() => { localStorage.removeItem('ghostpay.settings.v1'); });
  await scan.getByLabel('Start block', { exact: true }).fill('1');
  await expect(contacts).toHaveCount(0);
  await expect(start).not.toHaveAttribute('aria-describedby', /scan-contact/);
  await start.click();
  await expect(scan.getByRole('alert')).toContainText('Scan stopped: the scan privacy settings or an RPC this scan uses changed');
  expect(origins).toEqual([]);
});
