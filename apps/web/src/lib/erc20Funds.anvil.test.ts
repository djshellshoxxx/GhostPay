import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Address, Hex } from '@ghostpay/chain-adapters';
import { stubJournalWindow } from '../test/locks';
import { readAttempts } from './duplicateAttemptJournal';
import { AnvilWallet, erc20AnvilAvailable, erc20AnvilRequired, startLocalChain, type LocalChain } from './erc20Anvil.testutil';
import { approveIfNeeded, approveRouter, newSeller, noStatus, payerSetup, prepareAndSend, signedInvoice, type PayerSetup } from './erc20Flow.testutil';
import { grantApproval, planApproval, preparePayment, revokeApproval, sendPayment } from './payExec';
import { FUNDS_ERROR_KEYS } from './payFunds';
import { clearSession } from './session';

// GP-1230-S7-FUNDS on a real local chain: the affordability check reads the payer's real balances, allowance, gas price
// and gas estimates from anvil through the verified RPC. A proven shortfall refuses before the wallet is asked: the
// payer's nonce does not move, no allowance appears and no payment attempt is journaled. Synthetic keys only.
it('needs anvil and the compiled contracts when REQUIRE_ANVIL=1', () => {
  if (erc20AnvilRequired) expect(erc20AnvilAvailable, 'REQUIRE_ANVIL=1 needs anvil and packages/contracts/out (run forge build)').toBe(true);
});

const refusal = (key: string): { translation: { key: string } } => ({ translation: { key } });

