import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { DEFAULT_ACTIVATION, MAX_APPROVAL_SECONDS, assertActivated, evaluateActivation, type OwnerApprovalRecord } from './activation.js';
import { SettlementError } from './errors.js';
import { MAINNET_CHAIN_IDS } from './network.js';
import { validateDescriptor, type ProviderDescriptor } from './provider.js';

const NOW = 1_800_000_000;
const D: ProviderDescriptor = validateDescriptor({
  id: 'example-provider', family: 'mock', version: '0.1.0', interfaceVersion: 1, maturity: 'research', enabledByDefault: false,
  chainIds: [31337, 11155111], maxAmount: 10n ** 30n, eligibilityNotRequiredOn: [], runtime: ['bigint'],
  requiredFeeKinds: { deposit: [], 'private-transfer': [], withdrawal: [], 'exit-to-origin': [] }, provenance: ['synthetic'],
});
const OK: OwnerApprovalRecord = { approvalId: 'owner-2026-12-16-a', scope: 'example-provider', chainIds: [31337], expiresAt: NOW + 3600 };
const code = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof SettlementError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
};

describe('activation policy', () => {
  it('is disabled by default: no approval record means disabled', () => {
    expect(DEFAULT_ACTIVATION.enabled).toBe(false);
    expect(evaluateActivation(D, 31337, undefined, NOW)).toEqual(DEFAULT_ACTIVATION);
    expect(code(() => assertActivated(D, 31337, undefined, NOW))).toBe('PROVIDER_DISABLED');
    expect(D.enabledByDefault).toBe(false);
    expect(code(() => validateDescriptor({ ...D, enabledByDefault: true }))).toBe('ACTIVATION_REFUSED');
  });

  it('enables only for an in-scope, unexpired owner approval naming this testnet chain', () => {
    expect(evaluateActivation(D, 31337, OK, NOW)).toEqual({ enabled: true, reason: 'owner approval in force', approvalId: OK.approvalId });
    expect(() => assertActivated(D, 31337, OK, NOW)).not.toThrow();
  });

  it('refuses wrong scope, chain, expiry, overlong validity, malformed records and test doubles off the local chain', () => {
    const refused = (a: unknown, chainId = 31337, d = D): string => code(() => assertActivated(d, chainId, a as OwnerApprovalRecord, NOW));
    expect(refused({ ...OK, scope: 'other' })).toBe('ACTIVATION_REFUSED');
    expect(refused(OK, 11155111)).toBe('ACTIVATION_REFUSED');
    expect(refused({ ...OK, chainIds: [84532] }, 84532)).toBe('ACTIVATION_REFUSED');
    expect(refused({ ...OK, expiresAt: NOW })).toBe('ACTIVATION_REFUSED');
    expect(refused({ ...OK, expiresAt: NOW + MAX_APPROVAL_SECONDS + 1 })).toBe('ACTIVATION_REFUSED');
    expect(refused({ ...OK, approvalId: 'x' })).toBe('ACTIVATION_REFUSED');
    expect(refused({ ...OK, chainIds: 'all' })).toBe('ACTIVATION_REFUSED');
    expect(refused(null)).toBe('ACTIVATION_REFUSED');
    expect(refused({ ...OK, chainIds: [11155111] }, 11155111, { ...D, maturity: 'test-double' })).toBe('ACTIVATION_REFUSED');
    expect(code(() => assertActivated(D, 31337, OK, Number.NaN))).toBe('ACTIVATION_REFUSED');
  });

  it('never activates on a mainnet, even with an approval that lists it', () => {
    for (const id of MAINNET_CHAIN_IDS) {
      expect(code(() => assertActivated(D, id, { ...OK, chainIds: [id] }, NOW))).toBe('MAINNET_REFUSED');
      expect(code(() => assertActivated(D, 31337, { ...OK, chainIds: [31337, id] }, NOW))).toBe('MAINNET_REFUSED');
    }
  });

  it('property: without a valid approval the decision is always disabled', () => {
    fc.assert(
      fc.property(fc.anything(), fc.integer({ min: 1, max: 2 ** 40 }), fc.constantFrom(1, 31337, 11155111, 84532, 8453), (a, now, chainId) => !evaluateActivation(D, chainId, a as never, now).enabled),
      { seed: 0xac71, numRuns: 1000 },
    );
  });
});
