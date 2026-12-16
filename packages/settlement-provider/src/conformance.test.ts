import { describe, expect, it } from 'vitest';
import { CONFORMANCE_CHECK_IDS, runProviderConformance } from './conformance.js';
import { SettlementError } from './errors.js';
import { SYNTHETIC_FIXTURES, createMockProvider } from './mock.js';
import type { SettlementProvider } from './provider.js';

const failed = async (p: SettlementProvider): Promise<string[]> =>
  (await runProviderConformance(p, SYNTHETIC_FIXTURES)).checks.filter((c) => c.status === 'fail').map((c) => c.id);
const reject = (code: 'CAPABILITY_BLOCKED'): (() => Promise<never>) => () => Promise.reject(new SettlementError(code, 'x'));

describe('runProviderConformance', () => {
  it('the synthetic MockProvider passes every check (shielded-pool-like shape: private transfer, no exit-to-origin)', async () => {
    const r = await runProviderConformance(createMockProvider(), SYNTHETIC_FIXTURES);
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(r.passed).toBe(true);
    expect(r.providerId).toBe('mock-synthetic');
    expect(r.checks.map((c) => c.id)).toEqual(CONFORMANCE_CHECK_IDS);
  });

  it('a deposit/withdraw/exit-to-origin shape with no private transfer also passes (ASP-gated-pool-like)', async () => {
    const p = createMockProvider({ capabilities: { 'private-transfer': 'unsupported', 'exit-to-origin': 'supported', 'relayed-submission': 'requires-external-service' } });
    expect(p.preparePrivateTransfer).toBeUndefined();
    expect(await failed(p)).toEqual([]);
  });

  it('a provider with a blocked capability passes when the method refuses', async () => {
    expect(await failed(createMockProvider({ capabilities: { withdrawal: 'blocked' } }))).toEqual([]);
  });

  it('a provider that ignores its declared submission modes fails', async () => {
    const mock = createMockProvider();
    const m = mock.capabilities(31337);
    const widened: SettlementProvider = { ...mock, capabilities: () => ({ ...m, deposit: { ...m.deposit, submissionModes: ['self-submission', 'relayed-submission'] } }) };
    expect(await failed(widened)).toEqual(['guarantees.valid', 'prepare.binding']);
    const narrowed = createMockProvider();
    const n = narrowed.capabilities(31337);
    const lies: SettlementProvider = { ...narrowed, capabilities: () => ({ ...n, withdrawal: { ...n.withdrawal, submissionModes: ['self-submission'] } }) };
    expect(await failed(lies)).toEqual(['capabilities.unsupported-explicit']);
  });

  it('runs with default fixtures', async () => {
    expect((await runProviderConformance(createMockProvider())).passed).toBe(true);
  });

  describe('catches broken providers', () => {
    const mock = createMockProvider();
    it('invalid descriptor: everything else is skipped', async () => {
      const r = await runProviderConformance({ ...mock, descriptor: { ...mock.descriptor, enabledByDefault: true as false } }, SYNTHETIC_FIXTURES);
      expect(r.passed).toBe(false);
      expect(r.checks[0]).toEqual({ id: 'descriptor.valid', status: 'fail', detail: 'ACTIVATION_REFUSED' });
      expect(r.checks.slice(1).every((c) => c.status === 'skip')).toBe(true);
    });

    it('method present for an unsupported capability, or a silent no-op guarantee', async () => {
      const ppLike = createMockProvider({ capabilities: { 'private-transfer': 'unsupported' } });
      expect(await failed({ ...ppLike, preparePrivateTransfer: mock.preparePrivateTransfer! })).toContain('capabilities.methods-match');
      expect(await failed({ ...ppLike, guarantees: (op, s) => mock.guarantees(op, s) })).toEqual(['capabilities.unsupported-explicit']);
    });

    it('blocked capability whose method still works', async () => {
      const blocked = createMockProvider({ capabilities: { withdrawal: 'blocked' } });
      expect(await failed({ ...blocked, prepareWithdrawal: mock.prepareWithdrawal! })).toEqual(['capabilities.blocked-refuse']);
      expect(await failed({ ...createMockProvider({ capabilities: { 'eligibility-check': 'blocked' } }), checkEligibility: mock.checkEligibility! })).toEqual(['capabilities.blocked-refuse']);
      expect(await failed({ ...createMockProvider({ capabilities: { 'balance-read': 'blocked' } }), readBalance: mock.readBalance! })).toEqual(['capabilities.blocked-refuse']);
      expect(await failed({ ...createMockProvider({ capabilities: { 'balance-read': 'blocked' } }), readBalance: reject('CAPABILITY_BLOCKED') })).toEqual([]);
    });

    it('forbidden wording or malformed matrix', async () => {
      const m = mock.capabilities(31337);
      const r = await failed({ ...mock, capabilities: () => ({ ...m, deposit: { ...m.deposit, reason: 'Anonymous deposits' } }) });
      expect(r).toContain('capabilities.matrix');
    });

    it('unbound or non-conserving prepared operations', async () => {
      const unbound: SettlementProvider = { ...mock, prepareDeposit: async (i) => ({ ...(await mock.prepareDeposit!(i)), intentDigest: 'sha256:' + '0'.repeat(64) }) };
      expect(await failed(unbound)).toEqual(['prepare.binding']);
      const thrower: SettlementProvider = { ...mock, prepareWithdrawal: () => Promise.reject(new TypeError('secret 0xdeadbeef')) };
      const r = await runProviderConformance(thrower, SYNTHETIC_FIXTURES);
      const binding = r.checks.find((c) => c.id === 'prepare.binding');
      expect(binding).toMatchObject({ status: 'fail' });
      expect(binding?.detail).not.toContain('deadbeef');
    });

    it('accepting mainnet, unsupported chains, out-of-bounds amounts, foreign intents or unknown assets', async () => {
      const lax: SettlementProvider = {
        ...mock,
        prepareDeposit: async (i) => mock.prepareDeposit!({ ...i, chainId: 31337, amount: i.amount > 0n && i.amount <= mock.descriptor.maxAmount ? i.amount : 1_000_000n, providerId: 'mock-synthetic', asset: SYNTHETIC_FIXTURES.asset.address }),
      };
      expect(await failed(lax)).toEqual(['prepare.refuses-mainnet', 'prepare.refuses-unsupported-chain', 'prepare.amount-bounds', 'prepare.wrong-provider', 'prepare.wrong-asset']);
    });

    it('eligibility, balance, availability and recovery shapes', async () => {
      expect(await failed({ ...mock, checkEligibility: () => Promise.resolve({ status: 'Valid', reason: '', source: '', checkedAt: 1 } as never) })).toEqual(['eligibility.shape']);
      expect(await failed({ ...mock, checkEligibility: () => Promise.resolve({ status: 'not-required', reason: 'r', source: 's', checkedAt: 1 }) })).toEqual(['eligibility.shape']);
      expect(await failed({ ...mock, readBalance: (q) => Promise.resolve({ ...q, spendable: -1n, pending: 0n, blocked: 0n }) })).toEqual(['balance.shape']);
      expect(await failed({ ...mock, availability: () => Promise.resolve({ status: 'up', reason: 'r', checkedAt: 1, dependsOn: [] } as never) })).toEqual(['availability.shape']);
      expect(await failed({ ...mock, recoveryRequirements: () => mock.recoveryRequirements().filter((r) => r.kind !== 'secret-material') })).toEqual(['recovery.requirements']);
      expect(await failed({ ...mock, descriptor: { ...mock.descriptor, runtime: ['bigint'] } })).toEqual(['descriptor.runtime']);
    });

    it('capabilities() throwing skips dependent checks instead of passing them', async () => {
      const r = await runProviderConformance({ ...mock, capabilities: () => { throw new Error('x'); } }, SYNTHETIC_FIXTURES);
      expect(r.checks.find((c) => c.id === 'capabilities.matrix')?.status).toBe('fail');
      expect(r.checks.filter((c) => c.status === 'skip').map((c) => c.id)).toContain('prepare.binding');
      expect(r.passed).toBe(false);
    });
  });
});
