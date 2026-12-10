import { describe, expect, it, vi } from 'vitest';
import {
  MAX_FINDINGS,
  MAX_HISTORY_OBSERVATIONS,
  MAX_PLANNED_LEGS,
  P08_RULE_SET_VERSION,
  createLinkabilityAck,
  createLinkabilityProvider,
  verifyLinkabilityAck,
  type LinkFactsV1,
  type OperationContext,
} from './linkability.js';
import { A1, A2, A3 } from './fixtures.testutil.js';

const DIGEST_1 = `0x${'11'.repeat(32)}` as const;
const DIGEST_2 = `0x${'22'.repeat(32)}` as const;
const BLK_HASH = `0x${'aa'.repeat(32)}` as const;
const F1 = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as const;
const INT_HOP = '0xcccccccccccccccccccccccccccccccccccccccc' as const;
const FEE_RECIP = '0xdddddddddddddddddddddddddddddddddddddddd' as const;

function makeCtx(overrides: Partial<OperationContext> = {}): OperationContext {
  const ac = new AbortController();
  return {
    operationId: 'op-1',
    sessionEpoch: 1,
    signal: ac.signal,
    deadlineMs: 1_000_000,
    nowMs: () => 1_000,
    sessionFence: () => 'fence-1',
    profileId: 'default',
    ...overrides,
  };
}

function baseFacts(overrides: Partial<LinkFactsV1> = {}): LinkFactsV1 {
  return {
    version: 1,
    chainId: 'eip155:31337',
    planDigest: DIGEST_1,
    profileId: 'default',
    destinations: [{ legId: 'leg-1', address: A1 }],
    localHistory: [
      {
        refId: 'obs-unrelated',
        address: A3,
        provenance: 'local-rpc',
        profileId: 'default',
      },
    ],
    historyCoverage: 'complete',
    evidenceAsOf: { blockNumber: '100', blockHash: BLK_HASH },
    ...overrides,
  };
}

