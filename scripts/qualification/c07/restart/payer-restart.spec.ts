import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import { reviewToFinalCheck } from '../../../../apps/web/e2e/devnet/ui';
import { configureRpc, mockNetwork, type MockNetworkState, type SentTx } from '../../../../apps/web/e2e/flowMocks';
import { createInvoice, generateKeys, openFresh, ORIGIN } from '../../../../apps/web/e2e/helpers';
import { approveWalletDisclosures } from '../../../../apps/web/e2e/walletDisclosure';
import { FAKE_ROUTER } from '../../../../apps/web/src/test/fakeManifest';

const MIRROR = 'ghostpay.wallet-attempts.v1';
const OBSERVATION = `${ORIGIN}/__c07_restart_observation__`;

// Record method names only. The test process survives both browser launches. The first browser
// never receives a transaction response, even if its wallet request has reached the provider.
async function installWallet(page: Page, calls: string[], network: MockNetworkState, loseResponse: boolean): Promise<void> {
  await configureRpc(page);
  await approveWalletDisclosures(page);
  await page.exposeFunction('__restartWalletCall', (method: string, tx?: SentTx) => {
    calls.push(method);
    if (!loseResponse && method === 'eth_sendTransaction' && tx !== undefined) network.sent = tx;
  });
  await page.addInitScript((hold) => {
    const record = (window as unknown as { __restartWalletCall: (m: string, tx?: SentTx) => Promise<void> }).__restartWalletCall;
    const provider = {
      on: () => undefined,
      removeListener: () => undefined,
      request: async ({ method, params }: { method: string; params?: SentTx[] }) => {
        await record(method, method === 'eth_sendTransaction' ? params?.[0] : undefined);
        switch (method) {
          case 'eth_accounts':
          case 'eth_requestAccounts': return ['0x5555555555555555555555555555555555555555'];
          case 'eth_chainId': return '0x14a34';
          case 'net_version': return '84532';
          case 'eth_sendTransaction': return hold ? new Promise<string>(() => {}) : `0x${'9'.repeat(64)}`;
          default: throw new Error('Unsupported fixture wallet method.');
        }
      },
    };
    window.addEventListener('eip6963:requestProvider', () => {
      window.dispatchEvent(new CustomEvent('eip6963:announceProvider', {
        detail: { info: { uuid: 'restart-wallet', name: 'Restart Wallet', icon: '', rdns: 'test.restart' }, provider },
      }));
    });
  }, loseResponse);
}

interface RecordSummary { id: string; status: string; kind: string }

async function snapshot(page: Page): Promise<RecordSummary[]> {
  return page.evaluate(() => new Promise<RecordSummary[]>((resolve, reject) => {
    const open = indexedDB.open('ghostpay-wallet-attempt-journal');
    open.onupgradeneeded = () => open.transaction?.abort();
    open.onerror = () => reject(new Error('Existing journal unavailable.'));
    open.onsuccess = () => {
      const db = open.result;
      const read = db.transaction('journal', 'readonly').objectStore('journal').get('snapshot');
      read.onerror = () => { db.close(); reject(new Error('Could not read journal.')); };
      read.onsuccess = () => {
        db.close();
        try {
          const rows = JSON.parse(String(read.result)) as RecordSummary[];
          resolve(rows.map(({ id, status, kind }) => ({ id, status, kind })));
        } catch { reject(new Error('Invalid journal snapshot.')); }
      };
    };
  }));
}

async function authorize(page: Page, link: string): Promise<void> {
  await openFresh(page, link);
  await reviewToFinalCheck(page, FAKE_ROUTER, 'Restart Wallet');
}

test('unresolved handoff survives payer browser restart while a distinct signed invoice remains payable', async ({ launchOptions }) => {
  const profile = await mkdtemp(join(tmpdir(), 'ghostpay-c07-restart-'));
  const calls: string[] = [];
  const sends = () => calls.filter((m) => m === 'eth_sendTransaction').length;
  const launch = () => chromium.launchPersistentContext(profile, {
    ...launchOptions, baseURL: ORIGIN, serviceWorkers: 'block',
    proxy: { server: 'http://127.0.0.1:9', bypass: 'localhost,127.0.0.1,::1' },
  });
  let context: BrowserContext | undefined;
  let stage = 'first browser launch';
  try {
    context = await launch();
    const firstNetwork: MockNetworkState = {};
    await mockNetwork(context, firstNetwork);
    const payer = await context.newPage();
    await installWallet(payer, calls, firstNetwork, true);
    stage = 'signed invoices';
    await payer.goto(ORIGIN);
    await generateKeys(payer);
    const first = await createInvoice(payer);
    await payer.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Seller keys' }).click();
    const control = await createInvoice(payer, { description: 'Distinct restart control' });
    expect(first === control).toBe(false);

    stage = 'unacknowledged wallet request and durable intent';
    await authorize(payer, first);
    await payer.getByRole('button', { name: 'Send payment in my wallet' }).click();
    await expect.poll(sends).toBe(1);
    const before = await snapshot(payer);
    expect(before.map(({ kind, status }) => [kind, status])).toEqual([['payment', 'unknown']]);
    await payer.evaluate((key) => localStorage.removeItem(key), MIRROR);
    // Closing this sole persistent context terminates its Chromium process and the pending response.
    await context.close();
    context = undefined;

    stage = 'second process and IndexedDB recovery';
    context = await launch();
    const secondNetwork: MockNetworkState = {};
    await mockNetwork(context, secondNetwork);
    await context.route(OBSERVATION, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
    const restarted = await context.newPage();
    await restarted.goto(OBSERVATION);
    expect(await restarted.evaluate((key) => localStorage.getItem(key) === null, MIRROR)).toBe(true);
    expect(JSON.stringify(await snapshot(restarted)) === JSON.stringify(before)).toBe(true);
    await installWallet(restarted, calls, secondNetwork, false);
    stage = 'duplicate refusal';
    await authorize(restarted, first);
    const start = calls.length;
    await restarted.getByRole('button', { name: 'Send payment in my wallet' }).click();
    await expect(restarted.getByRole('alert').filter({ hasText: 'previous wallet attempt' })).toBeVisible();
    const retry = calls.slice(start);
    expect(retry.every((m) => ['eth_accounts', 'eth_chainId', 'net_version'].includes(m))).toBe(true);
    expect(sends()).toBe(1);

    stage = 'distinct signed invoice review';
    await authorize(restarted, control);
    stage = 'distinct signed invoice submission';
    await restarted.getByRole('button', { name: 'Send payment in my wallet' }).click();
    await expect(restarted.getByRole('heading', { name: 'Submitted' })).toBeVisible();
    expect(sends()).toBe(2);
    stage = 'retained original intent after distinct submission';
    const after = await snapshot(restarted);
    expect(after.map((r) => r.kind).sort()).toEqual(['payment', 'payment']);
    expect(after.filter((r) => r.id === before[0]?.id && r.status === 'unknown')).toHaveLength(1);
    expect(after.filter((r) => r.id !== before[0]?.id && r.status === 'submitted')).toHaveLength(1);
    console.info(`C07 restart: 2 browser launches, 1 lost response, ${retry.length} read-only retry calls, 0 retry authorizations, 1 distinct send.`);
  } catch {
    // Locator diagnostics may contain synthetic signed invoice fragments. Keep public errors scoped to their stage.
    throw new Error(`C07 restart qualification failed at ${stage}.`);
  } finally {
    try { await context?.close(); } finally { await rm(profile, { recursive: true, force: true }); }
  }
});