describe.skipIf(!erc20AnvilAvailable)('payer affordability checks on a real local chain', () => {
  let local: LocalChain;
  let durable: Map<string, string>;
  const store = { getItem: (k: string): string | null => durable.get(k) ?? null, setItem: (k: string, v: string): void => { durable.set(k, v); }, removeItem: (k: string): void => { durable.delete(k); } };
  // A fresh synthetic key per case, so no case inherits another's nonce, balance or allowance.
  let keyByte = 0xc0;
  let lastKey: Hex = '0x';
  const freshKey = (): Hex => { keyByte += 1; lastKey = `0x${keyByte.toString(16).repeat(32)}`; return lastKey; };

  beforeAll(async () => { local = await startLocalChain(); }, 120_000);
  afterAll(() => { local?.stop(); });
  beforeEach(() => { durable = new Map(); stubJournalWindow(vi.stubGlobal, store); newSeller(); });
  afterEach(() => { clearSession(); vi.unstubAllGlobals(); });

  const allowance = async (owner: Address): Promise<bigint> => {
    const word = (a: string): string => a.slice(2).toLowerCase().padStart(64, '0');
    const data = `0xdd62ed3e${word(owner)}${word(local.router)}`;
    return BigInt(await local.raw('eth_call', [{ to: local.usdc, data }, 'latest']) as string);
  };
  const paymentAttempts = (): number => readAttempts(store).filter((a) => a.kind === 'payment').length;
  const prepare = (setup: PayerSetup): ReturnType<typeof preparePayment> => preparePayment(setup.session, setup.ctx, { usePermit: false }, setup.rt, noStatus);

  /** A payer with exactly `wei` native coin and `tokens` USDC base units, on a fresh key. */
  async function payer(wei: bigint, tokens: bigint): Promise<AnvilWallet> {
    const wallet = new AnvilWallet(local, freshKey());
    await local.setBalance(wallet.account, wei);
    if (tokens > 0n) await local.mint(local.usdc, wallet.account, tokens);
    return wallet;
  }

  it('anvil prices gas: the lower bound is not trivially zero on this chain', async () => {
    expect(BigInt(await local.raw('eth_gasPrice') as string)).toBeGreaterThan(0n);
  });

  it('token short by one base unit: prepare and approval are refused before any wallet request, no allowance, nonce unchanged', async () => {
    const parsed = await signedInvoice(local);
    const probe = await payerSetup(local, parsed, await payer(10n ** 18n, 0n));
    const gross = probe.ctx.request.grossAmount;
    const wallet = await payer(10n ** 18n, gross - 1n);
    const setup = await payerSetup(local, parsed, wallet);
    const nonce = await local.nonce(wallet.account, 'pending');

    await expect(prepare(setup)).rejects.toMatchObject(refusal(FUNDS_ERROR_KEYS.token));
    await expect(approveIfNeeded(setup)).rejects.toMatchObject(refusal(FUNDS_ERROR_KEYS.token));

    expect(wallet.sendCount).toBe(0);
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction' || c.method === 'eth_signTypedData_v4')).toEqual([]);
    expect(await local.nonce(wallet.account, 'pending')).toBe(nonce);
    expect(await allowance(wallet.account)).toBe(0n);
    expect(await local.balanceOf(local.usdc, wallet.account)).toBe(gross - 1n);
    expect(paymentAttempts()).toBe(0);
  });

  it('token held but native coin below approval plus payment fees: refused as a gas shortfall, nonce unchanged', async () => {
    const parsed = await signedInvoice(local);
    const probe = await payerSetup(local, parsed, await payer(10n ** 18n, 0n));
    const gross = probe.ctx.request.grossAmount;
    const wallet = await payer(1_000n, gross);
    const setup = await payerSetup(local, parsed, wallet);
    const nonce = await local.nonce(wallet.account, 'pending');

    await expect(prepare(setup)).rejects.toMatchObject(refusal(FUNDS_ERROR_KEYS.gas));
    await expect(approveIfNeeded(setup)).rejects.toMatchObject(refusal(FUNDS_ERROR_KEYS.gas));

    expect(wallet.sendCount).toBe(0);
    expect(await local.nonce(wallet.account, 'pending')).toBe(nonce);
    expect(await allowance(wallet.account)).toBe(0n);
    expect(await local.ethBalance(wallet.account)).toBe(1_000n);
    expect(paymentAttempts()).toBe(0);
  });

  it('exactly the gross in tokens and enough native coin: approve and pay succeed with exactly two transactions', async () => {
    const parsed = await signedInvoice(local);
    const probe = await payerSetup(local, parsed, await payer(10n ** 18n, 0n));
    const gross = probe.ctx.request.grossAmount;
    const wallet = await payer(10n ** 18n, gross);
    const setup = await payerSetup(local, parsed, wallet);
    const nonce = await local.nonce(wallet.account);

    expect(await approveIfNeeded(setup)).toBe(true);
    const { result } = await prepareAndSend(setup);

    expect(result.receipt?.status).toBe('success');
    expect(wallet.sendCount).toBe(2);
    expect(await local.nonce(wallet.account)).toBe(nonce + 2);
    expect(await local.balanceOf(local.usdc, wallet.account)).toBe(0n);
    expect(paymentAttempts()).toBe(1);
  });

  it('partial allowance, tokens short: prepare still resolves (so Revoke is offered), approval refused before any send, revoke works', async () => {
    const parsed = await signedInvoice(local);
    const probe = await payerSetup(local, parsed, await payer(10n ** 18n, 0n));
    const gross = probe.ctx.request.grossAmount;
    const wallet = await payer(10n ** 18n, gross - 1n);
    await approveRouter(local, lastKey, local.usdc, gross / 2n);
    expect(await allowance(wallet.account)).toBe(gross / 2n);
    const setup = await payerSetup(local, parsed, wallet);
    const token = setup.ctx.review.token!.address as Address;
    const nonce = await local.nonce(wallet.account, 'pending');

    // B1: an existing allowance skips the Prepare funds check, so the preview can still offer to revoke it.
    await expect(prepare(setup)).resolves.toBeDefined();
    const partial = await planApproval(setup.ctx, setup.session, token, setup.rt);
    expect(partial).toMatchObject({ have: gross / 2n, required: true });
    await expect(grantApproval(setup.session, setup.ctx, partial, setup.rt, noStatus)).rejects.toMatchObject(refusal('pay.error.reviewChanged'));
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toEqual([]);
    expect(await local.nonce(wallet.account, 'pending')).toBe(nonce);

    // The revocation needs only gas: it is sent once and verified on chain.
    const generation = await revokeApproval(setup.session, setup.ctx, partial, setup.rt, noStatus);
    expect(wallet.sendCount).toBe(1);
    expect(await allowance(wallet.account)).toBe(0n);
    expect(await local.nonce(wallet.account, 'pending')).toBe(nonce + 1);

    // The fresh exact approval the revoke makes necessary is refused for the token shortfall, before the wallet is asked.
    const fresh = { ...(await planApproval(setup.ctx, setup.session, token, setup.rt)), generation };
    await expect(grantApproval(setup.session, setup.ctx, fresh, setup.rt, noStatus)).rejects.toMatchObject(refusal(FUNDS_ERROR_KEYS.token));
    expect(wallet.sendCount).toBe(1);
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);
    expect(await local.nonce(wallet.account, 'pending')).toBe(nonce + 1);
    expect(await allowance(wallet.account)).toBe(0n);
    expect(await local.balanceOf(local.usdc, wallet.account)).toBe(gross - 1n);
    expect(paymentAttempts()).toBe(0);
  });

  describe('native payment', () => {
    it('balance below the amount: refused as a native shortfall before the wallet is asked', async () => {
      const parsed = await signedInvoice(local, { token: 'native', tokenAmount: '0.5' });
      const probe = await payerSetup(local, parsed, await payer(10n ** 18n, 0n));
      const gross = probe.ctx.request.grossAmount;
      const wallet = await payer(gross / 2n, 0n);
      const setup = await payerSetup(local, parsed, wallet);
      const nonce = await local.nonce(wallet.account, 'pending');

      await expect(prepare(setup)).rejects.toMatchObject(refusal(FUNDS_ERROR_KEYS.native));

      expect(wallet.sendCount).toBe(0);
      expect(await local.nonce(wallet.account, 'pending')).toBe(nonce);
      expect(await local.ethBalance(wallet.account)).toBe(gross / 2n);
      expect(paymentAttempts()).toBe(0);
    });

    it('balance exactly the amount, nothing for the fee: refused as an estimated shortfall', async () => {
      const parsed = await signedInvoice(local, { token: 'native', tokenAmount: '0.5' });
      const probe = await payerSetup(local, parsed, await payer(10n ** 18n, 0n));
      const gross = probe.ctx.request.grossAmount;
      const wallet = await payer(gross, 0n);
      const setup = await payerSetup(local, parsed, wallet);
      const nonce = await local.nonce(wallet.account, 'pending');

      await expect(prepare(setup)).rejects.toMatchObject(refusal(FUNDS_ERROR_KEYS.estimated));

      expect(wallet.sendCount).toBe(0);
      expect(await local.nonce(wallet.account, 'pending')).toBe(nonce);
      expect(paymentAttempts()).toBe(0);
    });
  });

  it('interrupted: approval mined, then native coin drained before the payment: refused, nothing sent, no payment attempt; a refunded retry pays once', async () => {
    const parsed = await signedInvoice(local);
    const probe = await payerSetup(local, parsed, await payer(10n ** 18n, 0n));
    const gross = probe.ctx.request.grossAmount;
    const wallet = await payer(10n ** 18n, gross);
    const setup = await payerSetup(local, parsed, wallet);

    expect(await approveIfNeeded(setup)).toBe(true);
    expect(await allowance(wallet.account)).toBe(gross);
    const built = await prepare(setup);
    const sendsAfterApproval = wallet.sendCount;
    const nonceAfterApproval = await local.nonce(wallet.account, 'pending');

    await local.setBalance(wallet.account, 0n);
    await expect(sendPayment(setup.session, setup.ctx, built, setup.rt, noStatus)).rejects.toMatchObject(refusal(FUNDS_ERROR_KEYS.gas));

    expect(wallet.sendCount).toBe(sendsAfterApproval);
    expect(await local.nonce(wallet.account, 'pending')).toBe(nonceAfterApproval);
    expect(await local.balanceOf(local.usdc, wallet.account)).toBe(gross);
    expect(paymentAttempts()).toBe(0);

    // The refusal left no lock or attempt behind: once funded again the same prepared payment goes through, once.
    await local.setBalance(wallet.account, 10n ** 18n);
    const result = await sendPayment(setup.session, setup.ctx, built, setup.rt, noStatus);
    expect(result.receipt?.status).toBe('success');
    expect(wallet.sendCount).toBe(sendsAfterApproval + 1);
    expect(await local.nonce(wallet.account)).toBe(nonceAfterApproval + 1);
    expect(await local.balanceOf(local.usdc, wallet.account)).toBe(0n);
    expect(paymentAttempts()).toBe(1);
  });
});
