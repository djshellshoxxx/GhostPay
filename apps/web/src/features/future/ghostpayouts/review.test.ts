import { describe, expect, it, vi } from 'vitest';
import { parseCsv } from '../../../../../../packages/merchant-billing/src/csv';
import { parseDecimal } from '../../../../../../packages/merchant-billing/src/money';
import { previewBatch, confirmBatch } from '../../../../../../packages/merchant-billing/src/payouts';
import { previewPayoutReview, confirmPayoutReview, type PayoutReviewInput } from './review';

const billing = { parseCsv, parseDecimal, previewBatch, confirmBatch };
const a = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
const b = '0x08210F9170F89Ab7658F0B5E3fF39b0E03C594D4';
const header = 'destination,amount,label';
const input: PayoutReviewInput = {
  csv: [header, a + ',1.234567,first', b + ',2,B', a + ',3,second'].join('\n'),
  chainId: 11155111, token: a, decimals: 6, duplicates: 'merge', feeQuoteId: 'quote-42', policyRevision: 'v1',
  limits: { minAmount: 1n, perRecipientMax: 2_000_000_000n, maxRecipients: 500, maxTotal: 2_000_000_000n },
};

describe('F07 local payout review', () => {
  it('preserves every original row under its recipient and confirms the exact local review', async () => {
    const result = await previewPayoutReview(input, billing);
    expect(result.ok).toBe(true);
    if (!result.ok) throw Error('fixture');
    const review = result.review;
    expect(review.totalAtomic).toBe('6234567');
    expect(review.mergedRows).toBe(1);
    expect(review.recipients.map(r => r.destination)).toEqual([a, b]);
    expect(review.recipients[0]).toMatchObject({ amountAtomic: '4234567', identityStatus: 'unverified', sourceRows: [
      { row: 2, destination: a, amountAtomic: '1234567', label: 'first' },
      { row: 4, destination: a, amountAtomic: '3000000', label: 'second' },
    ] });
    const confirm = vi.fn(confirmBatch);
    expect(await confirmPayoutReview(input, review.digest, { ...billing, confirmBatch: confirm })).toEqual(result);
    expect(confirm).toHaveBeenCalledTimes(1);
    for (const value of [review, review.recipients, review.recipients[0], review.recipients[0]?.sourceRows, review.recipients[0]?.sourceRows[0]]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
  });

  it('refuses changes even when billing’s merged hash would be identical', async () => {
    const result = await previewPayoutReview(input, billing);
    if (!result.ok) throw Error('fixture');
    const confirm = vi.fn(confirmBatch);
    for (const changed of [
      { csv: input.csv.replace('second', 'first') }, { csv: input.csv.replace(',2,B', ',2.0,B') },
      { csv: input.csv.replace(a + ',1.234567', a + ',2.234567').replace(a + ',3,', a + ',2,') },
      { csv: [header, a + ',1.234567,first', a + ',3,second', b + ',2,B'].join('\n') },
      { token: b }, { policyRevision: 'v2' }, { feeQuoteId: 'quote-43' },
      { limits: { ...input.limits, maxTotal: input.limits.maxTotal - 1n } },
    ]) {
      expect(await confirmPayoutReview({ ...input, ...changed }, result.review.digest, { ...billing, confirmBatch: confirm }))
        .toMatchObject({ ok: false, reason: 'review-changed' });
    }
    expect(confirm).not.toHaveBeenCalled();
  });

  it('rejects duplicates by default, refuses malformed inputs and bounds source rows before merging', async () => {
    const { duplicates: _merge, ...noMerge } = input;
    expect(_merge).toBe('merge');
    expect(await previewPayoutReview(noMerge, billing)).toMatchObject({ ok: false, reason: 'invalid-csv' });
    const rows = Array<string>(500).fill(a + ',0.000001,row');
    expect((await previewPayoutReview({ ...input, csv: [header, ...rows].join('\n') }, billing)).ok).toBe(true);
    for (const csv of [
      [header, ...rows, rows[0]].join('\n'), header + '\n' + a + ',1,' + 'a'.repeat(201),
      'a'.repeat(1_048_577), header + '\n' + a + ',1,=formula', header + '\n' + a + ',0,zero',
      header + '\n' + a + ',0.0000001,extra', header + '\n' + a + ',01,leading-zero',
      header + '\n' + a.toLowerCase() + ',1,unchecked',
    ]) expect(await previewPayoutReview({ ...input, csv }, billing)).toMatchObject({ ok: false, reason: 'invalid-csv' });
    expect(await previewPayoutReview({ ...input, limits: { ...input.limits, perRecipientMax: 4_000_000n } }, billing))
      .toMatchObject({ ok: false, reason: 'invalid-csv' });
  });

  it('requires valid limits, fee reference, policy and a matching allowlisted testnet asset', async () => {
    for (const changes of [
      { token: '0x' + '10'.repeat(20) }, { chainId: 1 }, { chainId: 84532 }, { decimals: 18 },
      { feeQuoteId: '' }, { policyRevision: 'v1\n' }, { duplicates: 'auto' as 'merge' },
      { limits: { ...input.limits, minAmount: -1n } }, { limits: { ...input.limits, maxTotal: 1n << 256n } },
      { limits: { ...input.limits, maxRecipients: Number.NaN } },
    ]) expect(await previewPayoutReview({ ...input, ...changes }, billing)).toMatchObject({ ok: false, reason: 'invalid-policy' });
  });

  it('never exposes a CSV value in public error details and caps the reported corrections', async () => {
    const row = 'SECRET DESTINATION,NaN,=SECRET LABEL';
    const result = await previewPayoutReview({ ...input, csv: [header, ...Array<string>(40).fill(row)].join('\n') }, billing);
    expect(result).toMatchObject({ ok: false, reason: 'invalid-csv' });
    if (result.ok || result.reason !== 'invalid-csv') throw Error('fixture');
    expect(result.issues).toHaveLength(10);
    expect(result.issues?.slice(0, 3)).toEqual([
      { row: 2, field: 'destination', code: 'invalid destination' }, { row: 2, field: 'amount', code: 'invalid amount' },
      { row: 2, field: 'label', code: 'invalid label' },
    ]);
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });

  it('has no mutable billing or caller references across the digest boundary', async () => {
    const first = await previewPayoutReview(input, billing);
    if (!first.ok) throw Error('fixture');
    const { chainId, token, decimals, limits } = input;
    const owned = previewBatch(input.csv, { chainId, token, decimals, limits, duplicates: 'merge' });
    if (!owned.ok) throw Error('fixture');
    const pending = confirmPayoutReview(input, first.review.digest, { ...billing, previewBatch: () => owned });
    const item = owned.items[0] as { destination: string; label: string; amount: bigint };
    item.destination = b;
    item.label = 'mutated after preview';
    item.amount = 99n;
    expect(await pending).toEqual(first);
    for (const digest of ['', first.review.digest.toUpperCase(), first.review.digest + '0']) {
      expect(await confirmPayoutReview(input, digest, billing)).toEqual({ ok: false, reason: 'review-changed' });
    }
  });

  it('agrees with independent per-recipient and total sums across 2,000 deterministic source rows', async () => {
    let seed = 20261210;
    for (let batch = 0; batch < 20; batch++) {
      const rows = [header];
      const sums = new Map<string, bigint>();
      for (let i = 0; i < 100; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const atomic = BigInt((seed >>> 4) % 999999 + 1);
        const destination = seed % 2 === 0 ? a : b;
        rows.push(destination + ',0.' + String(atomic).padStart(6, '0') + ',row' + i);
        sums.set(destination, (sums.get(destination) ?? 0n) + atomic);
      }
      const result = await previewPayoutReview({ ...input, csv: rows.join('\n') }, billing);
      if (!result.ok) throw Error('fixture batch ' + batch);
      expect(result.review.recipients.map(r => [r.destination, BigInt(r.amountAtomic)])).toEqual([...sums.entries()]);
      expect(BigInt(result.review.totalAtomic)).toBe([...sums.values()].reduce((x, y) => x + y, 0n));
    }
  });
});
