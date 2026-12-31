// Regression tests for the wave 5 review of the provider (GP-RAILGUN-01, W5-*). Each test carries its finding id and was written
// to fail on the code before its fix, unless its comment says that it is a control.
import { intentDigest } from '@ghostpay/settlement-provider';
import { decodeFunctionData } from 'viem';
import { describe, expect, it } from 'vitest';
import { railgunViewAbi } from './chain.js';
import { CAPTURE } from './fixtures.testutil.js';
import { contextOf, err, foreignTx, h32, hashOf, intentOf, pinned, submitted } from './remediation.testutil.js';
import { PROXY, TOKEN, authorizeReviewed, harness, lower, prepare, receiptOf, spendReceipt } from './testkit.testutil.js';
import { settlementErrorView } from './ui-model.js';

const captured = { deposit: CAPTURE.shield, transfer: CAPTURE.transfer, withdrawal: CAPTURE.unshield } as const;

describe('W5-REQUEST-4: a landed payment names the transaction that is on chain', () => {
  for (const op of ['deposit', 'transfer', 'withdrawal'] as const) {
    it(`W5-REQUEST-4: a ${op} that landed under another hash than the named one gives the hash on chain, also when it is asked again`, async () => {
      const a = await submitted(op, pinned);
      const rc = { ...receiptOf(captured[op]), blockNumber: a.chain.block };
      a.chain.receipts.set(hashOf(op), rc);
      if (op !== 'deposit') for (const n of captured[op].nullifiers) a.chain.spent.add(`0:${lower(n)}`);
      const named = { intentDigest: a.d, txHash: h32(0xbad) }; // the wallet replaced this transaction: it gets no receipt
      expect(await a.provider.reconcile(named)).toMatchObject({ status: 'included', transactionHash: hashOf(op) });
      a.chain.block += 5n;
      expect(await a.provider.reconcile(named)).toMatchObject({ status: 'confirmed', transactionHash: hashOf(op) });
      expect(await a.provider.reconcile(named)).toMatchObject({ status: 'confirmed', state: 'confirmed', transactionHash: hashOf(op) });
    });
  }
  it('V5-FIX-2 (control): a payment whose fee differs from the review names its transaction too, in each state', async () => {
    const s = await harness({ ...pinned, wallet: 'payee' });
    s.chain.fees = { ...s.chain.fees, unshieldFee: 24n }; // the transaction of the capture paid 25
    const i = intentOf('withdrawal');
    await authorizeReviewed(s, i, contextOf('withdrawal'));
    s.chain.receipts.set(hashOf('withdrawal'), { ...receiptOf(CAPTURE.unshield), blockNumber: s.chain.block });
    for (const n of CAPTURE.unshield.nullifiers) s.chain.spent.add(`0:${lower(n)}`);
    const named = { intentDigest: await intentDigest(i), txHash: h32(0xbad) };
    const flagged = { status: 'fee-discrepancy', feeCheck: 'discrepancy', transactionHash: hashOf('withdrawal') };
    expect(await s.provider.reconcile(named)).toMatchObject({ ...flagged, state: 'included' });
    s.chain.block += 5n;
    expect(await s.provider.reconcile(named)).toMatchObject({ ...flagged, state: 'confirmed' });
    expect(await s.provider.reconcile(named), 'from the record').toMatchObject({ ...flagged, state: 'confirmed' });
  });
  it('W5-REQUEST-4 (control): without its own transaction on chain a result names none', async () => {
    const a = await submitted('transfer', pinned);
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: h32(0xbad) })).not.toHaveProperty('transactionHash');
    const n = lower(CAPTURE.transfer.nullifiers[0] as string);
    a.chain.spent.add(`0:${n}`);
    a.chain.receipts.set(h32(0x77), spendReceipt(h32(0x77), a.chain.block, [[n, h32(3)]], [h32(8)]));
    a.chain.txs.set(h32(0x77), foreignTx(h32(0x77)));
    a.chain.block += 5n;
    const other = await a.provider.reconcile({ intentDigest: a.d });
    expect(other).toMatchObject({ status: 'failed', evidence: 'nullifier-spent' });
    expect(other).not.toHaveProperty('transactionHash');
  });
});

describe('W5-LEADS-2: a deposit of a token that the RAILGUN contract blocks is refused before the user pays', () => {
  it('W5-LEADS-2: no quote, no authorization and no approval, and the text names the contract', async () => {
    const s = await harness();
    const i = intentOf('deposit');
    const reviewed = await prepare(s.provider, i);
    s.chain.blocked.add(TOKEN);
    s.port.calls.length = 0;
    const e: unknown = await prepare(s.provider, i).catch((x: unknown) => x);
    expect(await err(Promise.reject(e as Error))).toBe('CAPABILITY_BLOCKED/TOKEN_BLOCKED');
    expect(settlementErrorView(e)).toMatchObject({ reason: 'TOKEN_BLOCKED', title: 'Token blocked', summary: 'The RAILGUN contract takes no new deposits of this token. Nothing was sent.' });
    // Blocked between the review and the click.
    expect(await err(s.provider.authorize(i, { ...contextOf('deposit'), reviewed }))).toBe('CAPABILITY_BLOCKED/TOKEN_BLOCKED');
    expect(s.port.calls).toEqual([]);
    expect(await s.guard.records()).toEqual([]);
  });
  it('W5-LEADS-2: the question names the token of the intent, and an answer that is no boolean is a failed read', async () => {
    const s = await harness();
    await prepare(s.provider, intentOf('deposit'));
    const asked = s.chain.calls.filter((c) => c.to === PROXY).map((c) => decodeFunctionData({ abi: railgunViewAbi, data: c.data })).filter((c) => c.functionName === 'tokenBlocklist');
    expect(asked.map((c) => c.args?.map((x) => lower(String(x))))).toEqual([[TOKEN]]);
    s.chain.garbage.add('tokenBlocklist');
    expect(await err(prepare(s.provider, intentOf('deposit')))).toBe('DEPENDENCY_UNAVAILABLE/RPC_UNAVAILABLE');
  });
  it('W5-LEADS-2 (control): the contract still lets a blocked token out, so transfers and withdrawals go on', async () => {
    for (const op of ['transfer', 'withdrawal'] as const) {
      const s = await harness({ wallet: op === 'withdrawal' ? 'payee' : 'payer' });
      s.chain.blocked.add(TOKEN);
      expect((await authorizeReviewed(s, intentOf(op), contextOf(op))).transactions).toHaveLength(1);
    }
  });
});
