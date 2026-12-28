import { eip712DomainSeparator, erc20MetadataAbi, PERMIT_TYPES } from '@ghostpay/chain-adapters';
import { invoiceDigest } from '@ghostpay/invoice-schema';
import { bytesToHex } from '@noble/hashes/utils.js';
import { privateKeyToAccount } from 'viem/accounts';
import { encodeFunctionResult } from 'viem/utils';
import { afterEach, expect, it, vi } from 'vitest';
import { FAKE_ROUTER, fakeManifest } from '../test/fakeManifest';
import { makeParsed, NOW, USDC_84532 } from '../test/invoiceFixtures';
import { installTestLocks, stubJournalWindow } from '../test/locks';
import { mockRpc } from '../test/mockRpc';
import { MockWallet } from '../test/mockWallet';
import { ATTEMPT_JOURNAL_KEY, ATTEMPT_JOURNAL_LOCK, beginAttempt, readAttempts, withAttemptJournal } from './duplicateAttemptJournal';
import { createPayContext, DEADLINE_SECONDS, reviewInvoice } from './pay';
import { paymentAttemptRecorded, preparePayment, sendPayment } from './payExec';
import { clearSession } from './session';
import { connectWallet, paymentAttemptKey } from './wallet';
import type { WalletDisclosureGate } from './walletDisclosure';

afterEach(() => { clearSession(); vi.unstubAllGlobals(); });

const domain = { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_84532 } as const;

async function checkout(nowSeconds = (): number => NOW, wallet = new MockWallet()) {
  const mirror = stubJournalWindow(vi.stubGlobal);
  const session = await connectWallet({ id: 'test', kind: 'injected', name: 'Test wallet', provider: wallet }, 84532);
  const { parsed } = await makeParsed();
  const ctx = await createPayContext(reviewInvoice(parsed, NOW, { status: 'loaded', manifest: fakeManifest(84532) }), undefined, { nowSeconds: NOW });
  const token = { nonce: 0n, reads: [] as bigint[] };
  const rpc = mockRpc(84532, (method, params) => {
    if (method !== 'eth_call') throw new Error('Unexpected RPC method');
    const { data, to } = params[0] as { data: string; to: string };
    if (to.toLowerCase() === FAKE_ROUTER.toLowerCase() || data.startsWith('0xd505accf')) return '0x';
    if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
    if (data.startsWith('0xdd62ed3e')) return `0x${'0'.repeat(64)}`;
    if (data.startsWith('0x7ecebe00')) {
      token.reads.push(token.nonce);
      return `0x${token.nonce.toString(16).padStart(64, '0')}`;
    }
    if (data.startsWith('0x3644e515')) return eip712DomainSeparator(domain);
    throw new Error('Unexpected permit read');
  });
  const prepare = (disclosure: WalletDisclosureGate) => preparePayment(
    { ...session, disclosure }, ctx, { usePermit: true }, { rpc, nowSeconds }, () => undefined,
  );
  return { wallet, mirror, invoice: parsed.invoice, prepare, ctx, session, rpc, token };
}

it('refuses a signed permit consumed during payment disclosure before reserving or submitting', async () => {
  const payer = privateKeyToAccount(`0x${'cd'.repeat(32)}`);
  const sig = await payer.signTypedData({
    domain, types: PERMIT_TYPES, primaryType: 'Permit',
    message: { owner: payer.address, spender: FAKE_ROUTER, value: 100_000_000n, nonce: 0n, deadline: BigInt(NOW + DEADLINE_SECONDS) },
  });
  const wallet = new MockWallet({ account: payer.address, typedDataSignature: sig });
  const { ctx, session, rpc, token, prepare } = await checkout(() => NOW, wallet);
  const disclosure: WalletDisclosureGate = ({ method }) => {
    if (method === 'eth_sendTransaction') {
      expect(token.reads).toEqual([0n]); // The pre-disclosure send check passed.
      token.nonce = 1n;
    }
    return Promise.resolve({ assertCurrent: () => undefined });
  };
  const built = await prepare(disclosure);
  expect(built.preview.method).toBe('payERC20WithPermit');
  token.reads.length = 0;
  const handedOff = vi.fn();
  await expect(sendPayment({ ...session, disclosure }, ctx, built, { rpc, nowSeconds: () => NOW }, () => undefined, undefined, handedOff))
    .rejects.toMatchObject({ state: 'nonce_consumed' });
  expect(token.reads).toEqual([0n, 1n]);
  expect(handedOff).not.toHaveBeenCalled();
  expect(wallet.calls.filter(({ method }) => method === 'eth_signTypedData_v4')).toHaveLength(1);
  expect(wallet.calls.some(({ method }) => method === 'eth_sendTransaction')).toBe(false);
  expect(await withAttemptJournal((store) => readAttempts(store))).toEqual([]);
});

