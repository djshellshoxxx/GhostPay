import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { RailgunAdapter } from './adapter.js';
import { D1, D2, PROXY, S1, TOKEN, rig, shieldReceipt, transactCalldata } from './fakes.testutil.js';

// Fake Railgun wallet and chain. This checks adapter ABI/accounting boundaries, not Railgun proving or privacy.
const SEED = 0x52475354;

async function entry(amount: bigint, shield: bigint, unshield: bigint, broadcaster: bigint) {
  const t = rig({ fees: { shield, unshield } });
  const adapter = new RailgunAdapter(t.adapterDeps);
  const req = { ...t.req, amount };
  t.wallet.broadcasterFee = { feeToken: TOKEN, feeAmount: broadcaster };
  const quote = await adapter.quoteEntry(req);
  await adapter.prepareEntry(req, quote);
  const note = await adapter.recordEntry(req, quote, shieldReceipt({ from: S1, token: TOKEN, amount, shieldFeeBps: shield }));
  return { ...t, adapter, note };
}

describe('Railgun accounting composition stress (seed 0x52475354)', () => {
  it('quotes the same fee basis as execution when the broadcaster takes a nonzero fee', async () => {
    const t = await entry(1_000_100n, 0n, 100n, 100n);
    const quote = await t.adapter.quoteExit(t.note, { destination: D1, rootSeed: t.req.rootSeed });
    // The populated transaction unshields the note remainder after the broadcaster payment.
    const unshieldValue = t.note.depositedAmount - 100n;
    const expectedFee = 100n + unshieldValue * 100n / 10_000n;
    expect(quote.feeAmount).toBe(expectedFee);
    const result = await t.adapter.executeExit(t.note, quote, t.transport);
    expect(result.exitedAmount + result.feeAmount).toBe(t.note.depositedAmount);
    expect(result.exitedAmount).toBe(quote.netAmount);
  });

  it('valid quotes survive the complete entry→exit path: 64 seeded amount/fee combinations', async () => {
    await fc.assert(fc.asyncProperty(
      fc.bigInt({ min: 1_000_000n, max: 10_000_000_000n }), fc.integer({ min: 0, max: 100 }), fc.integer({ min: 0, max: 100 }), fc.integer({ min: 1, max: 1000 }),
      async (amount, shieldBps, unshieldBps, broadcasterFee) => {
        const t = await entry(amount, BigInt(shieldBps), BigInt(unshieldBps), BigInt(broadcasterFee));
        const q = await t.adapter.quoteExit(t.note, { destination: D1, rootSeed: t.req.rootSeed });
        const result = await t.adapter.executeExit(t.note, q, t.transport);
        expect(result.exitedAmount + result.feeAmount).toBe(t.note.depositedAmount);
        expect(result.exitedAmount).toBe(q.netAmount);
        expect(t.wallet.broadcasts).toHaveLength(1);
      },
    ), { seed: SEED, numRuns: 64, endOnFailure: true });
  }, 30_000);

  it('a substituted destination never broadcasts across 32 independent amounts, then the valid output still works', async () => {
    for (let run = 0; run < 32; run++) {
      const t = await entry(1_000_000n + BigInt((SEED + run * 7919) % 1_000_000), 0n, 0n, 100n);
      const q = await t.adapter.quoteExit(t.note, { destination: D1, rootSeed: t.req.rootSeed });
      t.wallet.unshieldTx = (a) => ({ to: PROXY, value: 0n, data: transactCalldata({ token: a.token, dest: D2, value: a.amount - 100n, chainId: a.chainId }) });
      await expect(t.adapter.executeExit(t.note, q, t.transport)).rejects.toMatchObject({ code: 'SDK_OUTPUT_REJECTED' });
      expect(t.wallet.broadcasts).toEqual([]);
      t.wallet.unshieldTx = undefined;
      await expect(t.adapter.executeExit(t.note, q, t.transport)).resolves.toMatchObject({ destination: D1, exitedAmount: q.netAmount });
      expect(t.wallet.broadcasts).toHaveLength(1);
    }
  }, 30_000);
});
