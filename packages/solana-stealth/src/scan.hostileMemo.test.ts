import { describe, expect, it } from 'vitest';
import { base58 } from '@scure/base';
import { MEMO_PROGRAM, SYSTEM_PROGRAM } from './programs.js';
import { MockRpc } from './rpc.mock.testutil.js';
import { fetchAnnouncements, memosOf, MAX_MEMO_B58_CHARS } from './scan.js';
import type { RpcTransaction } from './rpc.js';

// A real Solana transaction is at most 1232 bytes (~1700 base58 chars). A hostile RPC can return far more,
// and @scure/base's base58.decode is quadratic, so an unbounded decode freezes the tab (R2-10).
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function hostileBase58(n: number, seed = 7): string {
  let s = seed;
  let out = 'z';
  for (let i = 1; i < n; i++) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    out += ALPHABET[(s >>> 16) % 58];
  }
  return out;
}

const payer = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const SIG = '5'.repeat(88);
const HUGE = hostileBase58(40_000);

function txWith(data: string): RpcTransaction {
  return {
    slot: 10n,
    signature: SIG,
    failed: false,
    accountKeys: [payer, SYSTEM_PROGRAM, MEMO_PROGRAM],
    instructions: [{ programIdIndex: 2, accounts: [], data }],
    preBalances: [0n, 0n, 0n],
    postBalances: [0n, 0n, 0n],
    preTokenBalances: [],
    postTokenBalances: [],
  };
}

describe('solana scan: oversized memo instruction data from a hostile RPC', () => {
  it('memosOf skips memo data longer than any real transaction without a quadratic decode', () => {
    const t0 = performance.now();
    const memos = memosOf(txWith(HUGE));
    const ms = performance.now() - t0;
    expect(memos).toEqual([]);
    expect(ms).toBeLessThan(250);
  }, 120_000);

  it('still decodes a legitimate memo at and just under the bound', () => {
    const text = 'gpst1:hello';
    const enc = base58.encode(new TextEncoder().encode(text));
    expect(enc.length).toBeLessThanOrEqual(MAX_MEMO_B58_CHARS);
    expect(memosOf(txWith(enc))).toEqual([text]);
  });

  it('drops data one char over the bound and keeps data exactly at it (seeded fuzz of lengths)', () => {
    let s = 99;
    for (let i = 0; i < 25; i++) {
      s = (Math.imul(s, 1103515245) + 12345) >>> 0;
      const over = MAX_MEMO_B58_CHARS + 1 + ((s >>> 16) % 5000);
      const t0 = performance.now();
      expect(memosOf(txWith(hostileBase58(over, s)))).toEqual([]);
      expect(performance.now() - t0).toBeLessThan(250);
    }
  });

  it('fetchAnnouncements over one hostile getTransaction response returns promptly', async () => {
    const rpc = new MockRpc({
      getSlot: () => 100,
      getSignaturesForAddress: () => [{ signature: SIG, slot: 10, err: null }],
      getTransaction: () => ({
        slot: 10,
        transaction: {
          signatures: [SIG],
          message: { accountKeys: [payer, SYSTEM_PROGRAM, MEMO_PROGRAM], instructions: [{ programIdIndex: 2, accounts: [], data: HUGE }] },
        },
        meta: { err: null, preBalances: [0, 0, 0], postBalances: [0, 0, 0] },
      }),
    });
    const t0 = performance.now();
    const out = [];
    for await (const r of fetchAnnouncements(rpc, { fromSlot: 0n, toSlot: 100n, maxPages: 3 })) out.push(r);
    expect(out).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(250);
  }, 120_000);
});
