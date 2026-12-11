import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type BrowserContext } from '@playwright/test';
import { ANNOUNCEMENT_TOPIC, decodePaymentCalldata } from '@ghostpay/chain-adapters';
import { keccak256, toHex, type Hex } from 'viem';
import { ANVIL_ACCOUNTS, Anvil, loadDevnet } from './devnet/chain';
import { PAGES_BASE, PagesNetwork, PagesWallet, createPagesInvoice, openSite } from './devnet/pages';
import { nav, reviewToFinalCheck, walletJournal } from './devnet/ui';
import { generateKeys, openFresh } from './helpers';
import { shownWalletDisclosures } from './walletDisclosure';

test.skip(process.env['GHOSTPAY_PAGES_OUT'] === undefined, 'Run BROWSER_DEVNET_MODE=pages scripts/beta/browser-devnet.sh');

const PRICE = 500_000_000_000_000_000n;
const scenarios = [
  { name: 'cancellation', account: ANVIL_ACCOUNTS.payer, paysInvoice: false },
  { name: 'speed-up', account: ANVIL_ACCOUNTS.reloadPayer, paysInvoice: true },
] as const;

for (const { name, account, paysInvoice } of scenarios) {
  test(`wallet history verifies a same-nonce ${name} after a payer browser restart`, async ({ playwright, baseURL, launchOptions }) => {
    if (baseURL === undefined || !baseURL.endsWith(PAGES_BASE)) throw new Error('Expected the built /GhostPay/ Pages site.');
    const devnet = loadDevnet();
    const anvil = new Anvil(devnet.rpcUrl);
    const network = new PagesNetwork(devnet, new URL(baseURL).origin);
    const wasAutomining = await anvil.call<boolean>('anvil_getAutomine');
    const initialChain = await anvil.call<string>('evm_snapshot');
    const payerProfile = mkdtempSync(join(tmpdir(), 'ghostpay-payer-replacement-'));
    const initialWallet = new PagesWallet(anvil, account);
    const recoveredWallet = new PagesWallet(anvil, account);
    let payerContext: BrowserContext | undefined;
    let replacementHash: Hex | undefined;
    const description = `Pages replacement recovery: ${name}`;

    // The expiry case in the other Pages spec advances this shared local chain. Start each browser
    // from the current chain time so the real router can evaluate the invoice and payment deadlines.
    const installNetworkAndClock = async (context: BrowserContext): Promise<void> => {
      const block = await anvil.call<{ timestamp: Hex }>('eth_getBlockByNumber', ['latest', false]);
      await context.clock.install({ time: new Date(Math.max(Date.now(), Number(BigInt(block.timestamp)) * 1000)) });
      await network.install(context);
    };
    const launchPayer = (): Promise<BrowserContext> => playwright.chromium.launchPersistentContext(payerProfile, {
      ...launchOptions, headless: true, baseURL, serviceWorkers: 'block',
    });
    const createInvoice = async (): Promise<string> => {
      const sellerBrowser = await playwright.chromium.launch({ ...launchOptions, headless: true });
      try {
        const context = await sellerBrowser.newContext({ baseURL, serviceWorkers: 'block' });
        await installNetworkAndClock(context);
        const seller = await context.newPage();
        await openSite(seller);
        await generateKeys(seller);
        return await createPagesInvoice(seller, baseURL, { description });
      } finally {
        await sellerBrowser.close();
      }
    };
    const restoreChain = async (): Promise<void> => {
      try {
        // An unsuccessful assertion can leave a transaction waiting to mine.
        const hashes = [...initialWallet.hashes, ...recoveredWallet.hashes];
        if (replacementHash !== undefined) hashes.push(replacementHash);
        for (const hash of hashes) await anvil.call('anvil_dropTransaction', [hash]);
      } finally {
        const reverted = await anvil.call<boolean>('evm_revert', [initialChain]).finally(() => anvil.automine(wasAutomining));
        expect(reverted).toBe(true);
      }
    };

    try {
      const invoice = await createInvoice();
      payerContext = await launchPayer();
      await installNetworkAndClock(payerContext);
      const payer = await payerContext.newPage();
      await initialWallet.inject(payer);
      await openFresh(payer, invoice);
      await reviewToFinalCheck(payer, devnet.router, initialWallet.name);
      expect(initialWallet.sends).toHaveLength(0);
      const nonce = await anvil.nonce(account);
      const feeBefore = await anvil.balance(devnet.feeRecipient);

      await anvil.automine(false);
      await payer.getByRole('button', { name: 'Send payment in my wallet' }).click();
      await expect.poll(() => initialWallet.hashes.length).toBe(1);
      const originalHash = initialWallet.hashes[0]!;
      await expect(payer.getByRole('status').filter({ hasText: 'Waiting for inclusion…' })).toBeVisible();
      const original = await anvil.tx(originalHash);
      if (original?.to == null) throw new Error('Expected the checkout transaction in Anvil’s mempool.');
      expect(original).toMatchObject({ from: account.toLowerCase(), to: devnet.router.toLowerCase(), blockNumber: null });
      expect(BigInt(original.nonce)).toBe(BigInt(nonce));
      expect(BigInt(original.value)).toBe(PRICE);
      const payment = decodePaymentCalldata({ to: devnet.router, value: PRICE, data: original.input as Hex }, devnet.chainId);
      const txDigest = keccak256(toHex(JSON.stringify([
        devnet.chainId, original.from.toLowerCase(), original.to.toLowerCase(), original.input.toLowerCase(), PRICE.toString(),
      ])));
      const originalAttempt = { chainId: devnet.chainId, account: account.toLowerCase(), kind: 'payment', status: 'submitted', hash: originalHash, nonce, txDigest };
      await expect.poll(() => walletJournal(payer)).toMatchObject([originalAttempt]);
      expect(await anvil.balance(payment.stealth)).toBe(0n);

      // Close the Chromium process before the original disappears. The new process must read the
      // record and the observed nonce from disk, with no synthetic journal or injected outcome.
      const fees = await anvil.call<{ gasPrice?: Hex; maxFeePerGas?: Hex }>('eth_getTransactionByHash', [originalHash]);
      await payerContext.close();
      payerContext = undefined;

      const replacementCall = paysInvoice
        ? { to: devnet.router, data: original.input, value: original.value }
        : { to: account, data: '0x', value: '0x0', gas: '0x5208' };
      const replacementFee = (BigInt(fees.maxFeePerGas ?? fees.gasPrice ?? '0x0') + 20_000_000_000n) * 2n;
      replacementHash = await anvil.call<Hex>('eth_sendTransaction', [{
        ...replacementCall, from: account, nonce: original.nonce, gasPrice: toHex(replacementFee),
      }]);
      expect(replacementHash).not.toBe(originalHash);
      await anvil.mine(1);

      const mined = await anvil.tx(replacementHash);
      const receipt = await anvil.receipt(replacementHash);
      expect(mined).toMatchObject({
        from: account.toLowerCase(), to: replacementCall.to.toLowerCase(), input: replacementCall.data,
        value: replacementCall.value, nonce: original.nonce,
      });
      expect(receipt).toMatchObject({ status: '0x1' });
      expect(mined?.blockNumber).toBe(receipt?.blockNumber);
      expect(await anvil.receipt(originalHash)).toBeNull();
      expect(await anvil.nonce(account)).toBe(nonce + 1);
      const announcements = receipt?.logs.filter((log) =>
        log.address.toLowerCase() === devnet.announcer.toLowerCase() && log.topics[0]?.toLowerCase() === ANNOUNCEMENT_TOPIC.toLowerCase());
      const feePaid = paysInvoice ? PRICE * BigInt(devnet.feeBps) / 10_000n : 0n;
      const received = paysInvoice ? PRICE - feePaid : 0n;
      expect(announcements).toHaveLength(paysInvoice ? 1 : 0);
      expect(await anvil.balance(payment.stealth)).toBe(received);
      expect(await anvil.balance(devnet.feeRecipient)).toBe(feeBefore + feePaid);

      payerContext = await launchPayer();
      await installNetworkAndClock(payerContext);
      const recovered = await payerContext.newPage();
      await recoveredWallet.inject(recovered);
      await openSite(recovered);
      await nav(recovered).getByRole('button', { name: 'Pay', exact: true }).click();
      const history = recovered.getByRole('region', { name: 'Wallet attempt journal' });
      await expect(history).toContainText('Connect the relevant wallet account and chain');
      await expect(history).not.toContainText(originalHash);
      await expect(history).not.toContainText(replacementHash);
      await expect.poll(() => walletJournal(recovered)).toMatchObject([originalAttempt]);
      const recoveryReadsStart = network.calls.length;
      await history.getByLabel('Network for wallet history').selectOption(String(devnet.chainId));
      await history.getByRole('button', { name: 'Find wallet for history' }).click();
      await history.getByRole('button', { name: `Connect ${recoveredWallet.name}`, exact: true }).click();
      await expect.poll(() => shownWalletDisclosures(recovered)).toEqual(['eth_requestAccounts']);
      const row = history.getByRole('listitem').filter({ hasText: originalHash });
      await expect(row).toBeVisible();
      await expect(row).not.toContainText(replacementHash);
      const connectionReads = network.calls.slice(recoveryReadsStart);
      expect(connectionReads.filter(({ method }) =>
        method === 'eth_getTransactionByHash' || method === 'eth_getTransactionReceipt')).toEqual([]);

      await row.getByRole('button', { name: 'Check status on my RPC' }).click();
      const status = row.getByRole('status');
      await expect(status).toHaveText(/^(?:This transaction is not visible, but the account has already used its nonce|Outcome unknown\.)/);
      await expect(status).not.toContainText(/confirmed execution|included in a canonical block/i);
      await expect.poll(() => walletJournal(recovered)).toMatchObject([originalAttempt]);
      await row.getByText('Link a replacement transaction', { exact: true }).click();
      await row.getByLabel('Replacement transaction hash').fill(replacementHash);
      await row.getByRole('button', { name: 'Verify and link' }).click();
      await expect(status).toContainText(paysInvoice
        ? 'Linked replacement transaction.'
        : 'The original action did not run in this transaction');
      await expect(status).toContainText('Included in a canonical block');
      await expect(status).not.toContainText(replacementHash);
      await expect(row.getByText(replacementHash, { exact: true })).toBeVisible();
      const linkedAttempt = { ...originalAttempt, replacements: [replacementHash] };
      await expect.poll(() => walletJournal(recovered)).toMatchObject([linkedAttempt]);

      // The manual check and link must limit transaction and nonce lookups to this evidence.
      const recoveryReads = network.calls.slice(recoveryReadsStart);
      const txReads = recoveryReads.filter(({ method }) => method === 'eth_getTransactionByHash' || method === 'eth_getTransactionReceipt');
      expect(new Set(txReads.map(({ params }) => params[0]))).toEqual(new Set([originalHash, replacementHash]));
      const nonceReads = recoveryReads.filter(({ method }) => method === 'eth_getTransactionCount');
      expect(nonceReads.length).toBeGreaterThan(0);
      for (const { params } of nonceReads) expect(params).toEqual([account.toLowerCase(), 'latest']);
      expect(recoveryReads.map(({ method }) => method)).not.toContain('eth_getLogs');
      expect(JSON.stringify(recoveryReads)).not.toContain(description);

      await openFresh(recovered, invoice);
      await reviewToFinalCheck(recovered, devnet.router, recoveredWallet.name);
      await recovered.getByRole('button', { name: 'Send payment in my wallet' }).click();
      await expect(recovered.getByText('A previous wallet attempt for this action already exists in this browser profile.', { exact: false })).toBeVisible();
      expect(initialWallet.sends).toHaveLength(1);
      expect(recoveredWallet.requests).not.toContain('eth_sendTransaction');
      expect(network.methods).not.toContain('eth_sendTransaction');
      expect(network.methods).not.toContain('eth_sendRawTransaction');
      await expect.poll(() => walletJournal(recovered)).toMatchObject([linkedAttempt]);
      expect(await anvil.nonce(account)).toBe(nonce + 1);
      const pendingNonce = await anvil.call<Hex>('eth_getTransactionCount', [account, 'pending']);
      expect(BigInt(pendingNonce)).toBe(BigInt(nonce + 1));
      expect(await anvil.balance(payment.stealth)).toBe(received);
      expect(await anvil.balance(devnet.feeRecipient)).toBe(feeBefore + feePaid);
      network.expectClean();
    } finally {
      try {
        await payerContext?.close();
      } finally {
        await restoreChain().finally(() => rmSync(payerProfile, { recursive: true, force: true }));
      }
    }
  });
}
