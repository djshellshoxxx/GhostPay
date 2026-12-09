import { expect, test, type Page } from '@playwright/test';
import { RPC, configureRpc, mockNetwork, type SentTx } from './flowMocks';
import { ORIGIN, createInvoice, generateKeys, openFresh } from './helpers';
import { approveWalletDisclosures } from './walletDisclosure';

const TX_HASH = `0x${'9'.repeat(64)}`;
const JOURNAL_KEY = 'ghostpay.wallet-attempts.v1';

interface WalletControls {
  holdSend: boolean;
  pending: boolean;
  releaseSend(): void;
}

async function injectWallet(page: Page, state: { sent?: SentTx; sendCalls?: number }): Promise<void> {
  await approveWalletDisclosures(page);
  await page.exposeFunction('__c07RecordTx', (tx: SentTx) => {
    state.sent = tx;
    state.sendCalls = (state.sendCalls ?? 0) + 1;
  });
  await page.addInitScript((hash) => {
    const account = '0x5555555555555555555555555555555555555555';
    const w = window as unknown as { __c07RecordTx: (tx: unknown) => Promise<void>; __e2eWallet: WalletControls };
    let resolveSend: (() => void) | undefined;
    const controls: WalletControls = {
      holdSend: false,
      pending: false,
      releaseSend: () => { resolveSend?.(); },
    };
    w.__e2eWallet = controls;
    const provider = {
      on: (): void => undefined,
      removeListener: (): void => undefined,
      request: async ({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> => {
        switch (method) {
          case 'eth_requestAccounts':
          case 'eth_accounts':
            return [account];
          case 'eth_chainId':
            return '0x14a34';
          case 'net_version':
            return '84532';
          case 'eth_sendTransaction': {
            const tx = { ...(params?.[0] as Record<string, string>) };
            await w.__c07RecordTx(tx);
            if (controls.holdSend) {
              controls.pending = true;
              await new Promise<void>((resolve) => { resolveSend = resolve; });
              controls.pending = false;
            }
            return hash;
          }
          default:
            throw new Error(`unsupported ${method}`);
        }
      },
    };
    window.addEventListener('eip6963:requestProvider', () => {
      window.dispatchEvent(
        new CustomEvent('eip6963:announceProvider', {
          detail: { info: { uuid: 'e2e-wallet', name: 'E2E Wallet', icon: '', rdns: 'test.e2e' }, provider },
        }),
      );
    });
  }, TX_HASH);
}

async function prepare(page: Page, url: string): Promise<void> {
  await openFresh(page, url);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: /Connect E2E Wallet/ }).click();
  await page.getByRole('button', { name: 'Prepare payment' }).click();
  await expect(page.getByRole('heading', { name: 'Final check before your wallet' })).toBeVisible();
}

function readMirror(page: Page): Promise<unknown[]> {
  return page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? '[]') as unknown[], JOURNAL_KEY);
}

function readSnapshot(page: Page): Promise<unknown[]> {
  return page.evaluate(() => new Promise<unknown[]>((resolve, reject) => {
    const req = indexedDB.open('ghostpay-wallet-attempt-journal', 1);
    req.onerror = () => reject(new Error('Cannot open IDB'));
    req.onsuccess = () => {
      const db = req.result;
      const read = db.transaction('journal').objectStore('journal').get('snapshot');
      read.onsuccess = () => resolve(JSON.parse(String(read.result ?? '[]')) as unknown[]);
      read.onerror = () => reject(new Error('Cannot read IDB snapshot'));
      db.close();
    };
  }));
}

