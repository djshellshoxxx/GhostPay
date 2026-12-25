import { afterEach, describe, expect, it, vi } from 'vitest';
import { base58 } from '@scure/base';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import type { Address } from '@solana/kit';
import { createSolanaAdapter, SOLANA_FEES, solanaChainId } from './adapter.js';
import { ANNOUNCEMENT_PREFIX, encodeAnnouncementMemo, MAX_ANNOUNCEMENT_MEMO_LEN } from './announcement.js';
import { SolanaStealthError } from './errors.js';
import { findAssociatedTokenAddress } from './instructions.js';
import { deriveStealthKeysFromSeed } from './keys.js';
import { encodeMetaAddress } from './meta-address.js';
import { MEMO_PROGRAM, MEMO_PROGRAM_V1, SYSTEM_PROGRAM, TOKEN_PROGRAM } from './programs.js';
import { legacyMessageToJson, MockRpc } from './rpc.mock.testutil.js';
import { createHttpRpc, getTransaction, isServerBehind, type RpcTransaction, type SolanaRpc } from './rpc.js';
import {
  creditsFor,
  fetchAnnouncements,
  memosOf,
  scanAnnouncements,
  type DetectedSolanaPayment,
} from './scan.js';
import { deriveSpendKey, deriveStealthPayment } from './stealth.js';
import { buildStealthPaymentTx, buildStealthSweepTx, signWithStealthKey } from './tx.js';
import { opensslVerify, seededRng, testWallet } from './testutil.testutil.js';

const code = async (fn: () => unknown): Promise<string> => {
  try {
    await fn();
  } catch (e) {
    return (e as SolanaStealthError).code;
  }
  return 'NO_THROW';
};
const collect = async <T>(it: AsyncIterable<T>): Promise<T[]> => {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
};

const alice = deriveStealthKeysFromSeed(new Uint8Array(32).fill(1));
const bob = deriveStealthKeysFromSeed(new Uint8Array(32).fill(2));
const aliceMeta = encodeMetaAddress('devnet', alice.spendPublicKey, alice.viewPublicKey);
const payer = testWallet('scan-payer');
const sponsor = testWallet('scan-sponsor');
const mint = testWallet('scan-mint').address;
const lifetime = { blockhash: base58.encode(new Uint8Array(32).fill(8)), lastValidBlockHeight: 10n };
const spl = { kind: 'spl', mint, decimals: 6, tokenProgram: TOKEN_PROGRAM } as const;

interface ChainTx {
  signature: string;
  slot: number;
  failed?: boolean;
  /** `memo` of the signature listing; left out when undefined, like a server that does not report it. */
  memo?: string | null;
  response: unknown;
}

/** Wraps a legacy message as the RPC would return it after execution. */
function asRpcTx(
  signature: string,
  slot: number,
  messageBytes: Uint8Array,
  credit: (keys: string[]) => {
    pre: number[];
    post: number[];
    preTok?: unknown[];
    postTok?: unknown[];
  },
  err: unknown = null,
): ChainTx {
  const msg = legacyMessageToJson(messageBytes);
  const c = credit(msg.accountKeys);
  return {
    signature,
    slot,
    failed: err !== null,
    response: {
      slot,
      transaction: { signatures: [signature], message: msg },
      meta: {
        err,
        preBalances: c.pre,
        postBalances: c.post,
        preTokenBalances: c.preTok ?? [],
        postTokenBalances: c.postTok ?? [],
      },
    },
  };
}

function chainRpc(txs: ChainTx[], head = 1000): MockRpc {
  const sorted = [...txs].sort((a, b) => b.slot - a.slot);
  return new MockRpc({
    getSlot: () => head,
    getMinimumBalanceForRentExemption: () => 890880,
    getSignaturesForAddress: (params) => {
      const cfg = params[1] as { limit: number; before?: string };
      let start = 0;
      if (cfg.before !== undefined) start = sorted.findIndex((t) => t.signature === cfg.before) + 1;
      return sorted
        .slice(start, start + cfg.limit)
        .map((t) => ({
          signature: t.signature,
          slot: t.slot,
          err: t.failed === true ? {} : null,
          ...(t.memo === undefined ? {} : { memo: t.memo }),
        }));
    },
    getTransaction: (params) => sorted.find((t) => t.signature === params[0])?.response ?? null,
  });
}

