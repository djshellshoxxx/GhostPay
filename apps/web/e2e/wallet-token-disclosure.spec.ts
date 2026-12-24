import { expect, test, type Page } from '@playwright/test';
import { FAKE_ROUTER } from '../src/test/fakeManifest';
import { configureRpc, mockNetwork, TEST_USDC } from './flowMocks';
import { createInvoice, generateKeys, openFresh } from './helpers';

const ACCOUNT = '0x5555555555555555555555555555555555555555';

interface WalletRequest {
  readonly method: string;
  readonly params?: readonly unknown[];
}

/** The EIP-6963 fixture has no key or RPC client. It can only connect and reject requests. */
async function rejectingWallet(page: Page): Promise<WalletRequest[]> {
  const requests: WalletRequest[] = [];
  await page.exposeFunction('recordTokenReview', (request: WalletRequest) => { requests.push(request); });
  await page.addInitScript((account) => {
    const { recordTokenReview } = window as unknown as { recordTokenReview: (request: WalletRequest) => Promise<void> };
    const provider = {
      on: () => undefined,
      removeListener: () => undefined,
      async request(request: WalletRequest) {
        switch (request.method) {
          case 'eth_requestAccounts':
          case 'eth_accounts':
            return [account];
          case 'eth_chainId': return '0x14a34';
          case 'net_version': return '84532';
          default:
            await recordTokenReview(request);
            throw Object.assign(new Error('Fixture wallet rejection'), { code: 4001 });
        }
      },
    };
    const info = { uuid: 'token-review', name: 'Review Wallet', icon: '', rdns: 'test.token-review' };
    window.addEventListener('eip6963:requestProvider', () => {
      window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info, provider } }));
    });
  }, ACCOUNT);
  return requests;
}

// D11d, recovered from #632. Exercise the real disclosure dialog without the auto-approval helper.
for (const method of ['eth_signTypedData_v4', 'eth_sendTransaction'] as const) {
  test('reviews the exact ' + method + ' token request before wallet rejection', async ({ page, context }) => {
    const permit = method === 'eth_signTypedData_v4';
    await mockNetwork(context, { usdcCheckout: permit ? 'permit' : 'approval' });
    await configureRpc(page);
    const requests = await rejectingWallet(page);
    await page.goto('/');
    await generateKeys(page);
    const link = await createInvoice(page, { tokenAddress: TEST_USDC });
    await openFresh(page, link);
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.getByRole('button', { name: 'Connect Review Wallet (test.token-review)', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Review wallet disclosure' });
    const proceed = dialog.getByRole('button', { name: 'Continue to wallet' });
    await expect(dialog.getByText('eth_requestAccounts', { exact: true })).toBeVisible();
    await proceed.click();
    await page.getByRole('button', { name: 'Prepare payment', exact: true }).click();
    if (!permit) await page.getByRole('button', { name: 'Approve exactly, then send payment in my wallet' }).click();

    await expect(dialog.getByText(method, { exact: true })).toBeVisible();
    await expect(dialog.getByText(ACCOUNT, { exact: true })).toBeVisible();
    await expect(dialog.getByText(new RegExp('^' + TEST_USDC + '$', 'i'))).toBeVisible();
    await expect(dialog.getByText(FAKE_ROUTER, { exact: true })).toBeVisible();
    await expect(dialog.getByText('500000', { exact: true })).toBeVisible();
    await expect(dialog.getByText(permit ? 'Permit' : 'approve', { exact: true })).toBeVisible();
    await dialog.getByText('Exact request (JSON)', { exact: true }).click();
    const preview: unknown = JSON.parse(await dialog.locator('pre').innerText());
    expect(preview).toMatchObject({ method });
    expect(requests).toEqual([]);
    await proceed.click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText(/You rejected the request in your wallet/).first()).toBeVisible();
    // Exact method and parameters, once. No approval fallback, payment or retry on rejection.
    expect(requests).toEqual([preview]);
  });
}
