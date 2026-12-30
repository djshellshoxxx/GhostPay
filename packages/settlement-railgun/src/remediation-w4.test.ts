// Regression tests for the wave 4 review of the provider (GP-RAILGUN-01, W4-FUNDS-*, W4-GATES-1). Each test carries its finding
// id and was written to fail on the code before its fix, unless its comment says that it is a control.
import { readFileSync, readdirSync } from 'node:fs';
import { createIntent, createNetworkPolicy, SYNTHETIC_TUSD, type SettlementIntent } from '@ghostpay/settlement-provider';
import { decodeFunctionData, getAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { MAX_LOG_RANGE_BLOCKS, erc20ViewAbi } from './chain.js';
import { CAPTURE } from './fixtures.testutil.js';
import { contextOf, err, foreignTx, h32, hashOf, intentOf, limitRange, pinned, submitted, type Op } from './remediation.testutil.js';
import { DEPOSITOR, EXIT, FIX, NOW, TOKEN, authorizeReviewed, harness, lower, prepare, receiptOf, spendReceipt } from './testkit.testutil.js';
import { reconcileView, settlementErrorView } from './ui-model.js';
import { VERIFIER_KAT } from './verifier-kat.js';

const captured = { deposit: CAPTURE.shield, transfer: CAPTURE.transfer, withdrawal: CAPTURE.unshield } as const;
type Pending = Awaited<ReturnType<typeof submitted>>;
/** The own transaction of `a` is mined in `block`. Its hash never reached the provider. */
function mine(a: Pending, block: bigint): void {
  a.chain.receipts.set(hashOf(a.op), { ...receiptOf(captured[a.op]), blockNumber: block });
  if (a.op !== 'deposit') for (const n of captured[a.op].nullifiers) a.chain.spent.add(`0:${lower(n)}`);
}

describe('W4-FUNDS-1: a withdrawal to a token contract is refused', () => {
  const to = (recipient: string): SettlementIntent => createIntent({
    providerId: 'railgun-v2', operation: 'withdrawal', submission: 'self-submission', chainId: 31337, asset: TOKEN, amount: 100_000n, recipient, createdAt: NOW, expiresAt: NOW + 600,
  });
  it('W4-FUNDS-1: no quote to the own token or to another token of the policy, in any letter case', async () => {
    const s = await harness({ wallet: 'payee' });
    for (const token of [TOKEN, SYNTHETIC_TUSD.address]) {
      for (const spelled of [token, getAddress(token)]) expect(await err(prepare(s.provider, to(spelled)))).toBe('RECIPIENT_INVALID/RECIPIENT_INVALID');
    }
  });
  it('W4-FUNDS-1: no authorization either, with a quote from a provider whose policy does not list that token (V4P-4)', async () => {
    const s = await harness({ wallet: 'payee' });
    const narrow = await harness({ wallet: 'payee', policy: createNetworkPolicy({ chainIds: [31337], assets: [FIX] }) });
    for (const spelled of [SYNTHETIC_TUSD.address, getAddress(SYNTHETIC_TUSD.address)]) {
      const i = to(spelled); // one intent: another one has another digest and is refused before its recipient is read
      const reviewed = await prepare(narrow.provider, i);
      expect(await err(s.provider.authorize(i, { ...contextOf('withdrawal'), reviewed }))).toBe('RECIPIENT_INVALID/RECIPIENT_INVALID');
    }
    expect(s.port.calls).toEqual([]);
    expect(await s.guard.records()).toEqual([]);
  });
  it('W4-FUNDS-1 (control): a public address that is no token still works, and the text names token contracts', async () => {
    const s = await harness({ wallet: 'payee' });
    expect((await prepare(s.provider, to(EXIT))).operation).toBe('withdrawal');
    const e: unknown = await prepare(s.provider, to(TOKEN)).catch((x: unknown) => x);
    expect(settlementErrorView(e).summary).toMatch(/token contract/);
  });
});

describe('W4-FUNDS-2: a payment outside the first search window is found without its hash', () => {
  for (const op of ['transfer', 'withdrawal', 'deposit'] as const satisfies readonly Op[]) {
    it(`W4-FUNDS-2: a ${op} mined up to minConfirmations blocks below the recorded block is confirmed`, async () => {
      for (const below of [1n, 3n]) {
        const a = await submitted(op, pinned);
        mine(a, a.chain.block - below);
        a.chain.block += 10n;
        expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'confirmed', state: 'confirmed', abandonable: false });
      }
    });
  }
  it('W4-FUNDS-2: a deposit mined below the recorded block cannot be abandoned, and one at block 0 does not break the search', async () => {
    const a = await submitted('deposit', pinned);
    mine(a, a.chain.block - 2n);
    a.chain.block += 10n;
    expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true, acknowledgeUnsearched: true }))).toBe('RECONCILIATION_REQUIRED');
    const chain = new (await import('./testkit.testutil.js')).FakeChain();
    chain.block = 1n;
    const b = await submitted('deposit', { ...pinned, chain });
    b.chain.block = 9n;
    expect(await b.provider.reconcile({ intentDigest: b.d })).toMatchObject({ status: 'pending', evidence: 'no-receipt', abandonable: true });
    expect(b.chain.logQueries.map((q) => q.fromBlock).sort()).toEqual([0n, 1n]);
  });
  for (const op of ['deposit', 'transfer'] as const) {
    it(`W4-FUNDS-2: the first window of a ${op} still ends where it did, 100,000 blocks from the submission (V4P-1)`, async () => {
      for (const late of [MAX_LOG_RANGE_BLOCKS - 3n, MAX_LOG_RANGE_BLOCKS - 1n]) {
        for (const wait of [2n, 450_000n]) {
          const a = await submitted(op, pinned);
          mine(a, a.chain.block + late);
          a.chain.block += late + wait;
          expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true, acknowledgeUnsearched: true }))).toBe('RECONCILIATION_REQUIRED');
          expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'confirmed', state: 'confirmed' });
        }
      }
    });
  }
  it('W4-FUNDS-2: when the blocks below the submission cannot be read, a deposit is not called absent, and one in the window is still found', async () => {
    const cut = async () => {
      const a = await submitted('deposit', pinned);
      const [from, base] = [a.chain.block, a.chain.getLogs.bind(a.chain)];
      a.chain.getLogs = (q) => (q.fromBlock < from ? Promise.reject(new Error('refused')) : base(q));
      return a;
    };
    const a = await cut();
    a.chain.block += 10n;
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'pending', evidence: 'log-range-too-large', abandonable: false });
    const b = await cut();
    mine(b, b.chain.block + 1n);
    b.chain.block += 10n;
    expect(await b.provider.reconcile({ intentDigest: b.d })).toMatchObject({ status: 'confirmed' });
  });
  it('W4-FUNDS-2: a named start block up to the submission block covers the blocks below it too, a later one does not (V4P-5)', async () => {
    const a = await submitted('deposit', pinned);
    const at = Number(a.chain.block);
    a.chain.block += 10n;
    for (const searchFromBlock of [at - 3, at - 1, at]) {
      expect(await a.provider.reconcile({ intentDigest: a.d, searchFromBlock })).toMatchObject({ status: 'pending', evidence: 'no-receipt', abandonable: true });
    }
    expect(await a.provider.reconcile({ intentDigest: a.d, searchFromBlock: at + 1 })).toMatchObject({ status: 'pending', evidence: 'log-range-too-large', abandonable: false });
    mine(a, BigInt(at) - 1n);
    expect(await a.provider.reconcile({ intentDigest: a.d, searchFromBlock: at })).toMatchObject({ status: 'confirmed' });
  });
  for (const op of ['transfer', 'withdrawal'] as const) {
    it(`W4-FUNDS-2: a ${op} that the wallet sent long after the first window is confirmed`, async () => {
      const M = MAX_LOG_RANGE_BLOCKS;
      // [blocks after the submission, blocks until the check]. V4P-3: M is the first block after the first window. The newest window
      // ends M - 1 blocks below the head, so the waits M - 1 and M are on both sides of its lower end, and 2M - 1 and 2M of the next one.
      for (const [late, wait] of [[M, 2n], [M, M - 1n], [M, 330_000n], [M + 10n, 20n], [150_000n, 200_000n], [250_000n, M - 1n], [250_000n, M], [250_000n, 2n * M - 1n], [250_000n, 2n * M]] as const) {
        const a = await submitted(op, pinned);
        mine(a, a.chain.block + late);
        a.chain.block += late + wait;
        expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'confirmed', state: 'confirmed' });
      }
    });
  }
  it('W4-FUNDS-2: another payment that spent the notes late ends this one as failed, and one that is not final changes nothing', async () => {
    const a = await submitted('transfer', pinned);
    const T = h32(0x77);
    const n = lower(CAPTURE.transfer.nullifiers[0] as string);
    a.chain.block += 150_000n;
    a.chain.spent.add(`0:${n}`);
    a.chain.receipts.set(T, spendReceipt(T, a.chain.block, [[n, h32(3)]], [h32(8)]));
    a.chain.txs.set(T, foreignTx(T));
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'needs-scan', state: 'submitted', evidence: 'nullifier-spent' });
    a.chain.block += 5n;
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'failed', state: 'failed' });
  });
  it('W4-FUNDS-2: the late search is bounded, stops at an RPC that does not serve logs, and leaves out a named start block', async () => {
    const lost = async () => {
      const a = await submitted('transfer', pinned);
      a.chain.spent.add(`0:${lower(CAPTURE.transfer.nullifiers[0] as string)}`);
      a.chain.block += 3_000_000n;
      a.chain.logQueries.length = 0;
      return a;
    };
    const want = { status: 'needs-scan', evidence: 'nullifier-spent', abandonable: false };
    const a = await lost();
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject(want);
    expect(a.chain.logQueries.length).toBe(5 * 20 + 1); // five windows, and the blocks below the submission
    a.chain.logQueries.length = 0;
    expect(await a.provider.reconcile({ intentDigest: a.d, searchFromBlock: 0 })).toMatchObject(want);
    expect(a.chain.logQueries.length).toBe(20);
    const b = await lost();
    b.chain.down.add('getLogs');
    expect(await b.provider.reconcile({ intentDigest: b.d })).toMatchObject(want);
    expect(b.chain.logQueries.length).toBeLessThan(30);
    const c = await lost();
    limitRange(c.chain, 10); // the query budget ends in the first late window: no other one is started
    expect(await c.provider.reconcile({ intentDigest: c.d })).toMatchObject(want);
    expect(c.chain.logQueries.length).toBeLessThanOrEqual(512);
  });
  it('W4-FUNDS-2: when the spender stays unknown, the next step names a way that does not repeat the same search', () => {
    const v = reconcileView({ intentDigest: `sha256:${'a'.repeat(64)}`, status: 'needs-scan', state: 'submitted', evidence: 'nullifier-spent', abandonable: false, feeCheck: 'not-applicable' });
    expect(v.nextAction).toMatch(/Restore from the chain/);
  });
});

