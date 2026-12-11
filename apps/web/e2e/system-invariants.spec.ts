/**
 * Native browser qualification tests for GP-SYSTEM-INVARIANTS-A.
 *
 * Evidence class: NATIVE_BROWSER (real Chromium engine, real IndexedDB,
 * real Web Locks, real localStorage + StorageEvent, real file download/import,
 * mocked JSON-RPC and injected EIP-6963 wallet). Distinct from real-Anvil
 * local-contract evidence (which runs via scripts/beta/browser-devnet.sh).
 */

import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { configureRpc, mockNetwork, type SentTx } from './flowMocks';
import { acknowledgeBackupWaiver, createInvoice, generateKeys, openFresh, ORIGIN } from './helpers';
import { approveWalletDisclosures } from './walletDisclosure';

test.setTimeout(120_000);

interface WalletHarnessState {
  sent?: SentTx;
  sendCalls: number;
}

async function installEip6963Wallet(
  page: Page,
  state: WalletHarnessState,
  opts: { readonly autoApproveDisclosure?: boolean } = {},
): Promise<void> {
  if (opts.autoApproveDisclosure !== false) {
    await approveWalletDisclosures(page);
  }
  await page.exposeFunction('__sysInvRecordTx', (tx: SentTx) => {
    state.sent = tx;
    state.sendCalls += 1;
  });
  await page.addInitScript(() => {
    let account = '0x5555555555555555555555555555555555555555';
    const listeners = new Map<string, Set<() => void>>();
    const w = window as unknown as {
      __sysInvRecordTx: (tx: unknown) => Promise<void>;
      __sysInvChangeAccount: () => void;
    };
    w.__sysInvChangeAccount = () => {
      account = '0x6666666666666666666666666666666666666666';
      for (const fn of listeners.get('accountsChanged') ?? []) fn();
    };
    const provider = {
      on: (event: string, listener: () => void): void => {
        const set = listeners.get(event) ?? new Set<() => void>();
        set.add(listener);
        listeners.set(event, set);
      },
      removeListener: (event: string, listener: () => void): void => {
        listeners.get(event)?.delete(listener);
      },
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
            await w.__sysInvRecordTx(tx);
            return `0x${'9'.repeat(64)}`;
          }
          default:
            throw new Error(`Unsupported wallet method: ${method}`);
        }
      },
    };
    window.addEventListener('eip6963:requestProvider', () => {
      window.dispatchEvent(
        new CustomEvent('eip6963:announceProvider', {
          detail: {
            info: { uuid: 'sysinv-wallet', name: 'SysInv Wallet', icon: '', rdns: 'test.sysinv' },
            provider,
          },
        }),
      );
    });
  });
}

test('B1. actual IndexedDB vault survives browser reload and rejects wrong passphrase', async ({ page }) => {
  const pass = 'cedar falcon river lantern velvet';
  await page.goto('/');
  const metaAddress = await generateKeys(page);

  await page.getByLabel('New vault passphrase (14+ characters)').fill(pass);
  await page.getByLabel('Repeat vault passphrase').fill(pass);
  await page.getByRole('button', { name: 'Save encrypted vault in this browser' }).click();
  await expect(
    page.locator('main').getByText('Encrypted seller vault saved in this browser. The passphrase was cleared.', { exact: true }),
  ).toBeVisible({ timeout: 30_000 });

  await page.getByRole('button', { name: 'Wipe keys from memory' }).click();
  await page.reload();
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Seller keys' }).click();

  await page.getByLabel('Vault passphrase').fill('wrong passphrase for vault');
  await page.getByRole('button', { name: 'Unlock saved vault' }).click();
  await expect(page.getByRole('alert')).toBeVisible({ timeout: 30_000 });

  await page.getByLabel('Vault passphrase').fill(pass);
  await page.getByRole('button', { name: 'Unlock saved vault' }).click();
  await acknowledgeBackupWaiver(page);
  await expect(page.getByText(metaAddress, { exact: true })).toBeVisible({ timeout: 30_000 });
});

test('B2. real keystore download and fresh-profile import recovery roundtrip', async ({ browser }) => {
  const pass = 'meadow copper starlight quiet amber';
  const ctx1 = await browser.newContext({ baseURL: ORIGIN, serviceWorkers: 'block', acceptDownloads: true });
  try {
    const page1 = await ctx1.newPage();
    await page1.goto('/');
    const metaAddress = await generateKeys(page1);

    const section = page1.locator('section[aria-labelledby="keys-h"]');
    await section.getByLabel('Passphrase (at least 14 characters)', { exact: true }).fill(pass);
    await section.getByLabel('Repeat passphrase', { exact: true }).fill(pass);
    const dlPromise = page1.waitForEvent('download', { timeout: 60_000 });
    await section.getByRole('button', { name: 'Download encrypted keystore' }).click();
    const dl = await dlPromise;
    expect(dl.suggestedFilename()).toBe('ghostpay-keystore.json');
    const savedPath = await dl.path();
    const keystoreText = readFileSync(savedPath, 'utf8');

    // Recover in a brand-new isolated browser profile (simulated browser restart / fresh device)
    const ctx2 = await browser.newContext({ baseURL: ORIGIN, serviceWorkers: 'block' });
    try {
      const page2 = await ctx2.newPage();
      await page2.goto('/');
      await page2.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Seller keys' }).click();
      const s2 = page2.locator('section[aria-labelledby="keys-h"]');
      const fileInput = s2.getByLabel('Keystore file', { exact: true });
      if (!(await fileInput.isVisible())) await s2.getByText('Import an encrypted keystore', { exact: true }).click();
      await fileInput.setInputFiles({
        name: 'ghostpay-keystore.json',
        mimeType: 'application/json',
        buffer: Buffer.from(keystoreText, 'utf8'),
      });
      await s2.getByLabel('Passphrase', { exact: true }).fill(pass);
      await s2.getByRole('button', { name: 'Decrypt and load' }).click();
      await expect(page2.getByText(metaAddress, { exact: true })).toBeVisible({ timeout: 30_000 });
    } finally {
      await ctx2.close();
    }
  } finally {
    await ctx1.close();
  }
});

