import { eip712DomainSeparator, erc20MetadataAbi } from '@ghostpay/chain-adapters';
import { invoiceDigest } from '@ghostpay/invoice-schema';
import { bytesToHex } from '@noble/hashes/utils.js';
import { encodeFunctionResult } from 'viem/utils';
import { afterEach, expect, it, vi } from 'vitest';
import { fakeManifest } from '../test/fakeManifest';
import { makeParsed, NOW, USDC_84532 } from '../test/invoiceFixtures';
import { installTestLocks, stubJournalWindow } from '../test/locks';
import { mockRpc } from '../test/mockRpc';
import { MockWallet } from '../test/mockWallet';
import { ATTEMPT_JOURNAL_KEY, ATTEMPT_JOURNAL_LOCK, beginAttempt, readAttempts, withAttemptJournal } from './duplicateAttemptJournal';
import { createPayContext, DEADLINE_SECONDS, reviewInvoice } from './pay';
import { paymentAttemptRecorded, preparePayment } from './payExec';
import { clearSession } from './session';
import { connectWallet, paymentAttemptKey } from './wallet';
import type { WalletDisclosureGate } from './walletDisclosure';

afterEach(() => { clearSession(); vi.unstubAllGlobals(); });

async function checkout(nowSeconds = (): number => NOW) {
  const mirror = stubJournalWindow(vi.stubGlobal);
  const wallet = new MockWallet();
  const session = await connectWallet({ id: 'test', kind: 'injected', name: 'Test wallet', provider: wallet }, 84532);
  const { parsed } = await makeParsed();
  const ctx = await createPayContext(reviewInvoice(parsed, NOW, { status: 'loaded', manifest: fakeManifest(84532) }), undefined, { nowSeconds: NOW });
  const rpc = mockRpc(84532, (_method, params) => {
    const data = (params[0] as { data: string }).data;
    if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
    if (data.startsWith('0x7ecebe00')) return `0x${'0'.repeat(64)}`;
    if (data.startsWith('0x3644e515')) return eip712DomainSeparator({ name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_84532 });
    throw new Error('Unexpected permit read');
  });
  const prepare = (disclosure: WalletDisclosureGate) => preparePayment(
    { ...session, disclosure }, ctx, { usePermit: true }, { rpc, nowSeconds }, () => undefined,
  );
  return { wallet, mirror, invoice: parsed.invoice, prepare };
}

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