describe('P08 Local Payment Linkability Analysis (P08-A01..P08-A10)', () => {
  it('P08-A01: normalizes EVM addresses consistently while keeping chain namespaces distinct', async () => {
    const provider = createLinkabilityProvider();
    expect(provider.capability().moduleId).toBe('P08');

    const resSameChain = await provider.analyze(
      baseFacts({
        chainId: 'eip155:31337',
        destinations: [{ legId: 'leg-1', address: A1.toLowerCase() }],
        localHistory: [
          { refId: 'obs-1', address: A1.toLowerCase(), chainId: 'eip155:31337', provenance: 'local-rpc' },
        ],
      }),
      makeCtx(),
    );
    expect(resSameChain.ok).toBe(true);
    if (resSameChain.ok) {
      expect(resSameChain.value.some((f) => f.explanationCode === 'DESTINATION_REUSE')).toBe(true);
    }

    const resDiffChain = await provider.analyze(
      baseFacts({
        chainId: 'eip155:31337',
        destinations: [{ legId: 'leg-1', address: A1 }],
        localHistory: [
          { refId: 'obs-other-chain', address: A1, chainId: 'eip155:11155111', provenance: 'local-rpc' },
        ],
      }),
      makeCtx(),
    );
    expect(resDiffChain.ok).toBe(true);
    if (resDiffChain.ok) {
      expect(resDiffChain.value.some((f) => f.explanationCode === 'DESTINATION_REUSE')).toBe(false);
    }

    // Wrong mixed-case EIP-55 checksum fails closed
    const badCase = '0xAbCdEf0123456789AbCdEf0123456789AbCdEf01';
    const resBad = await provider.analyze(baseFacts({ destinations: [{ legId: 'leg-1', address: badCase }] }), makeCtx());
    expect(resBad).toEqual({ ok: false, code: 'INVALID_ADDRESS', retryable: false });
  });

  it('P08-A02: intentional repeated business use gets contextual disclosure notice instead of false reuse error', async () => {
    const provider = createLinkabilityProvider();
    const res = await provider.analyze(
      baseFacts({
        destinations: [{ legId: 'leg-biz', address: A1, repeatContext: 'intentional-business' }],
        localHistory: [{ refId: 'obs-biz', address: A1, provenance: 'local-vault' }],
      }),
      makeCtx(),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      const f = res.value.find((x) => x.explanationCode === 'INTENTIONAL_REPEAT_DISCLOSURE');
      expect(f).toBeDefined();
      expect(f?.severity).toBe('notice');
      expect(res.value.some((x) => x.explanationCode === 'DESTINATION_REUSE')).toBe(false);
    }
  });

  it('P08-A03: same-wallet consolidation and common funder produce stable evidence-linked findings', async () => {
    const provider = createLinkabilityProvider();
    const res = await provider.analyze(
      baseFacts({
        destinations: [
          { legId: 'leg-1', address: A1, payerAddress: A2, funderAddress: F1 },
          { legId: 'leg-2', address: A1, payerAddress: A3, funderAddress: F1 },
        ],
        localHistory: [
          { refId: 'obs-funder', address: F1, commonFunder: F1, provenance: 'local-rpc' },
        ],
      }),
      makeCtx(),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      const consol = res.value.find((x) => x.explanationCode === 'CONSOLIDATION_LINKAGE');
      const funder = res.value.find((x) => x.explanationCode === 'COMMON_FUNDER_LINKAGE');
      expect(consol?.severity).toBe('review-required');
      expect(consol?.evidenceRefs).toEqual(['leg-1', 'leg-2']);
      expect(funder?.severity).toBe('review-required');
      expect(funder?.evidenceRefs).toContain('obs-funder');
    }
  });

  it('P08-A04: missing or partial history reports UNKNOWN_HISTORY_COVERAGE rather than clean status', async () => {
    const provider = createLinkabilityProvider();
    const resEmpty = await provider.analyze(baseFacts({ localHistory: [], historyCoverage: 'missing' }), makeCtx());
    expect(resEmpty.ok).toBe(true);
    if (resEmpty.ok) {
      expect(resEmpty.value.length).toBeGreaterThan(0);
      expect(resEmpty.value[0]).toMatchObject({
        confidence: 'unknown',
        explanationCode: 'UNKNOWN_HISTORY_COVERAGE',
      });
    }
  });

  it('P08-A05: public intermediary hops, shielded exit boundary, and fee recipients retain truthful disclosures', async () => {
    const provider = createLinkabilityProvider();
    const res = await provider.analyze(
      baseFacts({
        destinations: [
          {
            legId: 'leg-exit',
            address: A1,
            viaPublicIntermediary: true,
            intermediaryAddresses: [INT_HOP],
            fromShieldedPoolExit: true,
            feeRecipientAddress: FEE_RECIP,
          },
        ],
      }),
      makeCtx(),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      const codes = new Set(res.value.map((x) => x.explanationCode));
      expect(codes.has('PUBLIC_INTERMEDIARY_HOP')).toBe(true);
      expect(codes.has('SHIELDED_EXIT_PUBLIC_BOUNDARY')).toBe(true);
      expect(codes.has('FEE_RECIPIENT_FINGERPRINT')).toBe(true);
    }
  });

  it('P08-A06: plan, evidence, or rule-set changes invalidate acknowledgement before consumer signing', async () => {
    const provider = createLinkabilityProvider();
    const facts = baseFacts();
    const res = await provider.analyze(facts, makeCtx());
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const ack = createLinkabilityAck(facts, res.value, 1700000000);
    expect(verifyLinkabilityAck(ack, facts, res.value)).toEqual({ valid: true });
    expect(verifyLinkabilityAck(ack, { ...facts, planDigest: DIGEST_2 }, res.value).valid).toBe(false);
    expect(verifyLinkabilityAck(ack, { ...facts, destinations: [{ legId: 'leg-1', address: A2 }] }, res.value).valid).toBe(false);
    expect(verifyLinkabilityAck({ ...ack, ruleSetVersion: '0.9.0' }, facts, res.value).valid).toBe(false);
    expect(ack.ruleSetVersion).toBe(P08_RULE_SET_VERSION);
  });

  it('P08-A07: imported history stays heuristic/unverified and reorged observations invalidate acks', async () => {
    const provider = createLinkabilityProvider();
    const factsImported = baseFacts({
      destinations: [{ legId: 'leg-imp', address: A1 }],
      localHistory: [{ refId: 'obs-imp', address: A1, provenance: 'imported' }],
    });
    const rImp = await provider.analyze(factsImported, makeCtx());
    expect(rImp.ok).toBe(true);
    if (rImp.ok) {
      const reuse = rImp.value.find((f) => f.explanationCode === 'DESTINATION_REUSE');
      expect(reuse?.confidence).toBe('heuristic');
      expect(rImp.value.some((f) => f.explanationCode === 'IMPORTED_HISTORY_UNVERIFIED')).toBe(true);
    }

    const factsReorg = baseFacts({
      destinations: [{ legId: 'leg-reorg', address: A1 }],
      localHistory: [{ refId: 'obs-reorg', address: A1, provenance: 'reorged' }],
    });
    const rReorg = await provider.analyze(factsReorg, makeCtx());
    expect(rReorg.ok).toBe(true);
    if (rReorg.ok) {
      expect(rReorg.value.some((f) => f.explanationCode === 'REORGED_OBSERVATION_INVALIDATED')).toBe(true);
      const ack = createLinkabilityAck(factsReorg, rReorg.value, 1700000000);
      expect(verifyLinkabilityAck(ack, factsReorg, rReorg.value)).toEqual({ valid: false, reason: 'REORG_INVALIDATED' });
    }
  });

  it('P08-A08: zero network calls occur and aliases/secrets are never echoed in outputs', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const provider = createLinkabilityProvider();
      const secretFacts = {
        ...baseFacts(),
        alias: 'Alice Secret Contact',
      } as unknown as LinkFactsV1;
      const res = await provider.analyze(secretFacts, makeCtx());
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe('SECRET_OR_ALIAS_FORBIDDEN');
      expect(JSON.stringify(res)).not.toContain('Alice Secret Contact');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('P08-A09: over-limit inputs refuse cleanly and findings exceeding 100 cap truncate deterministically', async () => {
    const provider = createLinkabilityProvider();
    const tooManyLegs = Array.from({ length: MAX_PLANNED_LEGS + 1 }, (_, i) => ({
      legId: `leg-${String(i)}`,
      address: A1,
    }));
    const rOverLegs = await provider.analyze(baseFacts({ destinations: tooManyLegs }), makeCtx());
    expect(rOverLegs).toEqual({ ok: false, code: 'LIMIT_EXCEEDED', retryable: false });

    const tooMuchHist = Array.from({ length: MAX_HISTORY_OBSERVATIONS + 1 }, (_, i) => ({
      refId: `obs-${String(i)}`,
      address: A3,
      provenance: 'local-rpc' as const,
    }));
    const rOverHist = await provider.analyze(baseFacts({ localHistory: tooMuchHist }), makeCtx());
    expect(rOverHist).toEqual({ ok: false, code: 'LIMIT_EXCEEDED', retryable: false });

    // > 100 distinct findings triggers deterministic truncation summary
    const manyReuseLegs = Array.from({ length: 120 }, (_, i) => ({
      legId: `leg-${String(i)}`,
      address: `0x${(0x1000 + i).toString(16).padStart(40, '0')}`,
      fromShieldedPoolExit: true,
    }));
    const rCap = await provider.analyze(baseFacts({ destinations: manyReuseLegs }), makeCtx());
    expect(rCap.ok).toBe(true);
    if (rCap.ok) {
      expect(rCap.value.length).toBe(MAX_FINDINGS);
      expect(rCap.value[rCap.value.length - 1]?.explanationCode).toBe('FINDINGS_TRUNCATED');
    }
  });

  it('P08-A10: abort, deadline expiry, lock/sessionFence or profile change rejects late results', async () => {
    const provider = createLinkabilityProvider();
    const ac = new AbortController();
    ac.abort();
    const rAbort = await provider.analyze(baseFacts(), makeCtx({ signal: ac.signal }));
    expect(rAbort).toEqual({ ok: false, code: 'CANCELLED', retryable: false });

    let fenceCalls = 0;
    const legs = Array.from({ length: 600 }, (_, i) => ({ legId: `leg-${String(i)}`, address: A1 }));
    const rFence = await provider.analyze(
      baseFacts({ destinations: legs }),
      makeCtx({
        sessionFence: () => {
          fenceCalls++;
          return fenceCalls > 1 ? 'locked' : 'fence-1';
        },
      }),
    );
    expect(rFence).toEqual({ ok: false, code: 'CANCELLED', retryable: false });

    const rDeadline = await provider.analyze(baseFacts(), makeCtx({ deadlineMs: 500, nowMs: () => 501 }));
    expect(rDeadline).toEqual({ ok: false, code: 'DEADLINE_EXCEEDED', retryable: true });
  });
});

describe('P08 edge validation, non-EVM namespaces, and error bounds', () => {
  it('supports allowed non-EVM testnet namespaces and rejects mainnet/malformed chains, getters, and oversized inputs', async () => {
    const provider = createLinkabilityProvider();
    const btcRes = await provider.analyze(
      {
        version: 1,
        chainId: 'btc:testnet',
        planDigest: DIGEST_1,
        destinations: [{ legId: 'leg-btc', address: 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', asset: 'BTC' }],
        localHistory: [{ refId: 'obs-btc', address: 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', role: 'funder', provenance: 'local-rpc' }],
      },
      makeCtx(),
    );
    expect(btcRes.ok).toBe(true);
    if (btcRes.ok) expect(btcRes.value.some((f) => f.explanationCode === 'DESTINATION_REUSE')).toBe(true);

    expect(await provider.analyze(baseFacts({ chainId: 'eip155:1' }), makeCtx())).toEqual({
      ok: false,
      code: 'CHAIN_NOT_ALLOWED',
      retryable: false,
    });
    expect(await provider.analyze(baseFacts({ chainId: 'eip155:bad' }), makeCtx())).toEqual({
      ok: false,
      code: 'CHAIN_NOT_ALLOWED',
      retryable: false,
    });
    expect(await provider.analyze(baseFacts({ chainId: 'btc:testnet', destinations: [{ legId: 'l', address: 'bad!' }] }), makeCtx())).toEqual({
      ok: false,
      code: 'INVALID_ADDRESS',
      retryable: false,
    });

    const throwingObj = { version: 1, chainId: 'eip155:31337', planDigest: DIGEST_1, localHistory: [], destinations: [] };
    Object.defineProperty(throwingObj, 'profileId', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    expect(await provider.analyze(throwingObj as unknown as LinkFactsV1, makeCtx())).toEqual({
      ok: false,
      code: 'INVALID_INPUT',
      retryable: false,
    });

    // > 4 MiB decoded input budget refusal (500 x 10KB strings? No, IDs max 64 -> huge asset or deep check via 1000 x huge intermediary/etc)
    expect(
      await provider.analyze(
        baseFacts({
          destinations: Array.from({ length: 10 }, (_, i) => ({
            legId: `leg-${String(i)}`,
            address: A1,
            intermediaryAddresses: Array.from({ length: 12_000 }, () => A2),
          })),
        }),
        makeCtx(),
      ),
    ).toEqual({ ok: false, code: 'LIMIT_EXCEEDED', retryable: false });
  });
});