test.describe('C07 durable payment attempts and duplicate prevention', () => {
  test('serializes cross-tab payment requests and survives winning-tab close + reload', async ({ page, context }) => {
    const first: { sent?: SentTx; sendCalls?: number } = {};
    const second: { sent?: SentTx; sendCalls?: number } = {};
    await mockNetwork(context, {});
    await configureRpc(page);
    await page.goto('/');
    await generateKeys(page);
    const invoice = await createInvoice(page);

    const tab = await context.newPage();
    await injectWallet(page, first);
    await injectWallet(tab, second);
    await configureRpc(tab);

    await Promise.all([prepare(page, invoice), prepare(tab, invoice)]);
    await Promise.all([
      page.evaluate(() => { (window as unknown as { __e2eWallet: WalletControls }).__e2eWallet.holdSend = true; }),
      tab.evaluate(() => { (window as unknown as { __e2eWallet: WalletControls }).__e2eWallet.holdSend = true; }),
    ]);

    const send = (target: Page) => target.getByRole('button', { name: 'Send payment in my wallet' });
    await Promise.all([send(page).click(), send(tab).click()]);

    const refused = (target: Page) => target.getByRole('alert').filter({ hasText: 'previous wallet attempt' });
    await expect.poll(async () => (await refused(page).count()) + (await refused(tab).count())).toBe(1);
    await expect.poll(() => (first.sendCalls ?? 0) + (second.sendCalls ?? 0)).toBe(1);

    const [winner, survivor, survivorState] = first.sendCalls === 1 ? [page, tab, second] : [tab, page, first];
    await expect.poll(() => readMirror(survivor)).toMatchObject([{ status: 'unknown', kind: 'payment' }]);
    await expect.poll(() => winner.evaluate(() => (window as unknown as { __e2eWallet: WalletControls }).__e2eWallet.pending)).toBe(true);

    // Close winning tab before wallet resolves; reload surviving tab and verify retry still refuses.
    await winner.close();
    await survivor.reload();
    await prepare(survivor, invoice);
    await send(survivor).click();
    await expect(refused(survivor)).toBeVisible();
    expect(survivorState.sendCalls ?? 0).toBe(0);
    await expect.poll(() => readMirror(survivor)).toMatchObject([{ status: 'unknown', kind: 'payment' }]);
  });

  test('survives wiped localStorage mirror via authoritative IndexedDB snapshot after reload', async ({ page, context }) => {
    const state: { sent?: SentTx; sendCalls?: number } = {};
    await mockNetwork(context, state);
    await configureRpc(page);
    await injectWallet(page, state);
    await page.goto('/');
    await generateKeys(page);
    const invoice = await createInvoice(page);

    await prepare(page, invoice);
    await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
    await expect(page.getByRole('heading', { name: 'Submitted' })).toBeVisible();
    expect(state.sendCalls).toBe(1);

    // Wipe localStorage mirror only, leaving IndexedDB intact, then reload & retry.
    await page.evaluate((key) => { localStorage.removeItem(key); }, JOURNAL_KEY);
    await page.reload();
    await prepare(page, invoice);
    await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'previous wallet attempt' })).toBeVisible();
    expect(state.sendCalls).toBe(1);
    await expect.poll(() => readMirror(page)).toMatchObject([{ status: 'submitted', hash: TX_HASH }]);
  });

  test('fails closed without overwriting corrupt localStorage mirror across reload', async ({ page, context }) => {
    const state: { sent?: SentTx; sendCalls?: number } = {};
    await mockNetwork(context, {});
    await configureRpc(page);
    await injectWallet(page, state);
    await page.goto('/');
    await generateKeys(page);
    const invoice = await createInvoice(page);

    const corrupt = '{"corrupt":';
    await page.evaluate(({ key, val }) => { localStorage.setItem(key, val); }, { key: JOURNAL_KEY, val: corrupt });
    await page.reload();
    await openFresh(page, invoice);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: /Connect E2E Wallet/ }).click();
    await page.getByRole('button', { name: 'Prepare payment' }).click();
    await expect(page.getByRole('heading', { name: 'Final check before your wallet' })).toBeVisible();
    await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
    await expect(page.getByRole('alert').filter({ hasText: /wallet attempt journal is unavailable or invalid/i }).last()).toBeVisible();
    expect(state.sendCalls ?? 0).toBe(0);
    const retained = await page.evaluate((key) => localStorage.getItem(key), JOURNAL_KEY);
    expect(retained).toBe(corrupt);
  });

  test('retains submitted transaction hash across reload with zero unexpected network egress', async ({ page, context }) => {
    const observedRequests: string[] = [];
    page.on('request', (req) => { observedRequests.push(req.url()); });

    const state: { sent?: SentTx; sendCalls?: number } = {};
    await mockNetwork(context, state);
    await configureRpc(page);
    await injectWallet(page, state);
    await page.goto('/');
    await generateKeys(page);
    const invoice = await createInvoice(page);

    await prepare(page, invoice);
    await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
    await expect(page.getByRole('heading', { name: 'Submitted' })).toBeVisible();
    expect(state.sendCalls).toBe(1);

    await openFresh(page, invoice);
    const attempts = page.getByRole('region', { name: 'Wallet attempt journal' });
    await expect(attempts).not.toContainText(TX_HASH);
    await expect(attempts).toContainText('Connect');
    await attempts.getByLabel('Network for wallet history').selectOption('84532');
    await attempts.getByRole('button', { name: 'Find wallet for history' }).click();
    await attempts.getByRole('button', { name: 'Connect E2E Wallet', exact: true }).click();
    await expect(attempts).toContainText(TX_HASH);
    expect(await readMirror(page)).toMatchObject([{ status: 'submitted', hash: TX_HASH }]);
    expect(await readSnapshot(page)).toMatchObject([{ status: 'submitted', hash: TX_HASH }]);

    for (const url of observedRequests) {
      const allowed = url.startsWith(ORIGIN) || url.startsWith(RPC) || url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('about:');
      expect(allowed, `unexpected request: ${url}`).toBe(true);
    }
  });
});
