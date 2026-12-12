import { describe, expect, it } from 'vitest';
import { createReceipt, PRESETS } from './disclose.js';
import { record } from './fixtures.testutil.js';
import { parseReceipt } from './parse.js';
import { verifyReceipt, type ChainLookupResult, type ChainVerifier } from './verify.js';

/** GP-C10 stress: >=10,000 mixed operations and bounded-concurrency isolation. Synthetic data only. */
const OPS = Number(process.env['C10_STRESS_OPS'] ?? 10000);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('GP-C10 unsigned receipt stress', () => {
  it(`runs ${OPS} mixed create/parse/verify operations without drift or leakage`, async () => {
    const full = await createReceipt(record(), PRESETS.full);
    const text = JSON.stringify(full);
    let confirmed = 0;
    for (let i = 0; i < OPS; i++) {
      const rec = await createReceipt(record(), i % 2 ? PRESETS.standard : PRESETS.full);
      const s = JSON.stringify(rec);
      expect(parseReceipt(s).ok).toBe(true);
      const bad = i % 3 === 0 ? s.replace('"v":1', '"v":2') : s;
      const rep = await verifyReceipt(bad);
      expect(rep.verdict).not.toBe('chain_confirmed');
      expect(rep.verdict).toBe(bad === s ? 'self_consistent_unverified' : 'invalid');
      if (rep.verdict === 'chain_confirmed') confirmed++;
    }
    expect(confirmed).toBe(0);
    // the original receipt is unchanged by thousands of operations
    expect(JSON.stringify(full)).toBe(text);
  });

  for (const concurrency of [2, 10, 25, 50]) {
    it(`isolates results at concurrency ${concurrency}`, async () => {
      const rec = await createReceipt(record(), PRESETS.full);
      const text = JSON.stringify(rec);
      const total = Math.max(500, concurrency * 20);
      let inFlight = 0;
      let peak = 0;
      const mk = (i: number): { verifier: ChainVerifier; expect: 'unavailable' | 'not_found' } => {
        const mode = i % 2 ? 'not_found' : 'unavailable';
        return {
          expect: mode,
          verifier: {
            lookup: async (): Promise<ChainLookupResult> => {
              inFlight++;
              peak = Math.max(peak, inFlight);
              await sleep(i % 5);
              inFlight--;
              return { status: mode };
            },
          },
        };
      };
      for (let start = 0; start < total; start += concurrency) {
        const batch = Array.from({ length: Math.min(concurrency, total - start) }, (_, k) => start + k);
        const out = await Promise.all(
          batch.map(async (i) => {
            const m = mk(i);
            return { m, rep: await verifyReceipt(text, { verifier: m.verifier }) };
          }),
        );
        for (const { m, rep } of out) {
          expect(rep.chain.status).toBe(m.expect);
          expect(rep.verdict).not.toBe('chain_confirmed');
        }
      }
      expect(peak).toBeLessThanOrEqual(concurrency);
      expect(peak).toBeGreaterThan(1);
    });
  }
});
