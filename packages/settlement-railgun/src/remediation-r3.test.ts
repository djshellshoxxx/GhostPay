// R3 regression tests for the third pass on the provider (GP-RAILGUN-01, AB2-R3-01 to 08). Each test carries its finding id
// and was written to fail on the code before its fix, unless its comment says that it is a control.
import { describe, expect, it } from 'vitest';
import { MAX_LOG_RANGE_BLOCKS } from './chain.js';
import { CAPTURE } from './fixtures.testutil.js';
import { authorizeReviewed, receiptOf } from './testkit.testutil.js';
import { contextOf, damage, err, hashOf, intentOf, submitted, variant, vaultOf } from './remediation.testutil.js';

const shieldHash = hashOf('deposit');

describe('AB2-R3-01: a repaired payload trusts the creation block only as far as the recovery module does', () => {
  const repaired = async (chain: Parameters<typeof variant>[1], head: bigint) => {
    const a = await submitted('deposit');
    const previous = await variant(await vaultOf(a), chain);
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: 1002n });
    a.chain.block = head;
    await damage(a);
    return { ...a, previous };
  };
  it('AB2-R3-01: a creation block after the first activity does not hide the deposit', async () => {
    const a = await repaired({ creationBlock: 5000, firstActivityBlock: 1002, lastActivityBlock: 1002 }, 20_000n);
    expect(await a.provider.reconcile({ intentDigest: a.d, previous: a.previous })).toMatchObject({ status: 'confirmed', state: 'confirmed' });
  });
  it('AB2-R3-01: where the search cannot reach the deposit it says so, and no second deposit starts without the acknowledgement', async () => {
    for (const chain of [{ creationBlock: 5000, firstActivityBlock: 1002, lastActivityBlock: 1002 }, { creationBlock: 5000, firstActivityBlock: null }]) {
      const a = await repaired(chain, 1002n + MAX_LOG_RANGE_BLOCKS);
      expect(await a.provider.reconcile({ intentDigest: a.d, previous: a.previous })).toMatchObject({ status: 'pending', evidence: 'log-range-too-large', abandonable: false });
      a.chain.block += 5n;
      expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
      expect(await err(authorizeReviewed(a, intentOf('deposit'), contextOf('deposit')))).toBe('RECONCILIATION_REQUIRED');
      expect(await a.provider.reconcile({ intentDigest: a.d, searchFromBlock: 1000 })).toMatchObject({ status: 'confirmed' });
    }
  });
  it('AB2-R3-01 (control): a creation block at or before the first activity is still where the search starts', async () => {
    const a = await submitted('deposit');
    const previous = await variant(await vaultOf(a), { creationBlock: 150_000, firstActivityBlock: 150_000, lastActivityBlock: 150_000 });
    a.chain.block = 200_000n;
    await damage(a);
    expect(await a.provider.reconcile({ intentDigest: a.d, previous })).toMatchObject({ status: 'pending', evidence: 'no-receipt' });
    expect(a.chain.logQueries.every((q) => q.fromBlock >= 150_000n)).toBe(true);
  });
});