it('refuses a permit when a different account started this invoice during disclosure, even with a stale mirror', async () => {
  const { wallet, invoice, mirror, prepare } = await checkout();
  const recorded = () => withAttemptJournal((store) => paymentAttemptRecorded(invoice, store));
  expect(await recorded()).toBe(false);
  const key = paymentAttemptKey(invoice.chainId, bytesToHex(invoiceDigest(invoice)));
  await expect(prepare(async () => {
    await withAttemptJournal((store) => beginAttempt({ key, chainId: invoice.chainId, kind: 'payment', account: `0x${'6'.repeat(40)}` }, store));
    mirror.delete(ATTEMPT_JOURNAL_KEY);
    return { assertCurrent: () => undefined };
  })).rejects.toThrow(/previous wallet attempt/i);
  expect(wallet.calls.some(({ method }) => method === 'eth_signTypedData_v4')).toBe(false);
  expect(await recorded()).toBe(true);
  expect(readAttempts()).toMatchObject([{ key, status: 'unknown' }]);
});

it('refuses a permit when the payment journal becomes unreadable during disclosure', async () => {
  const { wallet, mirror, prepare } = await checkout();
  await expect(prepare(() => {
    mirror.set(ATTEMPT_JOURNAL_KEY, '{');
    return Promise.resolve({ assertCurrent: () => undefined });
  })).rejects.toThrow(/journal/i);
  expect(wallet.calls.some(({ method }) => method === 'eth_signTypedData_v4')).toBe(false);
  expect(mirror.get(ATTEMPT_JOURNAL_KEY)).toBe('{');
});

it('rechecks the permit deadline after waiting for the journal lock', async () => {
  let now = NOW;
  const { wallet, prepare } = await checkout(() => now);
  const locks = installTestLocks();
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const writer = locks.request(ATTEMPT_JOURNAL_LOCK, () => wait);
  const request = vi.spyOn(locks, 'request');
  const rejected = expect(prepare(() => Promise.resolve({ assertCurrent: () => undefined }))).rejects.toMatchObject({ state: 'expired' });
  try {
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    now += DEADLINE_SECONDS;
  } finally {
    release();
    await writer;
    await rejected;
  }
  expect(wallet.calls.some(({ method }) => method === 'eth_signTypedData_v4')).toBe(false);
  expect(readAttempts()).toEqual([]);
});

it('starts the signature under the journal lock but lets other tabs proceed during the wallet prompt', async () => {
  const { wallet, prepare } = await checkout();
  const locks = installTestLocks();
  const original = wallet.request.bind(wallet);
  let decline!: () => void;
  const prompt = new Promise<void>((resolve) => { decline = resolve; });
  const started: boolean[] = [];
  wallet.request = async (args) => {
    if (args.method !== 'eth_signTypedData_v4') return original(args);
    started.push(locks.isHeld(ATTEMPT_JOURNAL_LOCK));
    await prompt;
    throw Object.assign(new Error('Declined'), { code: 4001 });
  };
  const rejected = expect(prepare(() => Promise.resolve({ assertCurrent: () => undefined }))).rejects.toThrow(/rejected/i);
  try {
    await vi.waitFor(() => {
      expect(started).toEqual([true]);
      expect(locks.isHeld(ATTEMPT_JOURNAL_LOCK)).toBe(false);
    });
    expect(await withAttemptJournal((store) => readAttempts(store))).toEqual([]);
  } finally {
    decline();
    await rejected;
  }
});
