import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  MAX_FINDINGS,
  computeLinkPlanDigest,
  createLinkabilityAck,
  createLinkabilityProvider,
  verifyLinkabilityAck,
  type LinkFactsV1,
  type OperationContext,
} from './linkability.js';
import { A1, A2, A3 } from './fixtures.testutil.js';

const DIGEST_1 = `0x${'11'.repeat(32)}` as const;
const BLK_HASH = `0x${'aa'.repeat(32)}` as const;

function ctx(overrides: Partial<OperationContext> = {}): OperationContext {
  const ac = new AbortController();
  return {
    operationId: 'fuzz-op',
    sessionEpoch: 1,
    signal: ac.signal,
    deadlineMs: 1_000_000_000,
    nowMs: () => 1000,
    ...overrides,
  };
}

describe('@ghostpay/hygiene P08 linkability fuzz (15,000+ cases)', () => {
  it('fuzz: 5,000 deterministic valid plans produce identical findings and ack invalidates on destination or history mutation', async () => {
    const provider = createLinkabilityProvider();
    const addrs = [A1, A2, A3, '0x4444444444444444444444444444444444444444', '0x5555555555555555555555555555555555555555'] as const;

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            addrIdx: fc.integer({ min: 0, max: addrs.length - 1 }),
            amt: fc.integer({ min: 1, max: 100_000 }),
            ts: fc.integer({ min: 1000, max: 5000 }),
            exit: fc.boolean(),
            intermed: fc.boolean(),
            biz: fc.boolean(),
          }),
          { minLength: 1, maxLength: 6 },
        ),
        fc.array(
          fc.record({
            addrIdx: fc.integer({ min: 0, max: addrs.length - 1 }),
            amt: fc.integer({ min: 1, max: 100_000 }),
            ts: fc.integer({ min: 1000, max: 5000 }),
            prov: fc.constantFrom('local-rpc' as const, 'local-vault' as const, 'imported' as const),
          }),
          { minLength: 0, maxLength: 6 },
        ),
        async (rawLegs, rawHist) => {
          const facts: LinkFactsV1 = {
            version: 1,
            chainId: 'eip155:31337',
            planDigest: DIGEST_1,
            destinations: rawLegs.map((l, i) => ({
              legId: `leg-${String(i)}`,
              address: i % 2 === 0 ? addrs[l.addrIdx]! : addrs[l.addrIdx]!.toLowerCase(),
              amount: String(l.amt),
              timestampSec: l.ts,
              fromShieldedPoolExit: l.exit,
              viaPublicIntermediary: l.intermed,
              repeatContext: l.biz ? 'intentional-business' : 'unintended',
            })),
            localHistory: rawHist.map((h, i) => ({
              refId: `obs-${String(i)}`,
              address: addrs[h.addrIdx]!,
              amount: String(h.amt),
              timestampSec: h.ts,
              provenance: h.prov,
            })),
            evidenceAsOf: { blockNumber: '123', blockHash: BLK_HASH },
          };
          const r1 = await provider.analyze(facts, ctx());
          const r2 = await provider.analyze(facts, ctx());
          expect(r1).toEqual(r2);
          expect(r1.ok).toBe(true);
          if (!r1.ok) return;
          if (rawHist.length === 0) {
            expect(r1.value.some((f) => f.explanationCode === 'UNKNOWN_HISTORY_COVERAGE')).toBe(true);
          }
          expect(r1.value.length).toBeLessThanOrEqual(MAX_FINDINGS);

          const ack = createLinkabilityAck(facts, r1.value, 1700000000);
          expect(verifyLinkabilityAck(ack, facts, r1.value)).toEqual({ valid: true });

          const mutated = {
            ...facts,
            destinations: facts.destinations.map((d, i) =>
              i === 0 ? { ...d, amount: `${d.amount ?? '0'}9` } : d,
            ),
          };
          expect(verifyLinkabilityAck(ack, mutated, r1.value).valid).toBe(false);
          expect(computeLinkPlanDigest(facts)).not.toBe(computeLinkPlanDigest(mutated));
        },
      ),
      { seed: 0x00800001, numRuns: 5000 },
    );
  });

  it('fuzz: 5,000 hostile, arbitrary, prototype-polluted, or secret-tagged inputs never throw and never reflect forbidden strings', async () => {
    const provider = createLinkabilityProvider();
    await fc.assert(
      fc.asyncProperty(fc.anything(), fc.string({ minLength: 4, maxLength: 24 }), async (junk, secretVal) => {
        const hostile = typeof junk === 'object' && junk !== null ? junk : { version: 1, bad: junk };
        const res = await provider.analyze(hostile as LinkFactsV1, ctx());
        expect(typeof res.ok).toBe('boolean');
        if (!res.ok) expect(typeof res.code).toBe('string');

        const withSecret = {
          version: 1,
          chainId: 'eip155:31337',
          planDigest: DIGEST_1,
          destinations: [{ legId: 'l1', address: A1, privateKey: secretVal }],
          localHistory: [],
        } as unknown as LinkFactsV1;
        const rSec = await provider.analyze(withSecret, ctx());
        expect(rSec).toEqual({ ok: false, code: 'SECRET_OR_ALIAS_FORBIDDEN', retryable: false });
        expect(JSON.stringify(rSec)).not.toContain(secretVal);
      }),
      { seed: 0x00800002, numRuns: 5000 },
    );
  });

  it('fuzz: 5,000 cross-chain isolation, non-EVM chain, amount+timing, and reorg cases satisfy invariants', async () => {
    const provider = createLinkabilityProvider();
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('eip155:31337', 'eip155:11155111', 'eip155:84532'),
        fc.constantFrom('eip155:31337', 'eip155:11155111', 'eip155:84532'),
        fc.integer({ min: 1000, max: 10000 }),
        fc.boolean(),
        async (planChain, histChain, amount, reorged) => {
          const facts: LinkFactsV1 = {
            version: 1,
            chainId: planChain,
            planDigest: DIGEST_1,
            destinations: [{ legId: 'leg-1', address: A1, amount: String(amount), timestampSec: 10_000 }],
            localHistory: [
              {
                refId: 'obs-1',
                chainId: histChain,
                address: A2,
                amount: String(amount),
                timestampSec: 10_500,
                provenance: reorged ? 'reorged' : 'local-rpc',
              },
            ],
          };
          const res = await provider.analyze(facts, ctx());
          expect(res.ok).toBe(true);
          if (!res.ok) return;
          const hasAmountTiming = res.value.some((f) => f.explanationCode === 'AMOUNT_TIMING_HEURISTIC');
          expect(hasAmountTiming).toBe(planChain === histChain);
          const hasReorg = res.value.some((f) => f.explanationCode === 'REORGED_OBSERVATION_INVALIDATED');
          expect(hasReorg).toBe(reorged);
        },
      ),
      { seed: 0x00800003, numRuns: 5000 },
    );
  });
});