describe('W4-FUNDS-3: a deposit needs the tokens in the public wallet', () => {
  it('W4-FUNDS-3: one unit short is refused before the journal, the engine and the approval', async () => {
    for (const allowance of [0n, 1_000_000n]) {
      const s = await harness();
      s.chain.allowance = allowance;
      s.chain.tokenBalance = 999_999n;
      const e: unknown = await authorizeReviewed(s, intentOf('deposit'), contextOf('deposit')).catch((x: unknown) => x);
      expect(await err(Promise.reject(e as Error))).toBe('AMOUNT_OUT_OF_BOUNDS/INSUFFICIENT_BALANCE');
      expect(settlementErrorView(e).summary).toMatch(/public wallet/);
      expect(await s.guard.records()).toEqual([]);
      expect(s.port.calls).not.toContain('populateShield');
      // V4P-2: the balance is that of the paying wallet, read from the token of the intent.
      const read = s.chain.calls.filter((c) => c.to === TOKEN).map((c) => decodeFunctionData({ abi: erc20ViewAbi, data: c.data })).filter((c) => c.functionName === 'balanceOf');
      expect(read.map((c) => c.args?.map((x) => lower(String(x))))).toEqual([[DEPOSITOR]]);
    }
  });
  it('W4-FUNDS-3: the exact amount passes, and an answer that is no number is a failed read', async () => {
    const s = await harness();
    s.chain.tokenBalance = 1_000_000n;
    expect((await authorizeReviewed(s, intentOf('deposit'), contextOf('deposit'))).transactions).toHaveLength(2);
    const g = await harness();
    g.chain.garbage.add('balanceOf');
    expect(await err(authorizeReviewed(g, intentOf('deposit'), contextOf('deposit')))).toBe('DEPENDENCY_UNAVAILABLE/RPC_UNAVAILABLE');
    expect(await g.guard.records()).toEqual([]);
  });
});

describe('W4-GATES-1: copies of the official 01x02 verification key', () => {
  it('W4-GATES-1 (guard): only the three files that the documents name hold the key', () => {
    const src = new URL('./', import.meta.url);
    const holds = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => /\.(?:[cm]?[jt]s|json)$/.test(f) && readFileSync(new URL(f, src), 'utf8').includes(VERIFIER_KAT.vkey.vk_alpha_1[0] as string));
    expect(holds.sort()).toEqual(['fixtures/anvil-capture.json', 'runtime/protocol.vectors.json', 'verifier-kat.ts']);
  });
});
