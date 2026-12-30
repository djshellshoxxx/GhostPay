import { expect, test, type Page } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import type * as PolicyFixture from './policy-action.fixture';
import { invoiceDigest as calculateInvoiceDigest, parseFragment } from '@ghostpay/invoice-schema';
import { bytesToHex } from '@noble/hashes/utils.js';
import {
  FAKE_FEE_RECIPIENT,
  FAKE_ROUTER,
} from '../src/test/fakeManifest';
import { bindReceiptToInvoice, verifyReceipt } from '../src/lib/receipts';
import { auditAccessibility, retainAccessibilityAudit } from './accessibility-audit';

// Lean refuses unbound (manual-digest) receipts; the manual attestation steps below run only in the full profile.
const lean = (process.env['GHOSTPAY_LOCAL_BUILD_PROFILE'] ?? 'full') === 'lean';

test.afterEach(async ({ page }, info) => {
  await retainAccessibilityAudit(page, info);
});

import { ORIGIN, createInvoice, generateKeys, openFresh } from './helpers';
import { CORS, RPC, TEST_USDC, configureRpc, mockNetwork, stageVerifiedErc20Payment, type MockNetworkState, type SentTx } from './flowMocks';
import { approveWalletDisclosures, shownWalletDisclosures } from './walletDisclosure';
import { expectMaskedDocument } from './assertMaskedDocument';

interface WalletControls {
  holdSend: boolean;
  pending: boolean;
  changeAccountOnRecheck: boolean;
  releaseSend(): void;
  changeAccount(): void;
  restoreAccount(): void;
  replaceProvider(): void;
}

/** An EIP-6963 wallet injected before any page script runs. */
async function injectWallet(page: Page, state: { sent?: SentTx; sendCalls?: number; permitCalls?: number }): Promise<void> {
  // Each wallet request is first shown in the in-page disclosure dialog; these flows approve it as a user would.
  await approveWalletDisclosures(page);
  await page.exposeFunction('__recordTx', (tx: SentTx) => {
    state.sent = tx;
    state.sendCalls = (state.sendCalls ?? 0) + 1;
  });
  await page.exposeFunction('__recordPermit', () => { state.permitCalls = (state.permitCalls ?? 0) + 1; });
  await page.addInitScript(() => {
    let account = '0x5555555555555555555555555555555555555555';
    const w = window as unknown as { __mutate?: boolean; __recordTx: (tx: unknown) => Promise<void>; __recordPermit: () => Promise<void>; __e2eWallet: WalletControls };
    const listeners = new Map<string, Set<() => void>>();
    let resolveSend: (() => void) | undefined;
    const controls: WalletControls = {
      holdSend: false,
      pending: false,
      changeAccountOnRecheck: false,
      releaseSend: () => { resolveSend?.(); },
      changeAccount: () => {
        account = '0x6666666666666666666666666666666666666666';
        for (const listener of listeners.get('accountsChanged') ?? []) listener();
      },
      restoreAccount: () => {
        account = '0x5555555555555555555555555555555555555555';
        for (const listener of listeners.get('accountsChanged') ?? []) listener();
      },
      replaceProvider: () => {
        for (const listener of listeners.get('disconnect') ?? []) listener();
        announcedProvider = { ...provider };
      },
    };
    w.__e2eWallet = controls;
    const provider = {
      on: (event: string, listener: () => void): void => {
        const group = listeners.get(event) ?? new Set<() => void>();
        group.add(listener);
        listeners.set(event, group);
      },
      removeListener: (event: string, listener: () => void): void => { listeners.get(event)?.delete(listener); },
      request: async ({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> => {
        switch (method) {
          case 'eth_requestAccounts':
          case 'eth_accounts':
            return [account];
          case 'eth_chainId':
            return '0x14a34';
          case 'net_version':
            if (controls.changeAccountOnRecheck) {
              controls.changeAccountOnRecheck = false;
              controls.changeAccount();
            }
            return '84532';
          case 'eth_signTypedData_v4':
            await w.__recordPermit();
            throw new Error('Mock wallet declined the permit');
          case 'eth_sendTransaction': {
            const tx = { ...(params?.[0] as Record<string, string>) };
            if (w.__mutate === true) tx['data'] = `${tx['data']?.slice(0, -2) ?? ''}ff`;
            await w.__recordTx(tx);
            if (controls.holdSend) {
              controls.pending = true;
              await new Promise<void>((resolve) => { resolveSend = resolve; });
              controls.pending = false;
            }
            return `0x${'9'.repeat(64)}`;
          }
          default:
            throw new Error(`unsupported ${method}`);
        }
      },
    };
    let announcedProvider = provider;
    window.addEventListener('eip6963:requestProvider', () => {
      window.dispatchEvent(
        new CustomEvent('eip6963:announceProvider', {
          detail: { info: { uuid: 'e2e-wallet', name: 'E2E Wallet', icon: '', rdns: 'test.e2e' }, provider: announcedProvider },
        }),
      );
    });
  });
}

function readJournalMirror(page: Page): Promise<unknown[]> {
  return page.evaluate(() => JSON.parse(localStorage.getItem('ghostpay.wallet-attempts.v1') ?? '[]') as unknown[]);
}

async function recoverWalletHistory(page: Page): Promise<void> {
  const attempts = page.getByRole('region', { name: 'Wallet attempt journal' });
  const shown = await shownWalletDisclosures(page);
  await attempts.getByLabel('Network for wallet history').selectOption('84532');
  await expect(attempts.getByLabel('Network for wallet history')).toHaveValue('84532');
  await attempts.getByRole('button', { name: 'Find wallet for history' }).click();
  await attempts.getByRole('button', { name: 'Connect E2E Wallet', exact: true }).click();
  await expect.poll(async () => (await shownWalletDisclosures(page)).slice(shown.length)).toEqual(['eth_requestAccounts']);
}

async function connectCheckout(page: Page, url: string): Promise<void> {
  await configureRpc(page);
  await openFresh(page, url);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: /Connect E2E Wallet/ }).click();
}

async function prepare(page: Page, url: string): Promise<void> {
  await connectCheckout(page, url);
  await page.getByRole('button', { name: 'Prepare payment' }).click();
  await expect(page.getByRole('heading', { name: 'Final check before your wallet' })).toBeVisible();
}

