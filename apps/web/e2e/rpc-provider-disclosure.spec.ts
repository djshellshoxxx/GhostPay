import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { CORS, mockNetwork, RPC } from './flowMocks';
import { generateKeys, ORIGIN } from './helpers';

// P14 RPC provider disclosure (core-privacy retention, conversational P14). Runs under both build profiles:
//   GHOSTPAY_LOCAL_BUILD_PROFILE=lean npx playwright test e2e/rpc-provider-disclosure.spec.ts --project=desktop
// Asserts, in a real browser with all off-origin traffic refused unless mocked:
//  1. Before any RPC request the Scan screen names every provider origin Start scan will contact, and what each learns.
//  2. Opening Scan, choosing a chain and reading the disclosure send no RPC request; only Start scan does.
//  3. The origins actually contacted are exactly the named ones, and each named party maps to an egress-inventory surface.
const RPC2 = 'https://rpc2.e2e.test';
const PROFILE = process.env['GHOSTPAY_LOCAL_BUILD_PROFILE'] ?? 'full';
// The saved Settings RPC carries a provider key in its path and query; only its origin may ever reach the screen.
const PRIMARY_URL = `${RPC}/v2/e2eProviderKey123?apikey=e2eSecret987`;
const INVENTORY = JSON.parse(readFileSync(fileURLToPath(new URL('../../../docs/privacy/network-egress-inventory.json', import.meta.url)), 'utf8')) as {
  surfaces: { id: string; flows: string[]; destination: string; profile: string[] }[];
};
// Named party (English source label) -> the egress-inventory surface that documents that scan request.
const INVENTORY_SURFACE: Record<string, string> = {
  'Scan RPC': 'evm-scan-bulk',
  'Second RPC': 'evm-secondary-verification',
};

/** A minimal second JSON-RPC node for Base Sepolia that agrees with the shared mock: same chain, head and hashes. */
async function mockSecondRpc(context: BrowserContext): Promise<void> {
  await context.route(`${RPC2}/**`, async (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const body = route.request().postDataJSON() as { id: number; method: string; params: unknown[] };
    const h = (x: number): string => `0x${x.toString(16).padStart(64, '0')}`;
    const result = ((): unknown => {
      switch (body.method) {
        case 'eth_chainId': return '0x14a34';
        case 'eth_blockNumber': return '0x1f4';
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

/** Records every request that leaves the page origin (RPC traffic and anything unexpected). */
function recordEgress(page: Page): string[] {
  const seen: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.protocol.startsWith('http') && url.origin !== ORIGIN) seen.push(url.origin);
  });
  return seen;
}

async function openScan(page: Page, settings: object, scanPrivacy?: object): Promise<ReturnType<Page['locator']>> {
  await page.addInitScript(([s, p]) => {
    window.localStorage.setItem('ghostpay.settings.v1', JSON.stringify(s));
    // Playwright serialises a missing argument as null; only a supplied object is written.
    if (p !== null && p !== undefined) window.localStorage.setItem('ghostpay.scanPrivacy.v1', JSON.stringify(p));
  }, [settings, scanPrivacy ?? null] as const);
  await page.goto('/');
  await generateKeys(page);
  await page.locator('nav button[data-view="scan"]').click();
  const scan = page.locator('section[aria-labelledby="scan-h"]');
  await scan.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
  return scan;
}

test(`P14: Scan names each RPC provider origin and what it learns before any request, then contacts only those (${PROFILE})`, async ({ page, context }) => {
  await mockNetwork(context, {});
  await mockSecondRpc(context);
  const egress = recordEgress(page);
  const scan = await openScan(page, { rpcUrls: { '84532': PRIMARY_URL }, rpcUrlsSecondary: { '84532': `${RPC2}/rpc` } });

  // 1. Named before any request: role and origin, visible without opening anything.
  const contacts = scan.locator('[data-scan-contacts="list"]');
  await expect(contacts).toBeVisible();
  await expect(contacts).toContainText('Start scan sends requests to these providers:');
  const named = (await contacts.locator('li').allInnerTexts()).map((s) => s.trim());
  expect(named).toEqual([`Scan RPC: ${RPC}`, `Second RPC: ${RPC2}`]);
  // Origin only: the provider key in the saved URL's path and query never reaches the page.
  await expect(page.locator('body')).not.toContainText('e2eProviderKey123');
  await expect(page.locator('body')).not.toContainText('e2eSecret987');

  // What each named party learns, from the same disclosure the scan's settings produce.
  const disclosure = scan.locator('details').filter({ has: page.getByText('What each party learns with your scan privacy settings', { exact: true }) });
  await disclosure.locator('summary').click();
  for (const party of ['Scan RPC', 'Second RPC']) {
    await expect(disclosure.locator('li', { hasText: `${party}:` })).toContainText('your IP address');
  }

  // 2. Consent gate: nothing has been sent to any provider yet.
  await page.waitForTimeout(500);
  expect(egress).toEqual([]);

  await scan.getByLabel('Start block', { exact: true }).fill('0');
  await scan.getByRole('button', { name: 'Start scan', exact: true }).click();
  await expect(scan.getByRole('note').filter({ hasText: /Finished\./ })).toBeVisible();

  // 3. Contacted origins are exactly the named ones; each named party is a documented egress surface for this profile.
  const namedOrigins = named.map((s) => s.slice(s.indexOf(': ') + 2));
  expect([...new Set(egress)].sort()).toEqual([...namedOrigins].sort());
  for (const row of named) {
    const party = row.slice(0, row.indexOf(':'));
    const surface = INVENTORY.surfaces.find((s) => s.id === INVENTORY_SURFACE[party]);
    expect(surface, `${party} has an egress-inventory surface`).toBeDefined();
    expect(surface?.flows).toContain('evm-scan');
    expect(surface?.profile).toContain(PROFILE);
  }
});

test(`P14: a blocked scan names no provider and sends nothing, even after Start scan (${PROFILE})`, async ({ page, context }) => {
  await mockNetwork(context, {});
  await mockSecondRpc(context);
  const egress = recordEgress(page);
  // Private path required but the transport is Direct: planScan blocks, so no provider may be named or contacted.
  const scan = await openScan(
    page,
    { rpcUrls: { '84532': PRIMARY_URL }, rpcUrlsSecondary: { '84532': `${RPC2}/rpc` } },
    { transport: 'direct', requireProxy: true },
  );
  await expect(scan.locator('[data-scan-contacts="none"]')).toHaveText(
    'Start scan sends no requests now: no RPC is set for this chain in Settings, or your scan privacy settings block the scan.',
  );
  await expect(scan.locator('[data-scan-contacts="list"]')).toHaveCount(0);
  await scan.getByLabel('Start block', { exact: true }).fill('0');
  await scan.getByRole('button', { name: 'Start scan', exact: true }).click();
  await expect(scan.getByText(/Require the private path/).first()).toBeVisible();
  await page.waitForTimeout(500);
  expect(egress).toEqual([]);
});
