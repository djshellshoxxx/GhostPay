import { expect, it } from 'vitest';
import { POLICY_REVISION, reviewTiming } from './index.js';

// Deterministic differential corpus. The oracle does arithmetic in BigInt on
// absolute instants; implementation does Number arithmetic on relative offsets.
it('matches a BigInt timing oracle for 100,000 seeded bounded proposals', () => {
  let seed = 0x11f0c;
  const draw = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
  let accepts = 0;
  const maximum = BigInt(Number.MAX_SAFE_INTEGER);
  for (let index = 0; index < 100_000; index++) {
    const start = index % 11 === 0 ? maximum - 100n : BigInt(draw(100_000));
    const count = 1 + draw(8);
    const nominal = Array.from({ length: count }, (_, i) => i * 20 + draw(9));
    const actual = nominal.map(offset => Math.max(0, offset + draw(13) - 6));
    const bound = (n: number) => Number(start + BigInt(n) > maximum ? maximum : start + BigInt(n));
    const latest = bound(draw(240)), invoice = bound(1 + draw(250)), quote = bound(1 + draw(250));
    const earliest = bound(draw(5)), now = Number(start), jitter = draw(12);
    const proposal = { revision: POLICY_REVISION, chainId: 31337, operationDigest: 'sha256:' + '0'.repeat(64),
      startMs: Number(start), earliestMs: earliest, latestMs: latest, invoiceExpiresAtMs: invoice, quoteExpiresAtMs: quote,
      maxJitterMs: jitter, nominalOffsetsMs: nominal, sampledOffsetsMs: actual };
    const validInstant = (offset: number) => {
      const time = start + BigInt(offset);
      return time >= BigInt(earliest) && time <= BigInt(latest) && time < BigInt(invoice) && time < BigInt(quote);
    };
    const valid = actual.every((offset, i) => (i === 0 || offset > actual[i - 1]!) &&
      validInstant(offset) && validInstant(nominal[i]!) &&
      offset >= nominal[i]! - jitter && offset <= nominal[i]! + jitter);
    let observed: readonly number[] | undefined;
    try { observed = reviewTiming(JSON.stringify(proposal), now).dueAtMs; } catch (e) {
      if (!(e instanceof Error) || !['INVALID_PLAN', 'OUTSIDE_WINDOW', 'EXPIRED'].includes(e.message)) throw e;
    }
    if (valid !== (observed !== undefined)) throw Error('timing oracle disagreed at synthetic case ' + index);
    if (observed) {
      accepts++;
      if (observed.some((time, i) => BigInt(time) !== start + BigInt(actual[i]!))) throw Error('due time mismatch at case ' + index);
    }
  }
  expect(accepts).toBeGreaterThan(10_000);
  expect(accepts).toBeLessThan(90_000);
}, 60_000);