test.describe('with a (fake, test-only) manifest, a mock wallet and a mock RPC', () => {
  test('destination reuse follows the actual preview across invoices, reloads and wallet changes', async ({ page, context }) => {
    const state: { sent?: SentTx; sendCalls?: number } = {};
    await mockNetwork(context, state);
    await injectWallet(page, state);
    await configureRpc(page);
    await page.goto('/');
    await generateKeys(page);
    const first = await createInvoice(page);
    await expect(page.getByText(/same seller meta-address on multiple invoices/)).toBeVisible();
    await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Seller keys' }).click();
    const second = await createInvoice(page, { memo: 'second synthetic invoice' });
    expect(first).not.toEqual(second);

    const send = page.getByRole('button', { name: 'Send payment in my wallet' });
    const same = page.getByText(/already prepared this exact destination for the same signed invoice/);
    const reused = page.getByText(/exact destination for another invoice/);
    const prepare = async (link: string, scalar: number, switchAccount = false): Promise<string> => {
      await openFresh(page, link);
      await page.getByRole('button', { name: 'Continue' }).click();
      if (switchAccount) {
        await page.evaluate(() => (window as unknown as { __e2eWallet: WalletControls }).__e2eWallet.changeAccount());
      }
      await page.getByRole('button', { name: /Connect E2E Wallet/ }).click();
      // Only the synthetic checkout runs with a fixed ephemeral scalar. Keys and signed invoices already exist.
      await page.evaluate((byte) => {
        const original = crypto.getRandomValues.bind(crypto);
        crypto.getRandomValues = <T extends ArrayBufferView>(buf: T): T => {
          if (buf instanceof Uint8Array && buf.length === 32) { buf.fill(byte); return buf; }
          return original(buf);
        };
      }, scalar);
      await page.getByRole('button', { name: 'Prepare payment' }).click();
      await expect(send).toBeEnabled();
      return page.getByText('One-time destination', { exact: true }).locator('+ dd').innerText();
    };
    const destination = await prepare(first, 11);
    await expect(same.or(reused)).toHaveCount(0);
    expect(await prepare(first, 11)).toBe(destination);
    await expect(same).toBeVisible();
    await expect(reused).toHaveCount(0);
    expect(await prepare(second, 12)).not.toBe(destination);
    await expect(same.or(reused)).toHaveCount(0);
    expect(await prepare(second, 11)).toBe(destination);
    await expect(reused).toBeVisible();
    await expect(same).toHaveCount(0);
    const history = await page.evaluate(() => sessionStorage.getItem('ghostpay.destination-review.v1'));
    expect(history).toBeTruthy();
    expect(history).not.toContain(destination.slice(2).toLowerCase());
    await page.evaluate(() => (window as unknown as { __e2eWallet: WalletControls }).__e2eWallet.changeAccount());
    await expect(reused).toHaveCount(0);
    expect(await prepare(second, 11, true)).toBe(destination);
    await expect(same.or(reused)).toHaveCount(0);
    expect(await prepare(second, 11)).toBe(destination);
    await expect(reused).toBeVisible();
    expect(state.sendCalls ?? 0).toBe(0);
    await send.click();
    await expect(page.getByRole('heading', { name: 'Submitted' })).toBeVisible();
    expect(state.sendCalls).toBe(1);
  });

  test('pays a native invoice: preview equals calldata, the wallet gets exactly that, and the user RPC confirms it', async ({
    page,
    context,
  }) => {
    const state: { sent?: SentTx } = {};
    await mockNetwork(context, state);
    await injectWallet(page, state);
    await configureRpc(page);
    await page.goto('/');
    await generateKeys(page);
    const link = await createInvoice(page);
    await openFresh(page, link);

    await expect(page.getByRole('heading', { level: 2, name: 'Review payment' })).toBeVisible();
    await expect(page.getByText('You pay (gross)')).toBeVisible();
    await expect(page.getByText(FAKE_ROUTER).first()).toBeVisible();
    await expect(page.getByText(FAKE_FEE_RECIPIENT).first()).toBeVisible();
    await expect(
      page.getByText(/GhostPay charges 0\.25 % on payments made through its checkout contract/),
    ).toBeVisible();

    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: /Connect E2E Wallet/ }).click();
    await page.getByRole('button', { name: 'Prepare payment' }).click();
    await expect(page.getByRole('heading', { name: 'Final check before your wallet' })).toBeVisible();
    await expect(page.getByText('payNative')).toBeVisible();
    expect(state.sent).toBeUndefined(); // nothing is sent before the explicit click
    await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
    await expect(page.getByRole('heading', { name: 'Submitted' })).toBeVisible();
    await expect(page.getByText(/Independently verified on your RPC/)).toBeVisible();
    expect(state.sent?.to.toLowerCase()).toBe(FAKE_ROUTER.toLowerCase());
    expect(BigInt(state.sent?.value ?? '0x0')).toBe(500_000_000_000_000_000n);
  });

  test('restores an encrypted attempt in a fresh profile offline and refuses the same invoice after reload', async ({ browser, context, page }) => {
    test.setTimeout(120_000);
    const state: { sent?: SentTx; sendCalls?: number } = {};
    await mockNetwork(context, state);
    await injectWallet(page, state);
    await page.goto('/');
    await generateKeys(page);
    const invoice = await createInvoice(page);
    await prepare(page, invoice);
    await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
    await expect(page.getByRole('heading', { name: 'Submitted' })).toBeVisible();
    expect(state.sendCalls).toBe(1);
    const hash = `0x${'9'.repeat(64)}`;
    await expect.poll(() => readJournalMirror(page)).toMatchObject([{ status: 'submitted', hash }]);
    const passphrase = 'violet comet maple lantern';
    await page.getByRole('button', { name: 'Back up wallet attempts' }).click();
    await page.getByLabel('Wallet attempts passphrase', { exact: true }).fill(passphrase);
    await page.getByLabel('Repeat wallet attempts passphrase').fill(passphrase);
    const download = page.waitForEvent('download', { timeout: 60_000 });
    await page.getByRole('button', { name: 'Download encrypted attempts' }).click();
    const saved = await download;
    expect(saved.suggestedFilename()).toBe('ghostpay-wallet-attempts.txt');
    const buffer = readFileSync(await saved.path());
    expect(buffer.toString()).not.toContain(hash);
    await expect(page.getByLabel('Wallet attempts passphrase', { exact: true })).toHaveValue('');

    const fresh = await browser.newContext({ baseURL: ORIGIN, serviceWorkers: 'block' });
    try {
      const retry: { sent?: SentTx; sendCalls?: number } = {};
      const { requests } = await mockNetwork(fresh, retry);
      const restored = await fresh.newPage();
      await restored.goto('/');
      await restored.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Pay', exact: true }).click();
      expect(await readJournalMirror(restored)).toEqual([]);
      await fresh.setOffline(true);
      await restored.getByRole('button', { name: 'Restore wallet attempts' }).click();
      await restored.getByLabel('Encrypted wallet attempts file').setInputFiles({ name: saved.suggestedFilename(), mimeType: 'text/plain', buffer });
      await restored.getByLabel('Wallet attempts passphrase', { exact: true }).fill(passphrase);
      await restored.getByRole('button', { name: 'Check this file' }).click();
      const merge = restored.getByRole('button', { name: 'Restore and merge attempts' });
      await expect(merge).toBeVisible({ timeout: 60_000 });
      expect(await readJournalMirror(restored)).toEqual([]);
      await merge.click();
      await expect(restored.getByText(/Wallet attempts restored/)).toBeVisible({ timeout: 60_000 });
      expect(requests).toEqual([]);
      expect(await readJournalMirror(restored)).toMatchObject([{ status: 'submitted', hash }]);
      await expect(restored.getByRole('region', { name: 'Wallet attempt journal' })).not.toContainText(hash);
      await fresh.setOffline(false);
      await injectWallet(restored, retry);
      await prepare(restored, invoice);
      await expect(restored.getByRole('region', { name: 'Wallet attempt journal' })).toContainText(hash);
      await restored.getByRole('button', { name: 'Send payment in my wallet' }).click();
      await expect(restored.getByRole('alert').filter({ hasText: 'previous wallet attempt' })).toBeVisible();
      expect(await shownWalletDisclosures(restored)).toEqual(['eth_requestAccounts']);
      expect(retry.sendCalls ?? 0).toBe(0);
    } finally { await fresh.close(); }
  });

  test('serializes same-invoice sends across tabs without holding the journal lock during a wallet prompt', async ({ page, context }) => {
    const first: { sent?: SentTx; sendCalls?: number } = {};
    const second: { sent?: SentTx; sendCalls?: number } = {};
    await mockNetwork(context, {});
    await configureRpc(page);
    await page.goto('/');
    await generateKeys(page);
    const invoice = await createInvoice(page);
    await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Seller keys' }).click();
    const otherInvoice = await createInvoice(page, { description: 'Another invoice' });
    expect(otherInvoice).not.toBe(invoice);
    const tab = await context.newPage();
    await injectWallet(page, first);
    await injectWallet(tab, second);

    await Promise.all([prepare(page, invoice), prepare(tab, invoice)]);
    const hold = (target: Page): Promise<boolean> => target.evaluate(() => {
      (window as unknown as { __e2eWallet: WalletControls }).__e2eWallet.holdSend = true;
      return typeof navigator.locks?.request === 'function';
    });
    expect(await Promise.all([hold(page), hold(tab)])).toEqual([true, true]);
    const send = (target: Page) => target.getByRole('button', { name: 'Send payment in my wallet' });
    await Promise.all([send(page).click(), send(tab).click()]);

    const refused = (target: Page) => target.getByRole('alert').filter({ hasText: 'previous wallet attempt' });
    await expect.poll(async () => (await refused(page).count()) + (await refused(tab).count())).toBe(1);
    await expect.poll(() => (first.sendCalls ?? 0) + (second.sendCalls ?? 0)).toBe(1);
    const [winner, free, freeState] = first.sendCalls === 1 ? [page, tab, second] as const : [tab, page, first] as const;
    await expect.poll(() => readJournalMirror(free)).toMatchObject([{ status: 'unknown', kind: 'payment' }]);
    await expect(free.getByRole('region', { name: 'Wallet attempt journal' })).toContainText('Outcome unknown');

    await prepare(free, otherInvoice);
    await send(free).click();
    await expect.poll(() => readJournalMirror(free)).toMatchObject([{ status: 'unknown' }, { status: 'submitted' }]);
    expect(freeState.sendCalls).toBe(1);
    expect(await winner.evaluate(() => (window as unknown as { __e2eWallet: WalletControls }).__e2eWallet.pending)).toBe(true);
    await winner.close(); // Simulate losing the original wallet response.
    await prepare(free, invoice);
    await send(free).click();
    await expect(refused(free)).toBeVisible();
    expect(freeState.sendCalls).toBe(1);
    await expect.poll(() => readJournalMirror(free)).toMatchObject([{ status: 'unknown' }, { status: 'submitted' }]);
  });

  test('refuses a duplicate policy action while an unrelated invoice reaches its wallet before the policy prompt is answered', async ({ page, context }) => {
    // The Pages checkout runs from the normal build. Serve the policy sender only to these two test pages.
    const bundle = await build({
      configFile: false, logLevel: 'silent',
      build: { write: false, lib: {
        entry: fileURLToPath(new URL('./policy-action.fixture.ts', import.meta.url)),
        formats: ['iife'], name: 'policyFixture',
      } },
    });
    const output = Array.isArray(bundle) ? bundle[0] : bundle;
    if (!output || !('output' in output) || output.output[0]?.type !== 'chunk') throw new Error('Missing policy fixture bundle');
    const body = output.output[0].code;
    const policy: { sent?: SentTx; sendCalls?: number } = {};
    const invoice: { sent?: SentTx; sendCalls?: number } = {};
    await mockNetwork(context, invoice);
    await context.route('**/__e2e-policy.js', (route) => route.fulfill({ contentType: 'application/javascript', body }));
    const tab = await context.newPage();
    await injectWallet(page, policy);
    await injectWallet(tab, invoice);
    await page.goto('/');
    await generateKeys(page);
    await prepare(tab, await createInvoice(page));
    for (const target of [page, tab]) await target.addScriptTag({ url: '/__e2e-policy.js' });

    type TestWindow = typeof window & { __e2eWallet: WalletControls; policyFixture: typeof PolicyFixture };
    await page.evaluate(() => { (window as TestWindow).__e2eWallet.holdSend = true; });
    const pending = () => page.evaluate(() => (window as TestWindow).__e2eWallet.pending);
    const policySend = (target: Page) => target.evaluate(() => (window as TestWindow).policyFixture.send());
    const original = policySend(page);
    try {
      await expect.poll(pending).toBe(true);
      expect(policy.sent?.data).toBe('0x1234');
      await tab.getByRole('button', { name: 'Send payment in my wallet' }).click();
      await expect.poll(() => invoice.sendCalls ?? 0, { message: 'Unrelated invoice reached the mock wallet' }).toBe(1);
      expect(invoice.sent?.to.toLowerCase()).toBe(FAKE_ROUTER.toLowerCase());
      expect(BigInt(invoice.sent?.value ?? '0x0')).toBe(500_000_000_000_000_000n);
      expect(await pending()).toBe(true);

      let duplicateOutcome: string | undefined;
      void policySend(tab).then((hash) => { duplicateOutcome = hash; }, (error: Error) => { duplicateOutcome = error.message; });
      await expect.poll(() => duplicateOutcome, { message: 'Duplicate refused while policy prompt is still open' }).toMatch(/earlier policy action/i);
      expect(await pending()).toBe(true);
      expect([policy.sendCalls, invoice.sendCalls]).toEqual([1, 1]);
    } finally {
      await page.evaluate(() => { (window as TestWindow).__e2eWallet.releaseSend(); });
      await expect(original).resolves.toBe(`0x${'9'.repeat(64)}`);
    }
  });

  for (const path of ['permit', 'approval', 'already allowed'] as const) {
    test(`stale checkout mirror blocks the pending invoice (${path}) and allows a different invoice`, async ({ page, context }) => {
      const second: MockNetworkState & { sendCalls?: number; permitCalls?: number } = { usdcCheckout: 'already allowed' };
      await mockNetwork(context, second);
      await injectWallet(page, {});
      await page.goto('/');
      await generateKeys(page);
      const invoice = await createInvoice(page, { tokenAddress: TEST_USDC });
      await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Seller keys' }).click();
      const other = await createInvoice(page, { tokenAddress: TEST_USDC, description: 'Different payable invoice' });
      expect(other).not.toBe(invoice);
      const tab = await context.newPage();
      await injectWallet(tab, second);
      await Promise.all([prepare(page, invoice), connectCheckout(tab, invoice)]);

      // Model another browser process: B sees its own journal writes immediately, but not A's later mirror update.
      await tab.evaluate(() => {
        const key = 'ghostpay.wallet-attempts.v1';
        const live = localStorage;
        let cached = live.getItem(key);
        const mirror: Storage = {
          get length() { return live.length; },
          key: live.key.bind(live),
          getItem: (name) => name === key ? cached : live.getItem(name),
          setItem(name, value) {
            live.setItem(name, value);
            if (name === key) cached = value;
          },
          removeItem(name) {
            live.removeItem(name);
            if (name === key) cached = null;
          },
          clear() { live.clear(); cached = null; },
        };
        Object.defineProperty(window, 'localStorage', { configurable: true, value: mirror });
      });

      // Tab A's held wallet request commits a real, unresolved payment to IndexedDB.
      await page.evaluate(() => { (window as unknown as { __e2eWallet: WalletControls }).__e2eWallet.holdSend = true; });
      await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
      await expect.poll(() => page.evaluate(() => (window as unknown as { __e2eWallet: WalletControls }).__e2eWallet.pending)).toBe(true);
      const snapshot = await tab.evaluate(() => new Promise<string>((resolve, reject) => {
        const open = indexedDB.open('ghostpay-wallet-attempt-journal', 1);
        open.onerror = () => reject(new Error('Cannot open the test journal'));
        open.onsuccess = () => {
          const db = open.result;
          const read = db.transaction('journal').objectStore('journal').get('snapshot');
          read.onsuccess = () => resolve(String(read.result));
          read.onerror = () => reject(new Error('Cannot read the test journal'));
          db.close();
        };
      }));
      expect(JSON.parse(snapshot)).toMatchObject([{ kind: 'payment', status: 'unknown' }]);

      second.usdcCheckout = path;
      const prepareButton = tab.getByRole('button', { name: 'Prepare payment' });
      if (path !== 'permit') await prepareButton.click();
      const action = path === 'permit' ? prepareButton : tab.getByRole('button', {
        name: path === 'approval' ? 'Approve exactly, then send payment in my wallet' : 'Send payment in my wallet',
        exact: true,
      });
      await expect(action).toBeVisible();
      expect(await readJournalMirror(page)).toMatchObject([{ kind: 'payment', status: 'unknown' }]);
      expect(await readJournalMirror(tab)).toEqual([]);
      await action.click();
      await expect(tab.getByRole('alert').filter({ hasText: 'previous wallet attempt' })).toBeVisible();
      expect(second.permitCalls ?? 0).toBe(0);
      expect(second.sendCalls ?? 0).toBe(0);

      second.usdcCheckout = 'already allowed';
      await prepare(tab, other);
      await tab.getByRole('button', { name: 'Send payment in my wallet' }).click();
      await expect.poll(() => second.sendCalls).toBe(1);
      expect(second.sent?.to.toLowerCase()).toBe(FAKE_ROUTER);
      await expect(tab.getByRole('heading', { name: 'Submitted' })).toBeVisible();
      expect(await page.evaluate(() => (window as unknown as { __e2eWallet: WalletControls }).__e2eWallet.pending)).toBe(true);
    });
  }

  test('retains a late wallet hash after seller-session, account and provider changes, and requires confirmed clearing before retry', async ({ page, context }) => {
    const state: { sent?: SentTx; sendCalls?: number } = {};
    await mockNetwork(context, state);
    await injectWallet(page, state);
    await configureRpc(page);
    await page.goto('/');
    await generateKeys(page);
    const link = await createInvoice(page);
    await openFresh(page, link);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: /Connect E2E Wallet/ }).click();
    await page.getByRole('button', { name: 'Prepare payment' }).click();
    await expect(page.getByRole('heading', { name: 'Final check before your wallet' })).toBeVisible();
    await page.evaluate(() => { (window as unknown as { __e2eWallet: WalletControls }).__e2eWallet.holdSend = true; });
    await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __e2eWallet: WalletControls }).__e2eWallet.pending)).toBe(true);
    const journal = (): Promise<unknown[]> => page.evaluate(() => JSON.parse(window.localStorage.getItem('ghostpay.wallet-attempts.v1') ?? '[]') as unknown[]);
    await expect.poll(journal).toMatchObject([{ status: 'unknown', account: `0x${'5'.repeat(40)}` }]);
    expect(state.sendCalls).toBe(1);

    // A real UI session change unmounts checkout while the mock provider promise stays unresolved.
    await generateKeys(page);
    await page.evaluate(() => {
      const wallet = (window as unknown as { __e2eWallet: WalletControls }).__e2eWallet;
      wallet.changeAccount();
      wallet.replaceProvider();
      wallet.releaseSend();
    });
    const hash = `0x${'9'.repeat(64)}`;
    await expect.poll(journal).toMatchObject([{ status: 'submitted', hash, account: `0x${'5'.repeat(40)}` }]);
    await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Pay', exact: true }).click();
    const attempts = page.getByRole('region', { name: 'Wallet attempt journal' });
    await expect(attempts).toContainText('Connect the relevant wallet account and chain to reveal its attempts.');
    await expect(attempts).not.toContainText(hash);
    await expect(attempts).not.toContainText(`0x${'5'.repeat(40)}`);
    await expect(attempts.getByRole('button', { name: 'Clear this attempt after checking my wallet' })).toHaveCount(0);
    await expect(page.getByText(/Nothing was sent|request (?:was |has been )?cancelled|transaction (?:was |has been )?rolled back/i)).toHaveCount(0);

    // Session replacement cleared the invoice capability. Reopen it explicitly and retry as the other account.
    await openFresh(page, link);
    await page.evaluate(() => (window as unknown as { __e2eWallet: WalletControls }).__e2eWallet.changeAccount());
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: /Connect E2E Wallet/ }).click();
    await expect(attempts).toContainText('No recorded attempts for this connected account and chain.');
    await expect(attempts).not.toContainText(hash);
    await page.getByRole('button', { name: 'Prepare payment' }).click();
    await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
    await expect(page.getByRole('alert')).toContainText('previous wallet attempt');
    expect(state.sendCalls).toBe(1);
    await expect.poll(journal).toHaveLength(1);

    // Only an explicit connection to the original account and chain can reveal or clear its retained outcome.
    await page.evaluate(() => (window as unknown as { __e2eWallet: WalletControls }).__e2eWallet.restoreAccount());
    await expect(attempts).toContainText('Connect the relevant wallet account and chain to reveal its attempts.');
    await expect(attempts).not.toContainText(hash);
    await expect.poll(journal).toMatchObject([{ status: 'submitted', hash, account: `0x${'5'.repeat(40)}`, chainId: 84532 }]);
    await recoverWalletHistory(page);
    await expect(attempts).toContainText(hash);
    await expect(attempts).toContainText('cannot cancel an in-flight wallet request or roll back a transaction');
    const clear = attempts.getByRole('button', { name: 'Clear this attempt after checking my wallet' });
    page.once('dialog', (dialog) => { void dialog.dismiss(); });
    await clear.click();
    await expect.poll(journal).toHaveLength(1);
    page.once('dialog', (dialog) => {
      expect(dialog.message()).toContain('It cannot cancel or roll back an in-flight request');
      void dialog.accept();
    });
    await clear.click();
    await expect.poll(journal).toHaveLength(0);
    expect(state.sendCalls).toBe(1); // Clearing itself never starts another wallet request.
  });

  for (const hashReturned of [false, true]) {
    test(`a connection lost during a wallet request ${hashReturned ? 'keeps its returned hash' : 'leaves its outcome unknown'} and never resends`, async ({ page, context }) => {
      const state: { sent?: SentTx; sendCalls?: number } = {};
      await mockNetwork(context, state);
      await injectWallet(page, state);
      await configureRpc(page);
      await page.goto('/');
      await generateKeys(page);
      const link = await createInvoice(page);
      await openFresh(page, link);
      await page.getByRole('button', { name: 'Continue', exact: true }).click();
      await page.getByRole('button', { name: /Connect E2E Wallet/ }).click();
      await page.getByRole('button', { name: 'Prepare payment' }).click();
      await page.evaluate(() => { (window as unknown as { __e2eWallet: WalletControls }).__e2eWallet.holdSend = true; });
      await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
      await expect.poll(() => page.evaluate(() => (window as unknown as { __e2eWallet: WalletControls }).__e2eWallet.pending)).toBe(true);

      await context.setOffline(true);
      await context.route(`${RPC}/**`, (route) => route.abort('internetdisconnected'));
      await expect(page.getByText(/Your browser is offline/)).toBeVisible();
      const hash = `0x${'9'.repeat(64)}`;
      if (hashReturned) {
        await page.evaluate(() => { (window as unknown as { __e2eWallet: WalletControls }).__e2eWallet.releaseSend(); });
        await expect(page.getByRole('heading', { name: 'Payment sent, verifying' })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Send payment in my wallet' })).toHaveCount(0);
      }
      const retained = hashReturned ? { status: 'submitted', hash } : { status: 'unknown' };
      await expect.poll(() => readJournalMirror(page)).toMatchObject([retained]);
      await expect(page.getByText(/Status: included in block/)).toHaveCount(0);

      await context.setOffline(false);
      await openFresh(page, link);
      await expect.poll(() => readJournalMirror(page)).toMatchObject([retained]);
      await expect(page.getByText(/Status: included in block/)).toHaveCount(0);
      expect(state.sendCalls).toBe(1);
    });
  }

  test('a stale receipt delivered on reconnect cannot settle the payment or change its journal hash', async ({ page, context }) => {
    const state: { sent?: SentTx; sendCalls?: number } = {};
    await mockNetwork(context, state);
    await injectWallet(page, state);
    await configureRpc(page);
    await page.goto('/');
    await generateKeys(page);
    const link = await createInvoice(page);
    await openFresh(page, link);
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.getByRole('button', { name: /Connect E2E Wallet/ }).click();
    await page.getByRole('button', { name: 'Prepare payment' }).click();

    // Pause after the transaction matches the wallet preview, at the separate receipt read.
    const receiptRead = page.waitForRequest(req => req.url().startsWith(RPC) &&
      req.method() === 'POST' && (req.postDataJSON() as { method?: string } | null)?.method === 'eth_getTransactionReceipt');
    let releaseReceipt!: () => void;
    const released = new Promise<void>(resolve => { releaseReceipt = resolve; });
    const wrongHash = `0x${'8'.repeat(64)}`;
    await context.route(`${RPC}/**`, async route => {
      const req = route.request();
      if (req.method() !== 'POST') return route.fallback();
      const body = req.postDataJSON() as { method: string; id: number };
      if (body.method !== 'eth_getTransactionReceipt') return route.fallback();
      await released;
      await route.fulfill({ json: { jsonrpc: '2.0', id: body.id, result: {
        transactionHash: wrongHash, status: '0x1', blockNumber: '0x1f5', to: FAKE_ROUTER,
      } }, headers: CORS });
    });
    const journal = page.getByRole('region', { name: 'Wallet attempt journal' });
    const submittedHash = `0x${'9'.repeat(64)}`;
    try {
      await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
      await receiptRead;
      await context.setOffline(true);
      await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
      await expect(journal).toContainText(submittedHash);
      await expect(page.getByText(/Status: included in block/)).toHaveCount(0);
      await context.setOffline(false);
    } finally { releaseReceipt(); }
    await expect(page.getByRole('alert')).toContainText(/differs from the preview.*hash/i);
    await expect(page.getByRole('button', { name: 'Download local receipt' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Send payment in my wallet' })).toHaveCount(0);
    await page.reload();
    await page.getByRole('navigation').getByRole('button', { name: 'Pay', exact: true }).click();
    await expect(journal).toContainText('Connect the relevant wallet account and chain to reveal its attempts.');
    await expect(journal).not.toContainText(submittedHash);
    await expect.poll(() => readJournalMirror(page)).toMatchObject([{ status: 'submitted', hash: submittedHash, account: `0x${'5'.repeat(40)}`, chainId: 84532 }]);
    await recoverWalletHistory(page);
    await expect(journal).toContainText(submittedHash);
    await expect(journal).not.toContainText(wrongHash);
    expect(state.sendCalls).toBe(1);
  });

  test('refuses a changed wallet account during the final authority recheck before send', async ({ page, context }) => {
    const state: { sent?: SentTx; sendCalls?: number } = {};
    await mockNetwork(context, state);
    await injectWallet(page, state);
    await configureRpc(page);
    await page.goto('/');
    await generateKeys(page);
    const link = await createInvoice(page);
    await openFresh(page, link);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: /Connect E2E Wallet/ }).click();
    await page.getByRole('button', { name: 'Prepare payment' }).click();
    await expect(page.getByRole('heading', { name: 'Final check before your wallet' })).toBeVisible();
    await page.evaluate(() => { (window as unknown as { __e2eWallet: WalletControls }).__e2eWallet.changeAccountOnRecheck = true; });
    await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
    await expect(page.getByRole('alert')).toContainText('changed');
    expect(state.sendCalls ?? 0).toBe(0);
    expect(state.sent).toBeUndefined();
    expect(await page.evaluate(() => window.localStorage.getItem('ghostpay.wallet-attempts.v1'))).toBeNull();
  });

  // Ported from #569 `c30283d2` (e2e/wallet-disclosure.spec.ts), on main's wallet fixture and auto-approved disclosure.
  test('a newly revealed checkout cannot inherit the previous wallet’s receipt file', async ({ page, context }) => {
    const state: { sent?: SentTx; sendCalls?: number } = {};
    await mockNetwork(context, state);
    await injectWallet(page, state);
    await page.goto('/');
    await generateKeys(page);
    const link = await createInvoice(page);
    await connectCheckout(page, link);
    await expect(page.getByRole('button', { name: 'Prepare payment' })).toBeVisible();
    const file = page.locator('section[aria-labelledby="seller-receipt-h"] form input[type=file]');
    const filename = 'private-receipt-account-286.json';
    await file.setInputFiles({ name: filename, mimeType: 'application/json', buffer: Buffer.from('{}') });
    expect(await file.evaluate((element: HTMLInputElement) => element.files?.[0]?.name)).toBe(filename);
    await page.getByRole('banner').getByRole('switch', { name: 'Privacy mode', exact: true }).check();
    await expectMaskedDocument(page, [filename]);
    const reveal = page.getByRole('banner').getByRole('button', { name: 'Reveal details for 30 seconds', exact: true });
    await reveal.click();
    // Masking keeps the subtree mounted, so the same wallet keeps its selection.
    expect(await file.evaluate((element: HTMLInputElement) => element.files?.[0]?.name)).toBe(filename);
    await page.evaluate(() => { (window as unknown as { __e2eWallet: WalletControls }).__e2eWallet.changeAccount(); });
    await expect(reveal).toBeVisible();
    await reveal.click();
    await expect(file).toHaveValue('');
    expect(await file.evaluate((element: HTMLInputElement) => element.files?.length)).toBe(0);
    await expectMaskedDocument(page, [filename]);
    expect(state.sendCalls ?? 0).toBe(0);
  });

  test('refuses when the wallet mutates the transaction', async ({ page, context }) => {
    const state: { sent?: SentTx } = {};
    await mockNetwork(context, state);
    await injectWallet(page, state);
    await configureRpc(page);
    await page.goto('/');
    await generateKeys(page);
    const link = await createInvoice(page);
    await openFresh(page, link);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: /Connect E2E Wallet/ }).click();
    await page.getByRole('button', { name: 'Prepare payment' }).click();
    await expect(page.getByRole('heading', { name: 'Final check before your wallet' })).toBeVisible();
    await page.evaluate(() => {
      (window as unknown as { __mutate: boolean }).__mutate = true;
    });
    await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
    await expect(page.getByRole('alert')).toContainText('differs from the preview (call data)');
    await expect(page.getByRole('heading', { name: 'Submitted' })).toHaveCount(0);
  });

  test('scans in a real Web Worker under the CSP, finds my payment, verifies it, signs a receipt only on consent, and stores tags only as ciphertext', async ({
    page,
    context,
  }) => {
    // This composed Worker/reconciliation/receipt journey also audits its actual rendered states.
    test.setTimeout(180_000);
    const state: Parameters<typeof mockNetwork>[1] = {};
    const net = await mockNetwork(context, state);
    const workers: string[] = [];
    page.on('worker', (w) => workers.push(w.url()));
    const cspConsole: string[] = [];
    page.on('console', (m) => {
      if (/content security policy/i.test(m.text())) cspConsole.push(m.text());
    });
    await page.addInitScript(() => {
      const w = window as unknown as { __csp: string[] };
      w.__csp = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        w.__csp.push(`${e.violatedDirective}|${e.blockedURI}`);
      });
    });
    const offOrigin: string[] = [];
    page.on('request', (r) => {
      const o = new URL(r.url()).origin;
      if (o !== ORIGIN && o !== RPC && r.url().startsWith('http')) offOrigin.push(r.url());
    });
    await configureRpc(page);
    await page.goto('/');
    const meta = await generateKeys(page);
    // Capture the seller key before scanning/signing, independently of the resulting receipt.
    const sellerSigner = ((await page.locator('code', { hasText: /^0[23][0-9a-f]{64}$/ }).textContent()) ?? '').trim();
    expect(sellerSigner).toMatch(/^0[23][0-9a-f]{64}$/);
    // Create the actual invoice through the product. Payer-pays means the seller's exact net is 1 USDC.
    await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Create invoice' }).click();
    await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
    await page.getByLabel('Token', { exact: true }).selectOption('0x036cbd53842c5426634e7929541ec2318f3dcf7e');
    await page.getByLabel('Token amount', { exact: true }).fill('1');
    await page.getByLabel('Who pays the 0.25 % checkout fee').selectOption('payer_pays');
    await page.getByLabel('Item 1 description').fill('Receipt-bound authored fixture');
    await page.getByLabel('Item 1 unit price').fill('1.00');
    const registerInvoice = page.getByRole('checkbox', { name: 'Register this invoice in my encrypted reconciliation vault for automatic local matching', exact: true });
    await expect(registerInvoice).not.toBeChecked();
    await registerInvoice.check();
    await page.getByRole('button', { name: 'Create invoice link' }).click();
    await expect(page.getByText('Invoice registered in your encrypted reconciliation vault for local matching.', { exact: true })).toBeVisible();
    const actualInvoiceLink = await page.getByRole('textbox', { name: 'Link', exact: true }).inputValue();
    const actualInvoice = await parseFragment(new URL(actualInvoiceLink).hash);
    expect(actualInvoice.verification.signatureValid).toBe(true);
    const registeredInvoiceDigest = `0x${bytesToHex(calculateInvoiceDigest(actualInvoice.invoice))}`;
    await auditAccessibility(page, 'flow-signed-invoice-created-and-registered');
    // Fix the canonical payment header time inside this signed invoice's window. The scan wall clock is not evidence.
    state.blockTimestamp = actualInvoice.invoice.quote.timestamp;
    // Full canonical evidence, derived on the Node side from public data only (same shape as Scan.test.tsx).
    const { mine, parsed, txHash } = stageVerifiedErc20Payment(state, meta);

    await page
      .getByRole('navigation', { name: 'Main' })
      .getByRole('button', { name: 'Scan and receive' })
      .click();
    await page.getByLabel('Chain').selectOption({ label: 'Base Sepolia' });
    await page.getByLabel('Start block').fill('0');
    await page.getByRole('button', { name: 'Start scan' }).click();
    await expect(page.getByRole('heading', { name: 'Payments found' })).toBeVisible();
    await expect(page.getByText(mine.stealthAddress).first()).toBeVisible();
    await expect(page.getByText(/Finished\. 1 announcements checked, 1 payments found\./)).toBeVisible();
    expect(workers.some((u) => u.startsWith(`${ORIGIN}/assets/scanner.worker-`))).toBe(true);
    expect(offOrigin).toEqual([]);
    expect(net.requests.length).toBeGreaterThan(0);
    await auditAccessibility(page, 'flow-worker-scan-verified-payment');

    // The actual registered invoice is only proposed, never silently confirmed or promoted to payment proof.
    const ledger = page.getByRole('region', { name: 'Local payment reconciliation', exact: true });
    await ledger.getByRole('button', { name: 'Unlock encrypted reconciliation vault', exact: true }).click();
    const proposal = ledger.getByText(/Exact local match proposed:/);
    await expect(proposal).toContainText(registeredInvoiceDigest);
    await expect(ledger.getByText('No records saved.', { exact: true })).toBeVisible();
    await expect(ledger.getByText('Verified on-time transfer — invoice link pending.', { exact: true })).toBeVisible();
    await expect(ledger.getByText('Linked to a verified observation.', { exact: true })).toHaveCount(0);
    await auditAccessibility(page, 'flow-reconciliation-match-proposed');
    await ledger.getByRole('button', { name: 'Confirm proposed invoice match', exact: true }).click();
    const linkedObservation = ledger.locator('li').filter({ hasText: 'Manual invoice link (or a local match you confirmed):' });
    await expect(linkedObservation).toHaveCount(1);
    await expect(linkedObservation).toContainText(registeredInvoiceDigest);
    await expect(linkedObservation).toContainText(txHash);
    await expect(linkedObservation).toContainText(mine.stealthAddress.toLowerCase());
    await expect(linkedObservation).toContainText('historical observation, not current payment proof');
    await expect(ledger.getByText(/Linked to a verified observation\./)).toBeVisible();
    await expect(ledger.getByRole('button', { name: 'Confirm proposed invoice match', exact: true })).toHaveCount(0);
    await auditAccessibility(page, 'flow-reconciliation-match-confirmed');
    // Reopen the real encrypted vault to prove confirmation survives beyond the transient preview state.
    await ledger.getByRole('button', { name: 'Lock reconciliation vault', exact: true }).click();
    await expect(ledger.getByRole('button', { name: 'Unlock encrypted reconciliation vault', exact: true })).toBeVisible();
    await ledger.getByRole('button', { name: 'Unlock encrypted reconciliation vault', exact: true }).click();
    await expect(linkedObservation).toContainText(registeredInvoiceDigest);
    await expect(linkedObservation).toContainText(txHash);
    await expect(ledger.getByText(/Linked to a verified observation\./)).toBeVisible();

    // The matching Transfer evidence makes this a verified payment, not a claim.
    await expect(page.getByText(/Claimed, not confirmed/)).toHaveCount(0);
    const panel = page.getByRole('region', { name: 'Seller-signed receipt' });
    await expect(panel).toBeVisible();
    if (!lean) await expect(panel).toContainText('The invoice digest is entered manually and is not matched against invoice contents.');
    // Nothing is signed without explicit consent.
    await expect(page.getByLabel('Signed receipt JSON')).toHaveCount(0);

    if (lean) {
      // Lean refuses unbound receipts: no manual-digest mode, and the sign handler itself refuses (receipt-lean.spec.ts covers this too).
      await expect(panel.getByLabel('Invoice digest (entered manually)')).toHaveCount(0);
      await panel.getByRole('button', { name: /^Sign receipt\b/ }).click();
      await expect(page.getByRole('alert').filter({ hasText: 'only signs receipts bound to a validated signed invoice' })).toBeVisible();
      await expect(page.getByLabel('Signed receipt JSON')).toHaveCount(0);
    } else {
      // Invalid manual input is refused through the UI and still creates no receipt.
      const digestInput = page.getByLabel('Invoice digest (entered manually)');
      await digestInput.fill('not-a-digest');
      await panel.getByRole('button', { name: 'Sign receipt' }).click();
      await expect(page.getByRole('alert').filter({ hasText: 'Receipt invoice digest is invalid.' })).toBeVisible();
      await expect(page.getByLabel('Signed receipt JSON')).toHaveCount(0);

      // FABLE-P4-B: the payment is already linked to registeredInvoiceDigest in the encrypted vault, so an unrelated digest is refused.
      await digestInput.fill(`0x${'b'.repeat(64)}`);
      await panel.getByRole('button', { name: 'Sign receipt' }).click();
      await expect(page.getByRole('alert').filter({ hasText: 'This payment is already linked to a different invoice in the encrypted reconciliation vault.' })).toBeVisible();
      await expect(page.getByLabel('Signed receipt JSON')).toHaveCount(0);

      // Matching the vault's confirmed invoice digest still works in manual mode as an explicitly unbound attestation.
      const invoiceDigest = registeredInvoiceDigest;
      await digestInput.fill(invoiceDigest);
      await panel.getByRole('button', { name: 'Sign receipt' }).click();
      const jsonBox = page.getByLabel('Signed receipt JSON');
      await expect(jsonBox).toBeVisible();
      const decoded: unknown = JSON.parse(await jsonBox.inputValue());
      expect(verifyReceipt(decoded)).toBe(true);
      const article = panel.locator('article.receipt-print');
      const fact = (label: string): string => `dt:text-is("${label}") + dd`;
      const uiSigner = ((await article.locator(fact('Signer public key')).textContent()) ?? '').trim();
      expect(uiSigner).toBe(sellerSigner);
      const uiTx = ((await article.locator(fact('Transaction')).textContent()) ?? '').trim();
      const uiRecipient = ((await article.locator(fact('Recipient')).textContent()) ?? '').trim();
      expect(uiTx.toLowerCase()).toBe(txHash.toLowerCase());
      expect(uiRecipient.toLowerCase()).toBe(mine.stealthAddress.toLowerCase());
      await expect(article.locator(fact('Network'))).toContainText('84532');
      await expect(article.locator(fact('Asset and amount'))).toContainText(`${parsed.netAmount.toString()} base units`);
      await expect(article.locator(fact('Invoice digest'))).toContainText('seller-supplied, not matched');
      expect(decoded).toMatchObject({
        version: 1,
        chainId: 84532,
        txHash: txHash.toLowerCase(),
        stealthAddress: mine.stealthAddress.toLowerCase(),
        asset: parsed.token.toLowerCase(),
        amountMinorUnits: parsed.netAmount.toString(),
        invoiceDigest,
        signerPublicKey: sellerSigner,
      });
      // Independent Node-side checks: correct facts are accepted, a mismatched fact and a tampered receipt are rejected.
      const binding = {
        invoiceDigest,
        chainId: 84532,
        asset: parsed.token.toLowerCase(),
        amountMinorUnits: parsed.netAmount.toString(),
        invoiceSignerPublicKey: sellerSigner,
        invoiceSignatureValid: false,
        trustedSignerPublicKey: sellerSigner,
        txHash,
        stealthAddress: mine.stealthAddress,
      };
      expect(bindReceiptToInvoice(decoded, binding).signerMatch).toBe('explicitly-trusted-key');
      expect(() => bindReceiptToInvoice(decoded, { ...binding, amountMinorUnits: (parsed.netAmount + 1n).toString() })).toThrow(/amount/);
      expect(verifyReceipt({ ...(decoded as Record<string, unknown>), amountMinorUnits: (parsed.netAmount + 1n).toString() })).toBe(false);
    }

    // Real built Worker, no off-origin surprises, no CSP violations (CSP itself unchanged).
    expect(await page.evaluate(() => (window as unknown as { __csp: string[] }).__csp)).toEqual([]);
    expect(cspConsole).toEqual([]);
    expect(offOrigin).toEqual([]);

    await page.getByRole('button', { name: 'Unlock tags' }).click();
    await page.getByLabel(/Client tag/).fill('Acme Corp secret client');
    await page.getByRole('button', { name: 'Save tag' }).click();
    await expect(page.locator('strong', { hasText: 'Acme Corp secret client' })).toBeVisible();

    const idb = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((res, rej) => {
        const r = indexedDB.open('ghostpay-tags');
        r.onsuccess = (): void => res(r.result);
        r.onerror = (): void => rej(new Error('idb'));
      });
      const all = async (name: string): Promise<unknown[]> =>
        new Promise((res) => {
          const r = db.transaction(name).objectStore(name).getAll();
          r.onsuccess = (): void => res(r.result);
        });
      const out = JSON.stringify({ records: await all('records'), meta: await all('meta') });
      db.close();
      return out;
    });
    expect(idb).toContain('"ciphertext"');
    expect(idb).not.toContain('Acme');
    expect(idb.toLowerCase()).not.toContain(mine.stealthAddress.slice(2).toLowerCase());
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain(
      'Acme',
    );

    await page.getByRole('button', { name: 'Lock tags' }).click();
    await expect(page.locator('strong', { hasText: 'Acme Corp secret client' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Unlock tags' })).toBeVisible();
    page.once('dialog', (d) => void d.accept());
    await page.getByRole('button', { name: 'Delete all tags' }).click();
    const after = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((res) => {
        const r = indexedDB.open('ghostpay-tags');
        r.onsuccess = (): void => res(r.result);
      });
      const n = await new Promise<number>((res) => {
        const r = db.transaction('records').objectStore('records').count();
        r.onsuccess = (): void => res(r.result);
      });
      db.close();
      return n;
    });
    expect(after).toBe(0);

    // The old manual attestation above remains explicitly unbound. Now exercise actual product invoice binding.
    await panel.getByLabel('Signed invoice link or fragment').fill(actualInvoiceLink);
    await panel.getByLabel('I consent to opening this invoice locally to bind the receipt.').check();
    await panel.getByRole('button', { name: 'Validate invoice for receipt' }).click();
    await expect(panel.getByText(/Validated invoice matches this scan/)).toBeVisible();
    await expect(panel.getByRole('button', { name: /^Sign receipt\b/ })).toBeDisabled();
    await expect(page.getByLabel('Signed receipt JSON')).toHaveCount(0);
    await auditAccessibility(page, 'flow-bound-receipt-awaiting-signing-consent');
    await panel.getByLabel('I consent to signing these invoice and payment facts.').check();
    await panel.getByRole('button', { name: /^Sign receipt\b/ }).click();
    const boundText = await panel.getByLabel('Signed receipt JSON').inputValue();
    const boundDecoded: unknown = JSON.parse(boundText);
    expect(verifyReceipt(boundDecoded)).toBe(true);
    expect(boundDecoded).toMatchObject({ invoiceDigest: `0x${bytesToHex(calculateInvoiceDigest(actualInvoice.invoice))}`, signerPublicKey: sellerSigner, chainId: 84532, amountMinorUnits: parsed.netAmount.toString(), stealthAddress: mine.stealthAddress.toLowerCase(), txHash: txHash.toLowerCase() });
    await expect(panel.getByText(/matched to the validated signed invoice/)).toBeVisible();
    const downloadEvent = page.waitForEvent('download');
    await panel.getByRole('button', { name: /^Download JSON\b/ }).click();
    const downloadedPath = await (await downloadEvent).path();
    if (downloadedPath === null) throw new Error('receipt download required');
    expect(readFileSync(downloadedPath, 'utf8')).toBe(boundText);
    await auditAccessibility(page, 'flow-bound-receipt-signed-and-exported');

    // Import the product-exported bytes into the actual payer view, with its own disclosure consent and invoice binding.
    await openFresh(page, actualInvoiceLink);
    await expect(page.getByText('Seller receives (net)', { exact: true })).toBeVisible();
    const receiptImport = page.getByRole('region', { name: 'Import a seller receipt', exact: true });
    const acceptedReceipt = receiptImport.getByRole('note').filter({ hasText: 'Receipt matches this invoice' });
    const upload = page.getByLabel('Signed seller receipt JSON', { exact: true });
    await upload.setInputFiles(downloadedPath);
    await page.getByRole('button', { name: 'Check receipt against this invoice' }).click();
    await expect(page.getByText(/Consent is required before opening private receipt details/)).toBeVisible();
    await expect(acceptedReceipt).toHaveCount(0);
    await auditAccessibility(page, 'flow-receipt-import-consent-required');
    await page.getByLabel('I consent to opening private receipt details on this screen.').check();
    await expect(receiptImport.getByRole('alert')).toHaveCount(0);
    const tampered = { ...(boundDecoded as Record<string, unknown>), amountMinorUnits: (parsed.netAmount + 1n).toString() };
    await upload.setInputFiles({ name: 'tampered-receipt.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(tampered)) });
    await page.getByRole('button', { name: 'Check receipt against this invoice' }).click();
    await expect(receiptImport.getByRole('alert').filter({ hasText: 'Receipt not accepted' })).toBeVisible();
    await expect(acceptedReceipt).toHaveCount(0);
    await auditAccessibility(page, 'flow-tampered-receipt-refused');
    await upload.setInputFiles(downloadedPath);
    await page.getByRole('button', { name: 'Check receipt against this invoice' }).click();
    await expect(acceptedReceipt).toBeVisible();
    await expect(page.getByText(/The signature matches the valid invoice-signing key/)).toBeVisible();
    await auditAccessibility(page, 'flow-bound-receipt-import-accepted');
    expect(await page.evaluate(() => (window as unknown as { __csp: string[] }).__csp)).toEqual([]);
    expect(cspConsole).toEqual([]);
    expect(offOrigin).toEqual([]);
  });
});

