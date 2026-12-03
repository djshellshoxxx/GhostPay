import { expect, test } from '@playwright/test';
import { configureRpc, mockNetwork } from './flowMocks';
import { createInvoice, generateKeys, openFresh } from './helpers';

// A control tip must close before the wallet-disclosure review does: the first Escape dismisses a visible tip and
// leaves the review open; only an Escape with no tip showing cancels the review (and nothing reaches the wallet).
test('Escape closes a visible control tip before it cancels the wallet disclosure review', async ({ page, context }) => {
  await mockNetwork(context, {});
  await page.addInitScript(() => {
    const w = window as unknown as { __walletCalls: string[] };
    w.__walletCalls = [];
    const provider = {
      on: (): void => undefined,
      removeListener: (): void => undefined,
      request: ({ method }: { method: string }): Promise<unknown> => {
        w.__walletCalls.push(method);
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return Promise.resolve(['0x5555555555555555555555555555555555555555']);
        if (method === 'eth_chainId') return Promise.resolve('0x14a34');
        if (method === 'net_version') return Promise.resolve('84532');
        return Promise.reject(new Error(`unsupported ${method}`));
      },
    };
    window.addEventListener('eip6963:requestProvider', () => {
      window.dispatchEvent(new CustomEvent('eip6963:announceProvider', {
        detail: { info: { uuid: 'e2e-wallet', name: 'E2E Wallet', icon: '', rdns: 'test.e2e' }, provider },
      }));
    });
  });
  await configureRpc(page);
  await page.goto('/');
  await generateKeys(page);
  const link = await createInvoice(page);
  await openFresh(page, link);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: /Connect E2E Wallet/ }).click();
  const dialog = page.locator('.wallet-disclosure-dialog');
  await expect(dialog).toBeVisible();
  const calls = (): Promise<string[]> => page.evaluate(() => (window as unknown as { __walletCalls: string[] }).__walletCalls);
  const bubble = page.locator('.control-tip-bubble');

  // Keyboard navigation inside the dialog explains the focused control.
  await dialog.getByRole('button').first().focus();
  await page.keyboard.press('Tab');
  await expect(bubble).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(bubble).toBeHidden();
  await expect(dialog).toBeVisible();
  expect(await calls()).not.toContain('eth_requestAccounts');

  // With no tip showing, Escape still cancels the review without any wallet request.
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  expect(await calls()).not.toContain('eth_requestAccounts');
});
