import { describe, expect, it } from 'vitest';
import { BUDGET, fc, propertyOptions, samples } from '../shared.js';
import { padWindow } from '../../../../packages/scan-source/src/window.js';
import { describeScanEvidence } from '../../../../packages/scan-source/src/evidence.js';
import { pirQuery, pirAnswer, pirReconstruct } from '../../../../packages/pir-two-server/src/xor.js';
import { validateServerPair } from '../../../../packages/pir-two-server/src/client.js';
import { encodeBhttpRequest, decodeBhttpRequest } from '../../../../packages/net-transport/src/bhttp.js';
import { newPipeline } from '../../../../packages/privacy-pipeline/src/build.js';
import { sanitizePipeline } from '../../../../packages/privacy-pipeline/src/serialize.js';
import { validate } from '../../../../packages/privacy-pipeline/src/validate.js';
import { createExecutor, createRun } from '../../../../packages/privacy-pipeline/src/executor.js';
import { FakeChain, FakeStore, FakeConfirmer, FakeProbe, allDrivers, makePorts } from '../../../../packages/privacy-pipeline/src/fakeDrivers.testutil.js';
import { pipe, fullCtx, ALL_CAPS } from '../../../../packages/privacy-pipeline/src/fixtures.testutil.js';
import { roundGross } from '../../../../packages/metadata-hardening/src/amounts.js';
import { planSchedule } from '../../../../packages/amount-blur/src/schedule.js';

function directReadRig(decline: boolean) {
  const chain = new FakeChain(); const store = new FakeStore(); const confirmer = new FakeConfirmer();
  if (decline) confirmer.decline.add('CP-5');
  const pipeline = pipe('payer', [{ kind: 'src.wallet' }, { kind: 'pay.submit' }], { layers: { verification: 'direct' } });
  const context = fullCtx(); const counters = { submits: 0 };
  const drivers = allDrivers({ chain }, counters, ['src.wallet', 'pay.submit']);
  const reads = { total: 0 };
  for (const driver of Object.values(drivers)) {
    const reconcile = driver.reconcile.bind(driver);
    driver.reconcile = async (view) => {
      if (driver.kind === 'pay.submit') reads.total += 1;
      return reconcile(view);
    };
  }
  const probe = new FakeProbe(); probe.caps = new Set(ALL_CAPS);
  const executor = createExecutor(makePorts({ drivers, store, confirmer, probe }));
  return { reads, start: () => executor.start(createRun(pipeline, context), new Set(validate(pipeline, context).requiredAcks)) };
}

describe('[wallet-rpc-disclosure] padded discovery and honest evidence', () => {
  it('aligned windows cover the exact requested interval and are idempotent', () => {
    fc.assert(fc.property(fc.bigInt({ min: 0n, max: 10n ** 12n }), fc.integer({ min: 0, max: 20_000 }),
      fc.integer({ min: 1, max: 512 }), (from, span, align) => {
        const to = from + BigInt(span); const padded = padWindow(from, to, align, 1024);
        expect(padded.from).toBeLessThanOrEqual(from); expect(padded.to).toBeGreaterThanOrEqual(to);
        expect(padded.from % BigInt(align)).toBe(0n); expect((padded.to + 1n) % BigInt(align)).toBe(0n);
        expect(padded.to - padded.from + 1n).toBeGreaterThanOrEqual(1024n);
        expect(padWindow(padded.from, padded.to, align, 1024)).toEqual(padded);
      }), propertyOptions('scan-window'));
  });
  it('proof capability flags cannot imply interval completeness', () => {
    for (const kind of ['range', 'indexer', 'pir2', 'light', 'quorum'] as const) {
      expect(describeScanEvidence({ kind, integrity: 'proof' }, { lightClient: { verifiesLogs: true } }).intervalCompleteness).toBe('unverified');
    }
  });
});

describe('[private-retrieval] PIR reconstruction, corruption and resource pressure', () => {
  it('independently XORed server answers reconstruct exactly the requested page', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 64 }), fc.integer({ min: 0, max: 255 }), (n, pick) => {
      const index = pick % n;
      const pages = Array.from({ length: n }, (_, i) => Uint8Array.from({ length: 64 }, (_, j) => (i * 7 + j) & 255));
      const { qA, qB } = pirQuery(n, index, (length) => new Uint8Array(length).fill(pick));
      const output = pirReconstruct(pirAnswer(pages, qA), pirAnswer(pages, qB));
      expect(output).toEqual(pages[index]);
      expect(Array.from(qA, (v, i) => v ^ qB[i]!)).toEqual(Array.from(qA, (_, i) => i === (index >> 3) ? 1 << (index & 7) : 0));
    }), propertyOptions('pir-reconstruct'));
  });
  it('rejects malformed shares and detects obvious same-operator topology', () => {
    for (const n of samples('pir-size', fc.integer({ min: 1, max: 256 }))) {
      expect(() => pirReconstruct(new Uint8Array(n), new Uint8Array(n + 1))).toThrow();
      expect(() => pirQuery(n, n)).toThrow();
    }
    expect(() => validateServerPair('https://a.example.test', 'https://b.example.test')).toThrow();
  });
});