test.describe('embed SDK (popup mode only)', () => {
  // A real second origin (different port) serving a merchant page; no request interception involved.
  const MERCHANT = 'http://localhost:4999/';
  let server: Server;
  let html = '';

  test.beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(html);
    });
    await new Promise<void>((resolve) => server.listen(4999, '127.0.0.1', resolve));
  });
  test.afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test('opens the checkout popup for a same-origin link; refuses other origins', async ({
    page,
    context,
  }) => {
    await page.goto('/');
    await generateKeys(page);
    const link = await createInvoice(page);
    html = `<!doctype html><title>Shop</title><body><button id="ok" data-ghostpay data-invoice="${link}"></button><button id="evil" data-ghostpay data-invoice="https://evil.test/#gpi=v1.abc">Pay</button><script src="${ORIGIN}/ghostpay-embed-v1.js"></script></body>`;
    const shop = await context.newPage();
    await shop.goto(MERCHANT);
    await expect(shop.locator('#ok')).toHaveText('Pay with GhostPay');
    await expect(shop.locator('#evil')).toBeDisabled();
    const popupPromise = context.waitForEvent('page');
    await shop.locator('#ok').click();
    const popup = await popupPromise;
    await popup.waitForLoadState();
    await expect(popup.getByRole('heading', { level: 2, name: 'Review payment' })).toBeVisible();
    expect(await popup.evaluate(() => (window.opener as unknown) === null)).toBe(true);
  });
});
