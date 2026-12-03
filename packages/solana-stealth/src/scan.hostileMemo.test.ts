import { beforeEach, describe, expect, it, vi } from 'vitest';
import { base58 } from '@scure/base';

// Work counters instead of wall-clock bounds (a loaded CI machine or v8 coverage must not flake these): every
// base58 decode the package performs is counted by call and by input characters.
const work = vi.hoisted(() => ({ calls: 0, chars: 0 }));
vi.mock('@scure/base', async (importOriginal) => {
  const real = await importOriginal<typeof import('@scure/base')>();
  return { ...real, base58: { ...real.base58, decode: (s: string) => { work.calls++; work.chars += s.length; return real.base58.decode(s); } } };
});
beforeEach(() => { work.calls = 0; work.chars = 0; });
import { MEMO_PROGRAM, SYSTEM_PROGRAM } from './programs.js';
import { MockRpc } from './rpc.mock.testutil.js';
import { deriveStealthKeysFromSeed } from './keys.js';
import { encodeAnnouncementMemo, parseAnnouncementMemo } from './announcement.js';
import {
  fetchAnnouncements,
  memosOf,
  MAX_MEMO_B58_CHARS,
  MAX_MEMO_B58_CHARS_PER_TX,
  MAX_MEMO_INSTRUCTIONS_PER_TX,
} from './scan.js';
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
    const memos = memosOf(txWith(HUGE));
    expect(memos).toEqual([]);
    expect(work.calls).toBe(0); // never decoded: no quadratic work at all
  }, 120_000);

  it('decodes a short legitimate memo (well under the per-instruction cap)', () => {
    const text = 'gpst1:hello';
    const enc = base58.encode(new TextEncoder().encode(text));
    expect(enc.length).toBeLessThanOrEqual(MAX_MEMO_B58_CHARS);
    expect(memosOf(txWith(enc))).toEqual([text]);
  });

  it('drops data over the per-instruction cap, fast (seeded fuzz of lengths)', () => {
    let s = 99;
    for (let i = 0; i < 25; i++) {
      s = (Math.imul(s, 1103515245) + 12345) >>> 0;
      const over = MAX_MEMO_B58_CHARS + 1 + ((s >>> 16) % 5000);
      work.calls = 0;
      expect(memosOf(txWith(hostileBase58(over, s)))).toEqual([]);
      expect(work.calls).toBe(0);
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
    const out = [];
    for await (const r of fetchAnnouncements(rpc, { fromSlot: 0n, toSlot: 100n, maxPages: 3 })) out.push(r);
    expect(out).toEqual([]);
    expect(work.calls).toBe(0);
  }, 120_000);

  it('pins the per-instruction boundary: exactly the cap is decoded, one over is skipped (#5)', () => {
    // Leading '1's decode in linear time to NUL bytes, which are valid UTF-8.
    expect(memosOf(txWith('1'.repeat(MAX_MEMO_B58_CHARS)))).toEqual(['\u0000'.repeat(MAX_MEMO_B58_CHARS)]);
    expect(memosOf(txWith('1'.repeat(MAX_MEMO_B58_CHARS + 1)))).toEqual([]);
  });
});

/** A tx with many memo instructions: the per-instruction cap alone does not bound the per-tx work. */
function manyMemos(datas: readonly string[]): RpcTransaction {
  return {
    ...txWith(''),
    instructions: datas.map((data) => ({ programIdIndex: 2, accounts: [], data })),
  };
}

describe('solana scan: per-transaction decode budget (R2-10 bypass)', () => {
  it('(a) 1000 at-cap instructions yield exactly one memo (the rest exceed the char budget)', () => {
    const memos = memosOf(manyMemos(Array.from({ length: 1000 }, () => '1'.repeat(MAX_MEMO_B58_CHARS))));
    expect(memos).toEqual(['\u0000'.repeat(MAX_MEMO_B58_CHARS)]);
  });

  it('(b) 65 short valid memo instructions yield exactly the instruction cap', () => {
    const a = base58.encode(new TextEncoder().encode('a'));
    const memos = memosOf(manyMemos(Array.from({ length: 65 }, () => a)));
    expect(MAX_MEMO_INSTRUCTIONS_PER_TX).toBe(64);
    expect(memos).toEqual(Array.from({ length: MAX_MEMO_INSTRUCTIONS_PER_TX }, () => 'a'));
  });

  it('exposes consistent constants', () => {
    expect(MAX_MEMO_B58_CHARS_PER_TX).toBe(MAX_MEMO_B58_CHARS + MAX_MEMO_INSTRUCTIONS_PER_TX);
  });

  it('(c) 1000 pseudo-random at-cap instructions: decode work stays within the per-transaction budget', async () => {
    const datas = Array.from({ length: 1000 }, (_, i) => hostileBase58(MAX_MEMO_B58_CHARS, 1000 + i));
    memosOf(manyMemos(datas));
    expect(work.calls).toBeLessThanOrEqual(MAX_MEMO_INSTRUCTIONS_PER_TX);
    expect(work.chars).toBeLessThanOrEqual(MAX_MEMO_B58_CHARS_PER_TX);
    work.calls = 0;
    work.chars = 0;

    const rpc = new MockRpc({
      getSlot: () => 100,
      getSignaturesForAddress: () => [{ signature: SIG, slot: 10, err: null }],
      getTransaction: () => ({
        slot: 10,
        transaction: {
          signatures: [SIG],
          message: {
            accountKeys: [payer, SYSTEM_PROGRAM, MEMO_PROGRAM],
            instructions: datas.map((data) => ({ programIdIndex: 2, accounts: [], data })),
          },
        },
        meta: { err: null, preBalances: [0, 0, 0], postBalances: [0, 0, 0] },
      }),
    });
    const out = [];
    for await (const r of fetchAnnouncements(rpc, { fromSlot: 0n, toSlot: 100n, maxPages: 3 })) out.push(r);
    expect(out).toEqual([]);
    expect(work.calls).toBeLessThanOrEqual(MAX_MEMO_INSTRUCTIONS_PER_TX);
    expect(work.chars).toBeLessThanOrEqual(MAX_MEMO_B58_CHARS_PER_TX);
  }, 120_000);

  it('(d) a real gpst1 announcement after one small unrelated memo is still returned', () => {
    const memo = encodeAnnouncementMemo(deriveStealthKeysFromSeed(Uint8Array.from({ length: 32 }, (_, i) => i + 1)).viewPublicKey, 5);
    const enc = (t: string): string => base58.encode(new TextEncoder().encode(t));
    const memos = memosOf(manyMemos([enc('hello'), enc(memo)]));
    expect(memos).toEqual(['hello', memo]);
    expect(parseAnnouncementMemo(memos[1] ?? '')).not.toBeNull();
  });
});
