import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { assertShieldedAccounting, type ShieldedAccounting } from './shieldedAccounting.js';

const max = (1n << 256n) - 1n;
const sender: ShieldedAccounting = {
  amount: 1_000_000n,
  ratePpm: 101,
  liability: 'sender',
  input: 1_000_200n,
  recipient: 1_000_000n,
  fee: 101n,
  change: 99n,
};

describe('GP-CS D5 exact invoice-basis model', () => {
  it('accepts a four-decimal percentage billed to the sender with change', () => {
    expect(assertShieldedAccounting(sender)).toBeUndefined();
  });

  it('permits both endpoints, an exact single-unit fee, zero change and full uint256 input', () => {
    assertShieldedAccounting({
      amount: 10_000n,
      ratePpm: 100,
      liability: 'recipient',
      input: 10_000n,
      recipient: 9_999n,
      fee: 1n,
      change: 0n,
    });
    const fee = max / 51n;
    assertShieldedAccounting({
      amount: 50n * fee,
      ratePpm: 20_000,
      liability: 'sender',
      input: max,
      recipient: 50n * fee,
      fee,
      change: max % 51n,
    });
  });

  it('refuses unsupported terms before arithmetic', () => {
    for (const plan of [
      null,
      { ...sender, liability: 'split' },
      ...[99, 20_001, 100.1, NaN, Infinity, '101'].map((ratePpm) => ({ ...sender, ratePpm })),
    ]) {
      expect(() => assertShieldedAccounting(plan as ShieldedAccounting)).toThrow(
        expect.objectContaining({ code: 'INVALID_INPUT' }),
      );
    }
  });

  it('refuses dust, rounding in either direction, negative change and overflow even on balanced plans', () => {
    for (const plan of [
      { ...sender, amount: 0n, recipient: 0n, fee: 0n, input: 99n },
      { ...sender, amount: 1n, recipient: 1n, fee: 0n, input: 100n },
      { ...sender, amount: 1_000_001n, recipient: 1_000_001n, input: 1_000_201n },
      { ...sender, amount: 999_999n, recipient: 999_999n, input: 1_000_199n },
      { ...sender, input: 1_000_100n, change: -1n },
      { ...sender, input: max + 1n, change: max - 1_000_100n },
    ]) {
      expect(() => assertShieldedAccounting(plan)).toThrow(
        expect.objectContaining({ code: 'ACCOUNTING_MISMATCH' }),
      );
    }
  });

  it('requires bigint units throughout', () => {
    for (const key of ['amount', 'input', 'recipient', 'fee', 'change'] as const) {
      expect(() => assertShieldedAccounting({ ...sender, [key]: Number(sender[key]) })).toThrow(
        expect.objectContaining({ code: 'ACCOUNTING_MISMATCH' }),
      );
    }
  });

  it('checks 10,000 synthetic invoices against independent lots and rejects a corrupted allocation', () => {
    // One lot invoices a million units and pays exactly ratePpm units in fees.
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: max / 1_020_000n }),
        fc.integer({ min: 100, max: 20_000 }),
        fc.boolean(),
        fc.bigInt({ min: 0n, max }),
        fc.integer({ min: 0, max: 3 }),
        (lots, ratePpm, senderPays, spare, mutation) => {
          const rate = BigInt(ratePpm);
          const debit = lots * (senderPays ? 1_000_000n + rate : 1_000_000n);
          const recipient = lots * (senderPays ? 1_000_000n : 1_000_000n - rate);
          const fee = lots * rate;
          const change = spare % (max - debit + 1n);
          const plan: ShieldedAccounting = {
            amount: lots * 1_000_000n,
            liability: senderPays ? 'sender' : 'recipient',
            input: debit + change,
            recipient,
            fee,
            ratePpm,
            change,
          };
          assertShieldedAccounting(plan);
          const corruption: Partial<ShieldedAccounting>[] = [
            { fee: fee - 1n, change: change + 1n },
            { recipient: recipient - 1n, change: change + 1n },
            { change: change + 1n },
            { liability: senderPays ? 'recipient' : 'sender' },
          ];
          expect(() => assertShieldedAccounting({ ...plan, ...corruption[mutation] })).toThrow(
            expect.objectContaining({ code: 'ACCOUNTING_MISMATCH' }),
          );
        },
      ),
      { seed: 20_261_215, numRuns: 10_000 },
    );
  });
});
