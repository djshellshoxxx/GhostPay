import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { evaluateActivation } from './activation.js';
import { authorizes } from './eligibility.js';
import { SettlementError } from './errors.js';
import { assertDisclosureComplete, validateFeeDisclosure } from './fees.js';
import { validateIntent } from './lifecycle.js';
import { createMockProvider } from './mock.js';
import { canonicalAddress, createNetworkPolicy, parseAmount } from './network.js';
import { assertPreparedOperation, validateCapabilityMatrix, validateDescriptor, validateGuarantees } from './provider.js';
import { checkRecoveryInventory, validateRequirements } from './recovery.js';
import { assertRuntime } from './runtime.js';

const mock = createMockProvider();
const anyInput = fc.anything({ withBigInt: true, withNullPrototype: true, withTypedArray: true, withSparseArray: true, maxDepth: 3 });
const intentLike = fc.record({
  version: fc.constantFrom(1, 2, '1'), id: fc.oneof(fc.stringMatching(/^[0-9a-f]{32}$/), fc.string()), providerId: fc.constantFrom('mock-synthetic', 'X', ''),
  operation: fc.constantFrom('deposit', 'withdrawal', 'swap'), submission: fc.constantFrom('self-submission', 'relayed-submission', 'x'),
  chainId: fc.constantFrom(31337, 1, 5, -1, 1.5), asset: fc.constantFrom('0x7e57000000000000000000000000000000000001', 'native', '0xZZ'),
  amount: fc.oneof(fc.bigInt({ min: -2n, max: 2n ** 257n }), fc.integer()), recipient: fc.string({ maxLength: 8 }),
  createdAt: fc.integer({ min: -5, max: 10 }), expiresAt: fc.integer({ min: -5, max: 20 }),
}, { requiredKeys: [] });

/** Every validator must either return or throw a SettlementError: never TypeError, RangeError or a hang. */
const onlySettlementErrors = (f: () => unknown): boolean => {
  try {
    f();
    return true;
  } catch (e) {
    return e instanceof SettlementError;
  }
};

describe('robustness fuzz (arbitrary input never escapes as a non-SettlementError)', () => {
  const cases: [string, (x: unknown) => unknown][] = [
    ['validateIntent', (x) => validateIntent(x)],
    ['validateFeeDisclosure', (x) => validateFeeDisclosure(x)],
    ['assertDisclosureComplete', (x) => assertDisclosureComplete(x as never, [], 1)],
    ['validateDescriptor', (x) => validateDescriptor(x)],
    ['validateCapabilityMatrix', (x) => validateCapabilityMatrix(x)],
    ['validateGuarantees', (x) => validateGuarantees(x)],
    ['validateRequirements', (x) => validateRequirements(x as never)],
    ['checkRecoveryInventory', (x) => checkRecoveryInventory(mock.recoveryRequirements(), x as never)],
    ['createNetworkPolicy', (x) => createNetworkPolicy(x as never)],
    ['canonicalAddress', (x) => canonicalAddress(x)],
    ['parseAmount', (x) => parseAmount(x as never, 6)],
    ['assertRuntime', (x) => assertRuntime(x as never, x as never)],
    ['evaluateActivation', (x) => evaluateActivation(mock.descriptor, 31337, x as never, 1_800_000_000)],
    ['authorizes', (x) => authorizes(x, 'required', 1_800_000_000, 60)],
  ];
  for (const [name, f] of cases) {
    it(name, () => {
      fc.assert(fc.property(anyInput, (x) => onlySettlementErrors(() => f(x))), { seed: 0x0b57, numRuns: 400 });
    });
  }

  it('validateIntent on near-valid records', () => {
    fc.assert(fc.property(intentLike, (x) => onlySettlementErrors(() => validateIntent(x))), { seed: 0x0b58, numRuns: 1500 });
  });

  it('assertPreparedOperation with arbitrary provider output', async () => {
    const { createIntent, intentDigest } = await import('./lifecycle.js');
    const i = createIntent({ providerId: 'mock-synthetic', operation: 'deposit', submission: 'self-submission', chainId: 31337, asset: '0x7e57000000000000000000000000000000000001', amount: 10n ** 6n, recipient: 'r', createdAt: 1_800_000_000, expiresAt: 1_800_000_600 });
    const d = await intentDigest(i);
    fc.assert(fc.property(anyInput, (x) => onlySettlementErrors(() => assertPreparedOperation(x, i, d, mock.descriptor, 1_800_000_000))), { seed: 0x0b59, numRuns: 500 });
    expect(true).toBe(true);
  });

  it('sparse arrays (holes) are refused everywhere, never skipped', async () => {
    const hole = <T>(...xs: T[]): T[] => {
      const a: T[] = new Array<T>(xs.length + 1);
      xs.forEach((x, i) => { a[i + 1] = x; });
      return a;
    };
    const code = (f: () => unknown): string => {
      try {
        f();
      } catch (e) {
        return e instanceof SettlementError ? e.code : 'OTHER';
      }
      return 'NO_ERROR';
    };
    const T = { chainId: 31337, address: '0x7e57000000000000000000000000000000000001', decimals: 6, symbol: 'tUSD', status: 'synthetic' } as const;
    const d = mock.descriptor;
    const m = mock.capabilities(31337);
    const g = mock.guarantees('withdrawal', 'self-submission');
    const { createIntent, intentDigest } = await import('./lifecycle.js');
    const i = createIntent({ providerId: 'mock-synthetic', operation: 'deposit', submission: 'self-submission', chainId: 31337, asset: T.address, amount: 10n ** 6n, recipient: 'r', createdAt: 1_800_000_000, expiresAt: 1_800_000_600 });
    const prepared = await mock.prepareDeposit!(i);
    const digest = await intentDigest(i);
    const refusedCodes = [
      code(() => createNetworkPolicy({ chainIds: [31337], assets: hole(T) })),
      code(() => createNetworkPolicy({ chainIds: hole(31337), assets: [] })),
      code(() => validateDescriptor({ ...d, chainIds: hole(31337) })),
      code(() => validateDescriptor({ ...d, runtime: hole('bigint', 'crypto-random', 'crypto-subtle') })),
      code(() => validateDescriptor({ ...d, provenance: hole('x') })),
      code(() => validateDescriptor({ ...d, eligibilityNotRequiredOn: hole() })),
      code(() => validateCapabilityMatrix({ ...m, deposit: { ...m.deposit, disclosures: hole('x') } })),
      code(() => validateGuarantees({ ...g, assumptions: hole('x') })),
      code(() => validateGuarantees({ ...g, visibleTo: hole(...g.visibleTo) })),
      code(() => validateFeeDisclosure({ ...prepared.fees, components: hole(...prepared.fees.components) })),
      code(() => validateRequirements(hole(...mock.recoveryRequirements()))),
      code(() => assertRuntime(hole('bigint'), { bigint: true } as never)),
      code(() => assertPreparedOperation({ ...prepared, steps: hole(...prepared.steps) }, i, digest, d, 1_800_000_000)),
    ];
    expect(refusedCodes.filter((c) => c === 'NO_ERROR' || c === 'OTHER')).toEqual([]);
    expect(evaluateActivation(d, 31337, { approvalId: 'owner-1', scope: d.id, chainIds: hole(31337), expiresAt: 1_800_000_600 }, 1_800_000_000).enabled).toBe(false);
  });
});
