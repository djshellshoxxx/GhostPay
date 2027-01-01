// @vitest-environment jsdom
import { Vault, MemoryVaultStorage, type PoolNote } from '@ghostpay/external-pools';
import { getAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import type { ScanMatch } from '../../lib/scanClient';
import { mockRpc } from '../../test/mockRpc';
import { SEPOLIA, USDC_SEPOLIA } from './review';
import { invoiceFor, invoiceStatuses, linkInvoice, poolPayments, readBalances, readLinks, type PoolPayment } from './invoices';

const S1 = getAddress('0x1111111111111111111111111111111111111111');
const S2 = getAddress('0x2222222222222222222222222222222222222222');
const TX = `0x${'ab'.repeat(32)}` as const;
const DIGEST = `0x${'cd'.repeat(32)}` as const;

const match = (stealthAddress: string, token?: string, chainId = SEPOLIA): ScanMatch => ({
  chainId, stealthAddress, viaRouter: true, tagMatches: false, receipt: 'claimed',
  metadata: token === undefined ? { viewTag: 0, kind: 'native', token: undefined, netAmount: 1n } : { viewTag: 0, kind: 'erc20', token, netAmount: 1n },
  announcement: { schemeId: 1n, stealthAddress, ephemeralPublicKey: `0x${'02'.repeat(33)}`, metadata: '0x', transactionHash: TX, logIndex: 0, blockNumber: 1n, blockHash: TX, caller: S1, id: 'x' },
} as unknown as ScanMatch);

describe('received payments that can be deposited', () => {
  it('lists Sepolia ETH and Sepolia USDC payments once per address', () => {
    const matches = [match(S1), match(S1), match(S2, USDC_SEPOLIA), match(S2, S1), match(S1, undefined, 84532), { ...match(S2), metadata: undefined }];
    expect(poolPayments(matches, 'native').map((p) => p.stealthAddress)).toEqual([S1]);
    expect(poolPayments(matches, USDC_SEPOLIA).map((p) => p.stealthAddress)).toEqual([S2]);
    expect(poolPayments(matches, 'native')[0]!.announcement).toEqual({ schemeId: 1n, stealthAddress: S1, ephemeralPublicKey: `0x${'02'.repeat(33)}`, metadata: '0x' });
  });

  it('reads the chain balance of each address, never the claimed amount', async () => {
    const rpc = mockRpc(SEPOLIA, (method) => (method === 'eth_getBalance' ? '0x5' : `0x${'0'.repeat(63)}7`));
    await expect(readBalances(rpc, 'native', [S1])).resolves.toEqual(new Map([[S1, 5n]]));
    await expect(readBalances(rpc, USDC_SEPOLIA, [S2])).resolves.toEqual(new Map([[S2, 7n]]));
  });

  it('rejects malformed native and ERC-20 balance responses', async () => {
    for (const bad of ['0x', '', '100', false, true, `0x${'0'.repeat(65)}`]) {
      const rpc = mockRpc(SEPOLIA, () => bad);
      await expect(readBalances(rpc, 'native', [S1])).rejects.toThrow(/malformed balance/);
      await expect(readBalances(rpc, USDC_SEPOLIA, [S2])).rejects.toThrow(/malformed balance/);
    }
    const shortWord = mockRpc(SEPOLIA, () => '0x5');
    await expect(readBalances(shortWord, USDC_SEPOLIA, [S2])).rejects.toThrow(/malformed balance/);
  });

  it('takes the invoice from a linked or exactly matching ledger record only', () => {
    const payment = poolPayments([match(S1)], 'native')[0]!;
    const record = { stealthAddress: S1.toLowerCase(), transactionHash: TX, invoiceDigest: DIGEST };
    expect(invoiceFor(payment, [record as never], [])).toBe(DIGEST);
    expect(invoiceFor(payment, [{ ...record, transactionHash: DIGEST } as never], [])).toBeUndefined();
    expect(invoiceFor(payment, [], [])).toBeUndefined();
  });

  it('keeps the note-to-invoice link encrypted in the pool vault and reports a status per invoice', async () => {
    const vault = await Vault.create(new MemoryVaultStorage(), 'correct horse battery', { N: 1 << 14, r: 8, p: 1 });
    await linkInvoice(vault, S1, { invoice: DIGEST, paymentTx: TX });
    const links = await readLinks(vault, [S1, S2]);
    expect(links).toEqual(new Map([[S1, { invoice: DIGEST, paymentTx: TX }]]));
    const note = { depositor: S1, state: 'exited' } as PoolNote;
    const payments: PoolPayment[] = [{ ...poolPayments([match(S2)], 'native')[0]!, invoice: TX }];
    expect(invoiceStatuses(links, payments, [note])).toEqual([
      { invoice: DIGEST, depositor: S1, state: 'exited' },
      { invoice: TX, depositor: S2, state: undefined },
    ]);
  });

  it('reports the invoice a payment resolved to after its link was stored without one', () => {
    const links = new Map([[S1, { paymentTx: TX }]]);
    const payments: PoolPayment[] = [{ ...poolPayments([match(S1)], 'native')[0]!, invoice: DIGEST }];
    const notes = [{ depositor: S1, state: 'confirmed' }] as PoolNote[];
    expect(invoiceStatuses(links, payments, notes)).toEqual([{ invoice: DIGEST, depositor: S1, state: 'confirmed' }]);
  });

  it('labels a deposit by its own payment only, preferring what that payment resolves to now', () => {
    const notes = [{ depositor: S1, state: 'confirmed' }] as PoolNote[];
    const payment = poolPayments([match(S1)], 'native')[0]!;
    // Matched again after the deposit: the new invoice counts, the stored one only while the payment is not known.
    const links = new Map([[S1, { invoice: DIGEST, paymentTx: TX }]]);
    expect(invoiceStatuses(links, [{ ...payment, invoice: TX }], notes)).toEqual([{ invoice: TX, depositor: S1, state: 'confirmed' }]);
    expect(invoiceStatuses(links, [payment], notes)).toEqual([{ invoice: DIGEST, depositor: S1, state: 'confirmed' }]);
    // Another payment to the same address is not what was deposited.
    const other = { ...payment, paymentTx: `0x${'ef'.repeat(32)}` as const, invoice: DIGEST };
    expect(invoiceStatuses(new Map([[S1, { paymentTx: TX }]]), [other], notes)).toEqual([]);
  });

  it('reports the note still in the pool when one payment made several', () => {
    const links = new Map([[S1, { invoice: DIGEST, paymentTx: TX }]]);
    const notes = [{ depositor: S1, state: 'ragequit' }, { depositor: S1, state: 'confirmed' }] as PoolNote[];
    expect(invoiceStatuses(links, [], notes)).toEqual([{ invoice: DIGEST, depositor: S1, state: 'confirmed' }]);
    expect(invoiceStatuses(links, [], notes.slice(0, 1))).toEqual([{ invoice: DIGEST, depositor: S1, state: 'ragequit' }]);
  });
});