test('B3. native 2-tab cross-tab durable payment attempt coordination blocks duplicate payment and survives reload', async ({ context }) => {
  const netState: { sent?: SentTx } = {};
  const walletState: WalletHarnessState = { sendCalls: 0 };
  await mockNetwork(context, netState);

  const tab1 = await context.newPage();
  const tab2 = await context.newPage();
  await installEip6963Wallet(tab1, walletState);
  await installEip6963Wallet(tab2, walletState);

  await tab1.goto('/');
  await generateKeys(tab1);
  const link = await createInvoice(tab1, { tokenAddress: 'native' });
  await configureRpc(tab1);
  await configureRpc(tab2);

  // Tab 1 pays the invoice
  await openFresh(tab1, link);
  await tab1.getByRole('button', { name: 'Continue' }).click();
  await tab1.getByRole('button', { name: /Connect SysInv Wallet/ }).click();
  await tab1.getByRole('button', { name: 'Prepare payment' }).click();
  await expect(tab1.getByRole('heading', { name: 'Final check before your wallet' })).toBeVisible({ timeout: 20_000 });
  await tab1.getByRole('button', { name: 'Send payment in my wallet' }).click();
  await expect.poll(() => walletState.sendCalls, { timeout: 20_000 }).toBe(1);
  if (walletState.sent !== undefined) {
    netState.sent = walletState.sent;
  }

  // Verify durable attempt exists in real localStorage
  await expect
    .poll(() => tab1.evaluate(() => localStorage.getItem('ghostpay.wallet-attempts.v1')), { timeout: 15_000 })
    .toContain(`0x${'9'.repeat(64)}`);

  // Tab 2 opens the EXACT same invoice link in the same origin (shares real IDB, localStorage, Web Locks)
  await openFresh(tab2, link);
  await tab2.getByRole('button', { name: 'Continue' }).click();
  await tab2.getByRole('button', { name: /Connect SysInv Wallet/ }).click();
  await tab2.getByRole('button', { name: 'Prepare payment' }).click();
  await expect(tab2.getByRole('heading', { name: 'Final check before your wallet' })).toBeVisible({ timeout: 20_000 });
  await tab2.getByRole('button', { name: 'Send payment in my wallet' }).click();
  // Tab 2 must NOT invoke eth_sendTransaction a second time
  await expect(tab2.getByRole('alert').filter({ hasText: /previous wallet attempt/i }).first()).toBeVisible({ timeout: 15_000 });
  expect(walletState.sendCalls).toBe(1);

  // Reload Tab 2 and verify durable record still survives
  await tab2.reload();
  const mirrorAfterReload = await tab2.evaluate(() => localStorage.getItem('ghostpay.wallet-attempts.v1'));
  expect(mirrorAfterReload).toContain(`0x${'9'.repeat(64)}`);
});

test('B4. wallet disclosure rejection cancels payment before any wallet broadcast', async ({ context }) => {
  const netState: { sent?: SentTx } = {};
  const walletState: WalletHarnessState = { sendCalls: 0 };
  await mockNetwork(context, netState);

  const page = await context.newPage();
  await installEip6963Wallet(page, walletState, { autoApproveDisclosure: false });

  await page.goto('/');
  await generateKeys(page);
  const link = await createInvoice(page, { tokenAddress: 'native' });
  await configureRpc(page);
  await openFresh(page, link);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: /Connect SysInv Wallet/ }).click();

  // Approve connect disclosure manually
  const dialog = page.locator('.wallet-disclosure-dialog');
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await dialog.locator('.wallet-disclosure-actions .btn.primary').click();
  await expect(dialog).toBeHidden({ timeout: 10_000 });

  // Prepare and initiate payment, then CANCEL the real send-transaction disclosure dialog
  await page.getByRole('button', { name: 'Prepare payment' }).click();
  await expect(page.getByRole('heading', { name: 'Final check before your wallet' })).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  const cancelBtn = dialog.locator('.wallet-disclosure-actions button').filter({ hasNot: page.locator('.primary') }).first();
  await cancelBtn.click();

  await expect(dialog).toBeHidden({ timeout: 10_000 });
  expect(walletState.sendCalls).toBe(0);
});