describe('[light-quorum] separation of chain identity and completeness', () => {
  it('all combinations preserve unverified inclusion and completeness', () => {
    fc.assert(fc.property(fc.constantFrom('range', 'indexer', 'pir2', 'light', 'quorum'),
      fc.constantFrom('unverified', 'quorum', 'proof'), fc.boolean(), (kind, integrity, verifiesLogs) => {
        const evidence = describeScanEvidence({ kind, integrity }, { lightClient: { verifiesLogs } });
        expect(evidence.recordInclusion).toBe('unverified'); expect(evidence.intervalCompleteness).toBe('unverified');
        if (kind === 'quorum') expect(evidence.blockIdentity).not.toBe('verified');
      }), propertyOptions('evidence-flags'));
  });
});

describe('[network-transport] framing/mutation and accidental-egress guard', () => {
  it('round trips bounded messages and rejects nonzero trailing corruption', () => {
    fc.assert(fc.property(fc.uint8Array({ maxLength: 4096 }), (content) => {
      const request = { method: 'POST', scheme: 'https', authority: 'synthetic.invalid', path: '/rpc', headers: [] as const, content };
      const bytes = encodeBhttpRequest(request); expect(decodeBhttpRequest(bytes)).toEqual(request);
      const bad = new Uint8Array(bytes.length + 1); bad.set(bytes); bad[bytes.length] = 1;
      expect(() => decodeBhttpRequest(bad)).toThrow();
    }), propertyOptions('bhttp-framing'));
  });
  it('blocks the ambient fetch API and repeatedly rejects truncated framing', () => {
    expect(() => fetch('https://synthetic.invalid')).toThrow('QUALIFICATION_NETWORK_FORBIDDEN');
    const bytes = encodeBhttpRequest({ method: 'POST', scheme: 'https', authority: 'synthetic.invalid', path: '/', headers: [], content: new Uint8Array(20) });
    for (const cut of samples('bhttp-truncation', fc.integer({ min: 0, max: bytes.length - 2 }))) {
      expect(() => decodeBhttpRequest(bytes.slice(0, cut))).toThrow();
    }
  });
  it('blocks named and default HTTP transport entry points without making requests', async () => {
    const http = await import('node:http'); const https = await import('node:https');
    expect(() => http.request('http://synthetic.invalid')).toThrow('QUALIFICATION_NETWORK_FORBIDDEN');
    expect(() => http.default.request('http://synthetic.invalid')).toThrow('QUALIFICATION_NETWORK_FORBIDDEN');
    expect(() => https.default.get('https://synthetic.invalid')).toThrow('QUALIFICATION_NETWORK_FORBIDDEN');
  });
});

describe('[privacy-composition] strict execution boundaries and disclosure consent', () => {
  it('refuses unsupported chain and malformed plan fuzz without execution', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 100_000 }), (chainId) => {
      if ([31337, 84532, 11155111].includes(chainId)) return;
      expect(() => newPipeline({ id: 'test', role: 'payer', chain: { family: 'evm', chainId }, asset: 'erc20' })).toThrow();
    }), propertyOptions('pipeline-chain'));
    fc.assert(fc.property(fc.jsonValue(), (raw) => {
      const parsed = sanitizePipeline(raw);
      if (parsed) expect([31337, 84532, 11155111]).toContain(parsed.chain.family === 'evm' ? parsed.chain.chainId : -1);
    }), propertyOptions('pipeline-parser'));
  });
  it('requires zero direct reconciliation when CP-5 is declined, including start entry', async () => {
    const rig = directReadRig(true); const run = await rig.start();
    // Total calls catches both an absent prompt and a shown-but-ignored refusal.
    expect(rig.reads.total, 'direct reconciliation occurred despite CP-5 refusal policy').toBe(0);
    expect(run.status).not.toBe('completed');
  });
  it('positive control exercises the synthetic reconciler when CP-5 is not declined', async () => {
    const rig = directReadRig(false); const run = await rig.start();
    expect(rig.reads.total).toBeGreaterThan(0); expect(run.status).toBe('completed');
  });
});

describe('[metadata-policy] exact intent, integer bounds and schedule stress', () => {
  it('never changes exact-token economics and respects explicit rounding cap', () => {
    fc.assert(fc.property(fc.bigInt({ min: 1n, max: 1n << 128n }), fc.integer({ min: 0, max: 1000 }), (amount, bps) => {
      expect(roundGross(amount, { chainId: 31337, amountPolicyMode: 'fixed_token', maxSlippageBps: bps }).amount).toBe(amount);
      const adjusted = roundGross(amount, { chainId: 31337, amountPolicyMode: 'fiat_quote', maxSlippageBps: bps });
      expect(adjusted.amount).toBeGreaterThanOrEqual(amount);
      expect((adjusted.amount - amount) * 10_000n).toBeLessThanOrEqual(amount * BigInt(bps));
    }), propertyOptions('metadata-economics'));
  });
  it('repeated schedules remain increasing, bounded and reject impossible horizons', () => {
    const random = { getRandomValues: <T extends ArrayBufferView | null>(bytes: T): T => {
      if (bytes) new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).fill(0); return bytes;
    } };
    for (let i = 0; i < BUDGET.schedules; i += 1) {
      const k = 1 + i % 8;
      const due = planSchedule({ chainId: 31337, k, gapMinSec: 1, gapMaxSec: 2, horizonSec: 20, random });
      expect(due).toHaveLength(k); expect(due.at(-1)).toBeLessThanOrEqual(20_000);
      for (let j = 1; j < due.length; j += 1) expect(due[j]).toBeGreaterThan(due[j - 1]!);
    }
    expect(() => planSchedule({ chainId: 31337, k: 8, gapMinSec: 2, gapMaxSec: 2, horizonSec: 1, random })).toThrow();
  });
});