async function fixtureChain(): Promise<{ txs: ChainTx[]; solOwner: string; splOwner: string }> {
  const sol = await buildStealthPaymentTx({
    payer: payer.address,
    spendPublicKey: alice.spendPublicKey,
    viewPublicKey: alice.viewPublicKey,
    asset: { kind: 'native' },
    amount: 3_000_000n,
    lifetime,
    rentExemptMinimum: 890_880n,
    rng: seededRng('s1'),
  });
  const splPay = await buildStealthPaymentTx({
    payer: payer.address,
    feePayer: sponsor.address,
    spendPublicKey: alice.spendPublicKey,
    viewPublicKey: alice.viewPublicKey,
    asset: spl,
    amount: 777n,
    lifetime,
    rng: seededRng('s2'),
  });
  const toBob = await buildStealthPaymentTx({
    payer: payer.address,
    spendPublicKey: bob.spendPublicKey,
    viewPublicKey: bob.viewPublicKey,
    asset: { kind: 'native' },
    amount: 1_000_000n,
    lifetime,
    rentExemptMinimum: 890_880n,
    rng: seededRng('s3'),
  });
  // Spoof: announcement for alice but funds go elsewhere (no credit to the derived address).
  const spoofPay = deriveStealthPayment(alice.spendPublicKey, alice.viewPublicKey, seededRng('s4'));
  const spoof = await buildStealthPaymentTx({
    payer: payer.address,
    spendPublicKey: alice.spendPublicKey,
    viewPublicKey: alice.viewPublicKey,
    asset: { kind: 'native' },
    amount: 1_000_000n,
    lifetime,
    rentExemptMinimum: 0n,
    payment: { ...spoofPay, stealthAddress: sponsor.address },
  });
  const failed = await buildStealthPaymentTx({
    payer: payer.address,
    spendPublicKey: alice.spendPublicKey,
    viewPublicKey: alice.viewPublicKey,
    asset: { kind: 'native' },
    amount: 1_000_000n,
    lifetime,
    rentExemptMinimum: 0n,
    rng: seededRng('s5'),
  });
  const solCredit = (owner: string) => (keys: string[]) => {
    const pre = keys.map(() => 0);
    const post = keys.map((k) => (k === owner ? 3_000_000 : 0));
    return { pre, post };
  };
  const splCredit = (keys: string[]) => {
    const ata = splPay.creditedAccount;
    return {
      pre: keys.map(() => 0),
      post: keys.map(() => 0),
      postTok: [
        {
          accountIndex: keys.indexOf(ata),
          mint,
          owner: splPay.stealthOwner,
          uiTokenAmount: { amount: '777' },
        },
      ],
    };
  };
  // A foreign memo and a malformed announcement, wrapped in otherwise valid legacy messages.
  const foreign = { ...asRpcTx('foreign', 50, sol.tx.messageBytes, () => ({ pre: [], post: [] })) };
  const fr = foreign.response as { transaction: { message: { instructions: { data: string }[] } } };
  fr.transaction.message.instructions[1]!.data = base58.encode(utf8ToBytes('hello world'));
  const malformed = structuredClone(foreign);
  (malformed.response as typeof fr).transaction.message.instructions[1]!.data = base58.encode(
    utf8ToBytes(ANNOUNCEMENT_PREFIX + '11'),
  );
  (malformed.response as { transaction: { signatures: string[] } }).transaction.signatures = ['malformed'];
  malformed.signature = 'malformed';
  malformed.slot = 51;
  (malformed.response as { slot: number }).slot = 51;
  const badUtf8 = structuredClone(foreign);
  (badUtf8.response as typeof fr).transaction.message.instructions[1]!.data = base58.encode(
    Uint8Array.of(0xff, 0xfe),
  );
  (badUtf8.response as { transaction: { signatures: string[] } }).transaction.signatures = ['badutf8'];
  badUtf8.signature = 'badutf8';
  return {
    solOwner: sol.stealthOwner,
    splOwner: splPay.stealthOwner,
    txs: [
      asRpcTx('sol', 100, sol.tx.messageBytes, solCredit(sol.stealthOwner)),
      asRpcTx('spl', 200, splPay.tx.messageBytes, splCredit),
      asRpcTx('bob', 300, toBob.tx.messageBytes, solCredit(toBob.stealthOwner)),
      asRpcTx('spoof', 400, spoof.tx.messageBytes, solCredit(sponsor.address)),
      asRpcTx('failed', 500, failed.tx.messageBytes, solCredit(failed.stealthOwner), {
        InstructionError: [0, 'x'],
      }),
      foreign,
      malformed,
      badUtf8,
    ],
  };
}

