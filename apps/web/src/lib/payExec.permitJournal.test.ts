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
import { enablePaymentGuards, updateJournalSnapshot } from './attemptJournalStorage';
import { ATTEMPT_JOURNAL_KEY, ATTEMPT_JOURNAL_LOCK, beginAttempt, readAttempts, withAttemptJournal, type WalletAttempt } from './duplicateAttemptJournal';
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
  const token = { nonce: 0n, allowance: 0n, separator: eip712DomainSeparator(domain), reads: [] as bigint[] };
  const rpc = mockRpc(84532, (method, params) => {
    if (method === 'eth_chainId') return '0x14a34';
    if (method !== 'eth_call') throw new Error('Unexpected RPC method');
    const { data, to } = params[0] as { data: string; to: string };
    if (to.toLowerCase() === FAKE_ROUTER.toLowerCase() || data.startsWith('0xd505accf')) return '0x';
    if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
    if (data.startsWith('0xdd62ed3e')) return `0x${token.allowance.toString(16).padStart(64, '0')}`;
    if (data.startsWith('0x7ecebe00')) {
      token.reads.push(token.nonce);
      return `0x${token.nonce.toString(16).padStart(64, '0')}`;
    }
    if (data.startsWith('0x3644e515')) return token.separator;
    throw new Error('Unexpected permit read');
  });
  const prepare = (disclosure: WalletDisclosureGate) => preparePayment(
    { ...session, disclosure }, ctx, { usePermit: true }, { rpc, nowSeconds }, () => undefined,
  );
  return { wallet, mirror, invoice: parsed.invoice, prepare, ctx, session, rpc, token };
}

async function signingWallet(): Promise<MockWallet> {
  const payer = privateKeyToAccount(`0x${'cd'.repeat(32)}`);
  const sig = await payer.signTypedData({
    domain, types: PERMIT_TYPES, primaryType: 'Permit',
    message: { owner: payer.address, spender: FAKE_ROUTER, value: 100_000_000n, nonce: 0n, deadline: BigInt(NOW + DEADLINE_SECONDS) },
  });
  return new MockWallet({ account: payer.address, typedDataSignature: sig });
}

it('refuses a signed permit consumed during payment disclosure before reserving or submitting', async () => {
  const wallet = await signingWallet();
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

it.each([
  ['nonce_consumed', 1n, 0n],
  ['partial_allowance', 0n, 1n],
  ['already_allowed', 0n, 100_000_000n],
  ['unsupported_token', 0n, 0n],
] as const)('refuses stale permit terms after disclosure (%s) without signing', async (state, nonce, allowance) => {
  const { token, wallet, prepare } = await checkout();
  await expect(prepare(() => {
    token.nonce = nonce;
    token.allowance = allowance;
    if (state === 'unsupported_token') token.separator = eip712DomainSeparator({ ...domain, version: '1' });
    return Promise.resolve({ assertCurrent: () => undefined });
  })).rejects.toMatchObject({ state });
  expect(wallet.calls.some(({ method }) => method === 'eth_signTypedData_v4' || method === 'eth_sendTransaction')).toBe(false);
  expect(readAttempts()).toEqual([]);
});

it('rechecks the wallet after live permit reads outside the journal lock', async () => {
  const { rpc, wallet, prepare } = await checkout();
  const locks = installTestLocks();
  const original = rpc.request.bind(rpc);
  await expect(prepare(() => {
    vi.spyOn(rpc, 'request').mockImplementation(async (...args) => {
      expect(locks.isHeld(ATTEMPT_JOURNAL_LOCK)).toBe(false);
      const answer = await original(...args);
      wallet.chainId = 11155111;
      return answer;
    });
    return Promise.resolve({ assertCurrent: () => undefined });
  })).rejects.toThrow(/network changed/i);
  expect(locks.granted(ATTEMPT_JOURNAL_LOCK)).toBe(0);
  expect(wallet.calls.some(({ method }) => method === 'eth_signTypedData_v4')).toBe(false);
});

const word = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;
const payment = (i: number): WalletAttempt => ({
  id: `00000000-0000-4000-8000-${i.toString().padStart(12, '0')}`, key: word(i), account: `0x${'5'.repeat(40)}`,
  chainId: 84532, kind: 'payment', createdAt: NOW * 1000, status: 'submitted', hash: word(i + 1000),
});

it.each(['count', 'bytes'])('refuses a signature if the active journal lacks room for the resulting payment (%s)', async (limit) => {
  const { wallet, mirror, prepare } = await checkout();
  const rows = limit === 'count' ? Array.from({ length: 128 }, (_, i) => payment(i))
    : Array.from({ length: 101 }, (_, i) => ({
      ...payment(i), txDigest: word(i), nonce: 0,
      replacements: Array.from({ length: i === 0 ? 1 : 8 }, (_, j) => word(2000 + i * 8 + j)),
    }));
  const snapshot = JSON.stringify(rows);
  if (limit === 'bytes') {
    // A submitted payment fits only if the admission check forgets to budget its calldata digest.
    expect(JSON.stringify([...rows, payment(200)]).length).toBeLessThanOrEqual(100_000);
    expect(JSON.stringify([...rows, { ...payment(200), txDigest: word(200) }]).length).toBeGreaterThan(100_000);
  }
  await expect(prepare(() => {
    mirror.set(ATTEMPT_JOURNAL_KEY, snapshot);
    return Promise.resolve({ assertCurrent: () => undefined });
  })).rejects.toThrow(/journal reached its safety limit/i);
  expect(wallet.calls.some(({ method }) => method === 'eth_signTypedData_v4')).toBe(false);
  expect(mirror.get(ATTEMPT_JOURNAL_KEY)).toBe(snapshot);
});

it.each([true, false])('checks dismissed payment keys separately from active capacity (matching invoice %s)', async (matching) => {
  const { invoice, wallet, prepare } = await checkout(() => NOW, await signingWallet());
  const rows = Array.from({ length: 128 }, (_, i) => payment(i));
  if (matching) rows[0] = { ...payment(0), key: paymentAttemptKey(invoice.chainId, bytesToHex(invoiceDigest(invoice))) };
  await enablePaymentGuards();
  await updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]', dismissed: JSON.stringify(rows) }));
  const result = prepare(() => Promise.resolve({ assertCurrent: () => undefined }));
  if (matching) await expect(result).rejects.toThrow(/previous wallet attempt/i);
  else await expect(result).resolves.toMatchObject({ preview: { method: 'payERC20WithPermit' } });
  expect(wallet.calls.filter(({ method }) => method === 'eth_signTypedData_v4')).toHaveLength(matching ? 0 : 1);
  expect(readAttempts()).toEqual([]);
  expect(await withAttemptJournal((store) => readAttempts(store))).toEqual(rows);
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