describe('Solana adapter scan over mock RPC', () => {
  it("finds exactly alice's SOL and SPL payments, then sweeps with a sponsor", async () => {
    const { txs, solOwner, splOwner } = await fixtureChain();
    const rpc = chainRpc(txs);
    const adapter = createSolanaAdapter({ cluster: 'devnet', rpc });
    const found: DetectedSolanaPayment[] = await collect(
      adapter.scan(
        { fromBlock: 0n },
        { viewingSecret: alice.viewSecret, spendingPublicKey: alice.spendPublicKey },
        new AbortController().signal,
      ),
    );
    expect(found.map((f) => f.signature)).toEqual(['spl', 'sol']);
    expect(found[1]?.stealthAddress).toBe(solOwner);
    expect(found[1]?.lamportsReceived).toBe(3_000_000n);
    expect(found[0]?.stealthAddress).toBe(splOwner);
    const ata = await findAssociatedTokenAddress(splOwner as Address, mint as Address, TOKEN_PROGRAM);
    expect(found[0]?.tokenReceipts).toEqual([{ mint, tokenAccount: ata, amount: 777n }]);

    const p = deriveSpendKey(alice.spendSecret, found[0]!.tweak, base58.decode(splOwner));
    const sweep = await buildStealthSweepTx({
      stealthAddress: splOwner,
      feePayer: sponsor.address,
      destination: payer.address,
      asset: spl,
      amount: 777n,
      lifetime,
      closeTokenAccount: true,
    });
    const signed = signWithStealthKey(sweep, p);
    expect(
      opensslVerify(
        signed.transaction.signatures[splOwner as never]!,
        sweep.messageBytes,
        base58.decode(splOwner),
      ),
    ).toBe(true);

    const bobs = await collect(
      adapter.scan(
        { fromBlock: 0n },
        { viewingSecret: bob.viewSecret, spendingPublicKey: bob.spendPublicKey },
        new AbortController().signal,
      ),
    );
    expect(bobs.map((f) => f.signature)).toEqual(['bob']);
  });

  it('reports one detection per (signature, stealth address) when the memo is repeated (SOLANA-TRON-01)', async () => {
    const { txs } = await fixtureChain();
    const dup = structuredClone(txs.find((t) => t.signature === 'sol')!);
    const msg = (dup.response as { transaction: { message: { instructions: unknown[] } } }).transaction.message;
    const memoIx = msg.instructions[1]!;
    for (let i = 0; i < 5; i++) msg.instructions.push(structuredClone(memoIx));
    const rpc = chainRpc([dup, ...txs.filter((t) => t.signature !== 'sol')]);
    const recs = await collect(fetchAnnouncements(rpc, { fromSlot: 0n }));
    expect(recs.filter((r) => r.signature === 'sol').length).toBeGreaterThan(1);
    const found: DetectedSolanaPayment[] = await collect(
      scanAnnouncements(
        fetchAnnouncements(rpc, { fromSlot: 0n }),
        alice.viewSecret,
        alice.spendPublicKey,
      ),
    );
    expect(found.filter((f) => f.signature === 'sol')).toHaveLength(1);
    expect(found.map((f) => f.signature)).toEqual(['spl', 'sol']);
  });

  it('reports one detection per (signature, stealth address) even when an RPC re-serves a signature non-adjacently (EXTRA-08)', async () => {
    const { txs } = await fixtureChain();
    const inner = chainRpc(txs);
    const replaying = {
      request: async (method: string, params: readonly unknown[]) => {
        const res = await inner.request(method, params);
        if (method !== 'getSignaturesForAddress') return res;
        const list = res as { signature: string }[];
        // the whole page served twice: every duplicate is separated by other signatures
        return [...list, ...list];
      },
    };
    const found = await collect(
      scanAnnouncements(fetchAnnouncements(replaying, { fromSlot: 0n }), alice.viewSecret, alice.spendPublicKey),
    );
    const keys = found.map((f) => `${f.signature}:${f.stealthAddress}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(found.map((f) => f.signature)).toEqual(['spl', 'sol']);
  });

  it('respects slot range and pagination', async () => {
    const { txs } = await fixtureChain();
    const rpc = chainRpc(txs);
    const recs = await collect(fetchAnnouncements(rpc, { fromSlot: 150n, toSlot: 450n, pageLimit: 2 }));
    expect(recs.map((r) => r.signature)).toEqual(['spoof', 'bob', 'spl']);
    expect(rpc.calls.filter((c) => c.method === 'getSignaturesForAddress').length).toBeGreaterThan(1);
    expect(rpc.calls.some((c) => c.method === 'getSlot')).toBe(false);
  });

  it('fails closed on page cap, bad options, slot mismatch and abort', async () => {
    const { txs } = await fixtureChain();
    expect(
      await code(() =>
        collect(fetchAnnouncements(chainRpc(txs), { fromSlot: 0n, pageLimit: 1, maxPages: 2 })),
      ),
    ).toBe('UNSUPPORTED');
    expect(await code(() => collect(fetchAnnouncements(chainRpc(txs), { fromSlot: 0n, pageLimit: 0 })))).toBe(
      'INVALID_INPUT',
    );
    expect(await code(() => collect(fetchAnnouncements(chainRpc(txs), { fromSlot: -1n })))).toBe(
      'INVALID_INPUT',
    );
    expect(await code(() => collect(fetchAnnouncements(chainRpc(txs), { fromSlot: 10n, toSlot: 5n })))).toBe(
      'INVALID_INPUT',
    );
    const lying = chainRpc(txs.map((t) => (t.signature === 'sol' ? { ...t, slot: 101 } : t)));
    expect(await code(() => collect(fetchAnnouncements(lying, { fromSlot: 0n })))).toBe('INVALID_RESPONSE');
    const ac = new AbortController();
    ac.abort();
    const adapter = createSolanaAdapter({ cluster: 'devnet', rpc: chainRpc(txs) });
    expect(
      await code(() =>
        collect(
          adapter.scan(
            { fromBlock: 0n },
            { viewingSecret: alice.viewSecret, spendingPublicKey: alice.spendPublicKey },
            ac.signal,
          ),
        ),
      ),
    ).toBe('ABORTED');
    const ac2 = new AbortController();
    const it2 = scanAnnouncements(
      fetchAnnouncements(chainRpc(txs), { fromSlot: 0n }),
      alice.viewSecret,
      alice.spendPublicKey,
      ac2.signal,
    );
    ac2.abort();
    expect(await code(() => collect(it2))).toBe('ABORTED');
  });

  /** The fixture chain with the memo text a server lists, plus transactions of other programs' users. */
  async function listedChain(): Promise<{ txs: ChainTx[]; downloads: (rpc: MockRpc) => unknown[] }> {
    const { txs } = await fixtureChain();
    const listed = await Promise.all(txs.map(async (t) => {
      const tx = await getTransaction(chainRpc(txs), t.signature);
      const memos = tx === null ? [] : memosOf(tx);
      return { ...t, memo: memos.length === 0 ? null : memos.map((m) => `[${utf8ToBytes(m).length}] ${m}`).join('; ') };
    }));
    const other = (signature: string, slot: number, memo: string | null): ChainTx => ({ signature, slot, memo, response: null });
    return {
      txs: [...listed, other('other-text', 210, '[5] hello'), other('other-none', 211, null), other('unparseable', 212, '[4] (unparseable)')],
      downloads: (rpc) => rpc.calls.filter((c) => c.method === 'getTransaction').map((c) => c.params[0]),
    };
  }

  it('downloads only transactions whose listed memo can be an announcement and finds the same payments', async () => {
    const { txs, downloads } = await listedChain();
    const all = chainRpc(txs.map((t) => { const silent = { ...t }; delete silent.memo; return silent; }));
    const some = chainRpc(txs);
    const scan = (rpc: MockRpc) =>
      collect(scanAnnouncements(fetchAnnouncements(rpc, { fromSlot: 0n }), alice.viewSecret, alice.spendPublicKey));
    const expected = await scan(all);
    expect(expected.map((f) => f.signature)).toEqual(['spl', 'sol']);
    expect((await scan(some)).map((f) => [f.signature, f.stealthAddress])).toEqual(expected.map((f) => [f.signature, f.stealthAddress]));
    expect(downloads(all)).toEqual(expect.arrayContaining(['other-text', 'other-none', 'unparseable']));
    expect(downloads(some)).toEqual(expect.arrayContaining(['spl', 'sol']));
    for (const s of ['other-text', 'other-none', 'unparseable']) expect(downloads(some)).not.toContain(s);
  });

  it('finds an announcement listed after another memo of the same transaction', async () => {
    const { txs, downloads } = await listedChain();
    const rpc = chainRpc(txs.map((t) => (t.signature === 'sol' ? { ...t, memo: `[2] hi; ${t.memo ?? ''}` } : t)));
    await collect(fetchAnnouncements(rpc, { fromSlot: 0n }));
    expect(downloads(rpc)).toContain('sol');
  });

  it('downloads transactions without memo text when the page shows no memo at all or a malformed one', async () => {
    const { txs, downloads } = await listedChain();
    const nulls = chainRpc(txs.map((t) => ({ ...t, memo: null })));
    expect((await collect(fetchAnnouncements(nulls, { fromSlot: 0n }))).map((r) => r.signature)).toContain('sol');
    expect(downloads(nulls)).toContain('other-none');
    const odd = chainRpc(txs.map((t) => (t.signature === 'sol' ? { ...t, memo: 7 as never } : t)));
    expect((await collect(fetchAnnouncements(odd, { fromSlot: 0n }))).map((r) => r.signature)).toContain('sol');
  });

  describe('seek', () => {
    afterEach(() => { vi.useRealTimers(); });
    /** Adds block lookups: every transaction of the chain is the only one of its block. */
    function withBlocks(txs: ChainTx[], head = 1000) {
      const inner = chainRpc(txs, head);
      const calls: { method: string; params: readonly unknown[] }[] = [];
      const over: Record<string, (params: readonly unknown[]) => unknown> = {
        getBlocks: ([from, to]) => txs.map((t) => t.slot).filter((s) => s >= Number(from) && s <= Number(to)).sort((a, b) => a - b),
        getBlock: ([slot]) => ({ signatures: txs.filter((t) => t.slot === slot).map((t) => t.signature) }),
      };
      const rpc = {
        calls,
        over,
        request: (method: string, params: readonly unknown[]): Promise<unknown> => {
          calls.push({ method, params });
          const f = over[method];
          return f === undefined ? inner.request(method, params) : Promise.resolve().then(() => f(params));
        },
      };
      return rpc;
    }
    const seekScan = (rpc: SolanaRpc, toSlot: bigint) => collect(fetchAnnouncements(rpc, { fromSlot: 0n, toSlot, seek: true }));
    const listings = (rpc: { calls: { method: string; params: readonly unknown[] }[] }) =>
      rpc.calls.filter((c) => c.method === 'getSignaturesForAddress').map((c) => (c.params[1] as { before?: string }).before);

    it('starts below the first block after toSlot and still covers toSlot itself', async () => {
      const { txs } = await fixtureChain();
      const all = await collect(fetchAnnouncements(chainRpc(txs), { fromSlot: 0n }));
      const target = all[1]!;
      const next = [...txs].sort((a, b) => a.slot - b.slot).find((t) => BigInt(t.slot) > target.slot)!;
      const rpc = withBlocks(txs);
      const recs = await seekScan(rpc, target.slot);
      expect(recs.map((r) => r.signature)).toEqual(all.slice(1).map((r) => r.signature));
      expect(listings(rpc)).toEqual([next.signature]);
    });

    it.each([
      ['no block after toSlot', { getBlocks: () => [] }],
      ['only empty blocks', { getBlock: () => ({ signatures: [] }) }],
      ['a missing block', { getBlock: () => null }],
      ['a server without block lookups', { getBlocks: () => { throw new SolanaStealthError('RPC_ERROR'); } }],
      ['a malformed answer', { getBlocks: () => ({}) }],
      ['a block before toSlot', { getBlocks: () => [1] }],
    ])('pages from the head with %s', async (_name, over) => {
      const { txs } = await fixtureChain();
      const rpc = withBlocks(txs);
      Object.assign(rpc.over, over);
      const expected = await collect(fetchAnnouncements(chainRpc(txs), { fromSlot: 0n, toSlot: 450n }));
      expect((await seekScan(rpc, 450n)).map((r) => r.signature)).toEqual(expected.map((r) => r.signature));
      expect(listings(rpc)).toEqual([undefined]);
    });

    it('lists again from the head when nothing is listed below the start signature', async () => {
      const { txs } = await fixtureChain();
      const rpc = withBlocks(txs);
      Object.assign(rpc.over, { getBlocks: () => [451], getBlock: () => ({ signatures: ['unknown'] }) });
      const inner = chainRpc(txs);
      Object.assign(rpc.over, {
        getSignaturesForAddress: (params: readonly unknown[]) =>
          (params[1] as { before?: string }).before === 'unknown' ? [] : inner.request('getSignaturesForAddress', params),
      });
      const expected = await collect(fetchAnnouncements(chainRpc(txs), { fromSlot: 0n, toSlot: 450n }));
      expect((await seekScan(rpc, 450n)).map((r) => r.signature)).toEqual(expected.map((r) => r.signature));
      expect(listings(rpc)).toEqual(['unknown', undefined]);
    });

    it('lists again from the head when the server refuses the start signature, but not when it is behind', async () => {
      const { txs } = await fixtureChain();
      const inner = chainRpc(txs);
      const refusing = (rpcCode: number) => {
        const rpc = withBlocks(txs);
        Object.assign(rpc.over, {
          getBlocks: () => [451],
          getBlock: () => ({ signatures: ['unknown'] }),
          getSignaturesForAddress: (params: readonly unknown[]) => {
            if ((params[1] as { before?: string }).before === 'unknown') throw new SolanaStealthError('RPC_ERROR', { rpcCode });
            return inner.request('getSignaturesForAddress', params);
          },
        });
        return rpc;
      };
      const expected = await collect(fetchAnnouncements(chainRpc(txs), { fromSlot: 0n, toSlot: 450n }));
      const rpc = refusing(-32020); // answer of public devnet to a signature that it does not know
      expect((await seekScan(rpc, 450n)).map((r) => r.signature)).toEqual(expected.map((r) => r.signature));
      expect(listings(rpc)).toEqual(['unknown', undefined]);
      vi.useFakeTimers();
      const behind = refusing(-32016);
      const failure = code(() => seekScan(behind, 450n));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await failure).toBe('RPC_ERROR');
      expect(new Set(listings(behind))).toEqual(new Set(['unknown']));
      // One failed request must not turn into a scan of the whole history.
      for (const other of [-32005, -32019, -32603]) {
        const failing = refusing(other);
        expect(await code(() => seekScan(failing, 450n))).toBe('RPC_ERROR');
        expect(listings(failing)).toEqual(['unknown']);
      }
    });

    it.each([[-32601, [undefined]], [-32004, [undefined]], [-32005, []], [-32019, []]])(
      'after error %i for the block lookup lists from %j', async (rpcCode, expected) => {
        const { txs } = await fixtureChain();
        const rpc = withBlocks(txs);
        Object.assign(rpc.over, { getBlocks: () => { throw new SolanaStealthError('RPC_ERROR', { rpcCode }); } });
        expect(await code(() => seekScan(rpc, 450n))).toBe(expected.length === 0 ? 'RPC_ERROR' : 'NO_THROW');
        expect(listings(rpc)).toEqual(expected);
      });

    it('tries the next block when the server lists one that it cannot return', async () => {
      const { txs } = await fixtureChain();
      const rpc = withBlocks(txs);
      const byBlock = rpc.over['getBlock']!;
      Object.assign(rpc.over, {
        getBlocks: () => [451, 500],
        getBlock: (params: readonly unknown[]) => {
          if (params[0] === 451) throw new SolanaStealthError('RPC_ERROR', { rpcCode: -32009 });
          return byBlock(params);
        },
      });
      await seekScan(rpc, 450n);
      expect(listings(rpc)).toEqual(['failed']);
    });

    it.each([[403, 'NO_THROW'], [404, 'NO_THROW'], [408, 'TRANSPORT_FAILURE'], [429, 'TRANSPORT_FAILURE'], [503, 'TRANSPORT_FAILURE']])(
      'treats HTTP %i for the block lookup as %s', async (status, outcome) => {
        const { txs } = await fixtureChain();
        const inner = chainRpc(txs);
        const http = createHttpRpc({
          url: 'https://rpc.invalid',
          fetch: async (_url, init) => {
            const { id, method, params } = JSON.parse(init?.body as string) as { id: number; method: string; params: unknown[] };
            if (method === 'getBlocks') return new Response('no', { status });
            return new Response(JSON.stringify({ id, result: await inner.request(method, params) }));
          },
        });
        expect(await code(() => seekScan(http, 450n))).toBe(outcome);
      });

    it.each(['ABORTED', 'TRANSPORT_FAILURE'] as const)('stops on %s during the block lookup', async (failure) => {
      const { txs } = await fixtureChain();
      const rpc = withBlocks(txs);
      Object.assign(rpc.over, { getBlocks: () => { throw new SolanaStealthError(failure); } });
      expect(await code(() => seekScan(rpc, 450n))).toBe(failure);
      expect(listings(rpc)).toEqual([]);
    });
  });

  it('does not decode memo data that is too long or too much for a real announcement', () => {
    const tx = (data: string[]) => ({
      signature: 's', slot: 1n, failed: false, accountKeys: [MEMO_PROGRAM], preBalances: [], postBalances: [], preTokenBalances: [], postTokenBalances: [],
      instructions: data.map((d) => ({ programIdIndex: 0, accounts: [], data: d })),
    }) as unknown as RpcTransaction;
    const text = (length: number) => base58.encode(new TextEncoder().encode('~'.repeat(length)));
    expect(memosOf(tx([text(MAX_ANNOUNCEMENT_MEMO_LEN), text(MAX_ANNOUNCEMENT_MEMO_LEN * 2), text(1)]))).toEqual(['~'.repeat(MAX_ANNOUNCEMENT_MEMO_LEN), '~']);
    expect(memosOf(tx([base58.encode(new Uint8Array(MAX_ANNOUNCEMENT_MEMO_LEN).fill(0x7f))]))).toHaveLength(1);
    expect(memosOf(tx(Array.from({ length: 5000 }, () => text(1))))).toHaveLength(64);
  });

  it('reports each finished page with the oldest slot reached', async () => {
    const { txs } = await listedChain();
    const pages: { pages: number; oldestSlot: bigint }[] = [];
    await collect(fetchAnnouncements(chainRpc(txs), { fromSlot: 0n, pageLimit: 3, onPage: (p) => pages.push(p) }));
    const slots = txs.map((t) => BigInt(t.slot)).sort((a, b) => (a < b ? 1 : -1));
    expect(pages.slice(0, 2)).toEqual([{ pages: 1, oldestSlot: slots[2] }, { pages: 2, oldestSlot: slots[5] }]);
    expect(pages.at(-1)?.oldestSlot).toBe(slots.at(-1));
  });

  it('skips transactions the RPC no longer returns and names them', async () => {
    const { txs } = await fixtureChain();
    const rpc = chainRpc(txs);
    const orig = rpc.request.bind(rpc);
    rpc.request = (m, p) => (m === 'getTransaction' && p[0] === 'sol' ? Promise.resolve(null) : orig(m, p));
    const unread: unknown[] = [];
    const recs = await collect(fetchAnnouncements(rpc, { fromSlot: 0n, onUnread: (tx) => unread.push(tx) }));
    expect(recs.map((r) => r.signature)).not.toContain('sol');
    expect(unread).toEqual([{ signature: 'sol', slot: 100n }]);
  });

  it('ends at the first slot also when only failed transactions follow, and says that it got there', async () => {
    const { txs } = await fixtureChain();
    const pages: bigint[] = [];
    const rpc = chainRpc(txs);
    // Page 1 holds slots 500 (failed) and 400; the scan is asked for nothing before 600.
    await collect(fetchAnnouncements(rpc, { fromSlot: 600n, pageLimit: 2, onPage: (p) => pages.push(p.oldestSlot) }));
    expect(pages).toEqual([600n]);
    const failedOnly = chainRpc(txs.map((t) => ({ ...t, failed: true })));
    await collect(fetchAnnouncements(failedOnly, { fromSlot: 600n, pageLimit: 2 }));
    expect(failedOnly.calls.filter((c) => c.method === 'getSignaturesForAddress')).toHaveLength(1);
  });

  describe('a server that has not reached the newest slot', () => {
    afterEach(() => { vi.useRealTimers(); });
    /** Refuses the list `refusals` times like a server that is behind; records the slot asked for. */
    const lagging = async (refusals: number) => {
      const { txs } = await fixtureChain();
      const rpc = chainRpc(txs);
      const orig = rpc.request.bind(rpc);
      const asked: unknown[] = [];
      rpc.request = (m, p) => {
        if (m !== 'getSignaturesForAddress') return orig(m, p);
        asked.push((p[1] as { minContextSlot?: number }).minContextSlot);
        return asked.length <= refusals ? Promise.reject(new SolanaStealthError('RPC_ERROR', { rpcCode: -32016 })) : orig(m, p);
      };
      return { rpc, asked };
    };

    it('is asked again until it has', async () => {
      vi.useFakeTimers();
      const { rpc, asked } = await lagging(3);
      const recs = collect(fetchAnnouncements(rpc, { fromSlot: 150n, pageLimit: 100 }));
      await vi.advanceTimersByTimeAsync(6000);
      expect((await recs).map((r) => r.signature)).toEqual(['spoof', 'bob', 'spl']);
      expect(asked).toEqual([1000, 1000, 1000, 1000]);
    });

    it('ends the scan with an error when it stays behind, and the wait can be cancelled', async () => {
      vi.useFakeTimers();
      const { rpc, asked } = await lagging(99);
      const failure = collect(fetchAnnouncements(rpc, { fromSlot: 0n })).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(isServerBehind(await failure)).toBe(true);
      expect(asked).toHaveLength(6);
      const ac = new AbortController();
      const cancelled = code(() => collect(fetchAnnouncements(rpc, { fromSlot: 0n, signal: ac.signal })));
      await vi.advanceTimersByTimeAsync(1000);
      ac.abort();
      expect(await cancelled).toBe('ABORTED');
    });
  });

  it('memosOf and creditsFor', async () => {
    const { txs } = await fixtureChain();
    const rpc = chainRpc(txs);
    const recs = await collect(fetchAnnouncements(rpc, { fromSlot: 0n, indexAddress: MEMO_PROGRAM_V1 }));
    expect(recs.length).toBeGreaterThan(0);
    const tx = recs[0]!.tx;
    expect(memosOf({ ...tx, instructions: [{ programIdIndex: 200, accounts: [], data: '' }] })).toEqual([]);
    expect(creditsFor(tx, 'nobody')).toEqual({ lamports: 0n, tokens: [] });
    expect(memosOf(tx)[0]?.startsWith(ANNOUNCEMENT_PREFIX)).toBe(true);
    const k = encodeAnnouncementMemo(alice.viewPublicKey, 1);
    expect(k.startsWith(ANNOUNCEMENT_PREFIX)).toBe(true);
  });
});

describe('Solana adapter surface', () => {
  it('chain ids, fees and mainnet guard', async () => {
    expect(solanaChainId('devnet')).toBe('sol-devnet');
    expect(await code(() => createSolanaAdapter({ cluster: 'mainnet' }))).toBe('CHAIN_DISABLED');
    expect(createSolanaAdapter({ cluster: 'mainnet', allowMainnet: true }).chainId).toBe('sol-mainnet');
    const a = createSolanaAdapter({ cluster: 'devnet' });
    expect(a.family).toBe('solana');
    expect(a.fees).toBe(SOLANA_FEES);
    expect(Object.values(SOLANA_FEES)).toEqual(['not_deployed', 'not_deployed', 'not_deployed']);
    expect(
      await code(() =>
        a.scan(
          { fromBlock: 0n },
          { viewingSecret: alice.viewSecret, spendingPublicKey: alice.spendPublicKey },
          new AbortController().signal,
        ),
      ),
    ).toBe('UNSUPPORTED');
  });
  it('parseRecipient canonicalises and enforces cluster', async () => {
    const a = createSolanaAdapter({ cluster: 'devnet' });
    const r = a.parseRecipient(aliceMeta);
    expect(r).toMatchObject({ family: 'solana', canonical: aliceMeta });
    expect(r.spendingPublicKey).toEqual(alice.spendPublicKey);
    const t = createSolanaAdapter({ cluster: 'testnet' });
    expect(await code(() => t.parseRecipient(aliceMeta))).toBe('NETWORK_MISMATCH');
  });
  it('buildPaymentRequest: native via RPC rent lookup, SPL, quotes and errors', async () => {
    const rpc = chainRpc([]);
    const a = createSolanaAdapter({ cluster: 'devnet', rpc, announcementIndexAddress: MEMO_PROGRAM });
    const req = a.buildPaymentRequest({
      chainId: 'sol-devnet',
      recipient: aliceMeta,
      asset: { kind: 'native' },
      amount: 1_000_000n,
    });
    expect(req).toMatchObject({
      family: 'solana',
      asset: 'native',
      grossAmount: 1_000_000n,
      netAmount: 1_000_000n,
      feeAmount: 0n,
    });
    const built = await req.build({ payer: payer.address, lifetime, rng: seededRng('adapter') });
    expect(built.tx.requiredSigners).toEqual([payer.address]);
    expect(rpc.calls.some((c) => c.method === 'getMinimumBalanceForRentExemption')).toBe(true);
    const low = a.buildPaymentRequest({
      chainId: 'sol-devnet',
      recipient: aliceMeta,
      asset: { kind: 'native' },
      amount: 5n,
    });
    expect(await code(() => low.build({ payer: payer.address, lifetime }))).toBe('BELOW_RENT_EXEMPT');

    const q = a.buildPaymentRequest(
      { chainId: 'sol-devnet', recipient: aliceMeta, asset: spl },
      { quotedTokenAmount: 5n },
    );
    expect(q.asset).toBe(mint);
    const b2 = await q.build({
      payer: payer.address,
      feePayer: sponsor.address,
      lifetime,
      payerTokenAccount: sponsor.address,
      rentExemptMinimum: 0n,
    });
    expect(b2.tx.requiredSigners).toEqual([sponsor.address, payer.address]);

    const noRpc = createSolanaAdapter({ cluster: 'devnet' });
    const r3 = noRpc.buildPaymentRequest({
      chainId: 'sol-devnet',
      recipient: aliceMeta,
      asset: { kind: 'native' },
      amount: 1_000_000n,
    });
    expect(await code(() => r3.build({ payer: payer.address, lifetime }))).toBe('INVALID_INPUT');
    expect(
      (await r3.build({ payer: payer.address, lifetime, rentExemptMinimum: 1n })).tx.requiredSigners,
    ).toHaveLength(1);

    expect(
      await code(() =>
        a.buildPaymentRequest({
          chainId: 'sol-mainnet',
          recipient: aliceMeta,
          asset: { kind: 'native' },
          amount: 1n,
        }),
      ),
    ).toBe('CHAIN_MISMATCH');
    expect(
      await code(() =>
        a.buildPaymentRequest({ chainId: 'sol-devnet', recipient: aliceMeta, asset: { kind: 'native' } }),
      ),
    ).toBe('INVALID_AMOUNT');
    expect(
      await code(() =>
        a.buildPaymentRequest({
          chainId: 'sol-devnet',
          recipient: aliceMeta,
          asset: { kind: 'native' },
          amount: 1n << 64n,
        }),
      ),
    ).toBe('INVALID_AMOUNT');
    expect(SYSTEM_PROGRAM).toBe('11111111111111111111111111111111');
  });
});
