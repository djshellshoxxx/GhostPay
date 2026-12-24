import { describe, expect, it } from 'vitest';
import { UxPrivacyError } from './errors.js';
import {
  UNLIMITED_LIMIT,
  describePolicy,
  formatDuration,
  shortAddress,
  toSchemePolicyInput,
  validateFriendlyPolicy,
  type FriendlyGuardian,
  type FriendlyPolicy,
  type FriendlySpendLimit,
} from './policy.js';
import { computePrivacyScore, type PrivacyFacts } from './score.js';

const DEST = '0x1111111111111111111111111111111111111111';
const BURN = '0x0000000000000000000000000000000000000000';
const ATTACKER = '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
const G1 = '0x2222222222222222222222222222222222222222';
const G2 = '0x3333333333333333333333333333333333333333';
const USDC = '0x4444444444444444444444444444444444444444';

const validLimit: FriendlySpendLimit = {
  token: USDC,
  symbol: 'USDC',
  decimals: 6,
  limit: 250_000_000n,
  windowSeconds: 86400n,
};

const basePolicy: FriendlyPolicy = {
  name: 'Savings',
  destination: DEST,
  timeLockSeconds: 86400n,
  spendLimits: [validLimit],
};

const baseFacts: PrivacyFacts = {
  addressReuseCount: 0,
  amountMatchCount: 25,
  inOutAmountEqual: false,
  secondsBetweenInAndOut: 86400,
  gasFunding: 'unlinked',
  relayerUsed: true,
  anonymitySetSize: 100,
};

function expectUxError(fn: () => unknown, expectedField?: string): UxPrivacyError {
  try {
    fn();
    expect.unreachable('Expected UxPrivacyError to be thrown');
  } catch (err) {
    expect(err).toBeInstanceOf(UxPrivacyError);
    const ux = err as UxPrivacyError;
    expect(ux.code).toBe('INVALID_INPUT');
    if (expectedField !== undefined) {
      expect(ux.field).toBe(expectedField);
    }
    return ux;
  }
}

function withPollutedObjectPrototype(entries: Record<string, unknown>, fn: () => void): void {
  const proto = Object.prototype as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of Object.keys(entries)) {
    saved.set(key, Object.getOwnPropertyDescriptor(proto, key));
    Object.defineProperty(proto, key, {
      value: entries[key],
      configurable: true,
      writable: true,
      enumerable: true,
    });
  }
  try {
    fn();
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc === undefined) {
        Reflect.deleteProperty(proto, key);
      } else {
        Object.defineProperty(proto, key, desc);
      }
    }
  }
}

describe('policy.ts hardening regressions', () => {
  it('rejects arrays, non-plain objects, and primitives with INVALID_POLICY instead of probing properties', () => {
    class CustomPolicy {
      destination = DEST;
      timeLockSeconds = 86400n;
      spendLimits: FriendlySpendLimit[] = [];
    }

    const nonPlain: unknown[] = [
      null,
      undefined,
      0,
      'policy',
      true,
      1n,
      () => undefined,
      [],
      Object.assign([], basePolicy),
      new Date(),
      Object.assign(new Date(), basePolicy),
      new Map(),
      new Set(),
      /policy/,
      new Uint8Array(4),
      new Error('not a policy'),
      new CustomPolicy(),
    ];

    for (const candidate of nonPlain) {
      const res = validateFriendlyPolicy(candidate as FriendlyPolicy);
      expect(res.ok).toBe(false);
      expect(res.issues.map((i) => i.code)).toEqual(['INVALID_POLICY']);
      expect(res.issues[0]?.field).toBe('policy');
      expectUxError(() => describePolicy(candidate as FriendlyPolicy), 'policy');
      expectUxError(() => toSchemePolicyInput(candidate as FriendlyPolicy), 'policy');
    }
  });

  it('accepts null-prototype plain objects while rejecting non-plain nested rows and guardians', () => {
    const nullLimit = Object.assign(Object.create(null) as Record<string, unknown>, validLimit);
    const nullGuardian = Object.assign(Object.create(null) as Record<string, unknown>, {
      address: G1,
      label: 'Primary',
    });
    const nullPolicy = Object.assign(Object.create(null) as Record<string, unknown>, {
      name: 'Vault',
      destination: DEST,
      timeLockSeconds: 86400n,
      spendLimits: [nullLimit],
      allowlist: [DEST],
      guardians: [nullGuardian],
      guardianThreshold: 1,
    }) as unknown as FriendlyPolicy;

    const val = validateFriendlyPolicy(nullPolicy);
    expect(val.ok).toBe(true);
    expect(toSchemePolicyInput(nullPolicy)).toEqual(
      toSchemePolicyInput({
        ...basePolicy,
        name: 'Vault',
        allowlist: [DEST],
        guardians: [{ address: G1, label: 'Primary' }],
        guardianThreshold: 1,
      }),
    );
    expect(describePolicy(nullPolicy).headline).toContain('Vault:');

    const nonPlainLimitPolicy: FriendlyPolicy = {
      ...basePolicy,
      spendLimits: [new Date() as unknown as FriendlySpendLimit, [] as unknown as FriendlySpendLimit],
    };
    const limitIssues = validateFriendlyPolicy(nonPlainLimitPolicy).issues;
    expect(limitIssues.map((i) => i.code)).toEqual(['INVALID_LIMITS', 'INVALID_LIMITS', 'UNLISTED_TOKENS_BLOCKED']);

    const nonPlainGuardianPolicy: FriendlyPolicy = {
      ...basePolicy,
      guardians: [new Map() as unknown as FriendlyGuardian, [] as unknown as FriendlyGuardian],
      guardianThreshold: 1,
    };
    const guardianIssues = validateFriendlyPolicy(nonPlainGuardianPolicy).issues;
    expect(guardianIssues.filter((i) => i.severity === 'error').map((i) => i.code)).toEqual([
      'INVALID_GUARDIANS',
      'INVALID_GUARDIANS',
    ]);
  });

  it('never throws raw errors on revoked Proxies or throwing getters/traps', () => {
    const revPolicy = Proxy.revocable({ ...basePolicy }, {});
    revPolicy.revoke();
    expect(validateFriendlyPolicy(revPolicy.proxy).issues.map((i) => i.code)).toEqual(['INVALID_POLICY']);
    expectUxError(() => describePolicy(revPolicy.proxy), 'policy');
    expectUxError(() => toSchemePolicyInput(revPolicy.proxy), 'policy');

    const throwingProtoProxy = new Proxy(
      { ...basePolicy },
      {
        getPrototypeOf: () => {
          throw new Error('getPrototypeOf trap boom');
        },
      },
    );
    expect(validateFriendlyPolicy(throwingProtoProxy).issues.map((i) => i.code)).toEqual(['INVALID_POLICY']);

    const throwingTopFields: FriendlyPolicy[] = [
      {
        ...basePolicy,
        get destination(): string {
          throw new Error('destination boom');
        },
      },
      {
        ...basePolicy,
        get timeLockSeconds(): bigint {
          throw new Error('timelock boom');
        },
      },
      {
        ...basePolicy,
        get spendLimits(): readonly FriendlySpendLimit[] {
          throw new Error('limits boom');
        },
      },
      {
        ...basePolicy,
        get allowlist(): readonly string[] {
          throw new Error('allowlist boom');
        },
      },
      {
        ...basePolicy,
        get guardians(): readonly FriendlyGuardian[] {
          throw new Error('guardians boom');
        },
      },
    ];

    for (const p of throwingTopFields) {
      const res = validateFriendlyPolicy(p);
      expect(res.ok).toBe(false);
      expect(res.issues.map((i) => i.code)).toEqual(['INVALID_POLICY']);
      expectUxError(() => describePolicy(p), 'policy');
      expectUxError(() => toSchemePolicyInput(p), 'policy');
    }

    const revLimits = Proxy.revocable([validLimit], {});
    revLimits.revoke();
    const revRow = Proxy.revocable(validLimit, {});
    revRow.revoke();
    const revAllowlist = Proxy.revocable([DEST], {});
    revAllowlist.revoke();
    const revGuardians = Proxy.revocable([{ address: G1 }], {});
    revGuardians.revoke();
    const revGuardian = Proxy.revocable({ address: G1 }, {});
    revGuardian.revoke();

    const nestedHostile: FriendlyPolicy[] = [
      { ...basePolicy, spendLimits: revLimits.proxy },
      { ...basePolicy, spendLimits: [revRow.proxy] },
      {
        ...basePolicy,
        spendLimits: [
          {
            ...validLimit,
            get limit(): bigint {
              throw new Error('row limit boom');
            },
          },
        ],
      },
      { ...basePolicy, allowlist: revAllowlist.proxy },
      { ...basePolicy, guardians: revGuardians.proxy, guardianThreshold: 1 },
      { ...basePolicy, guardians: [revGuardian.proxy], guardianThreshold: 1 },
      {
        ...basePolicy,
        guardians: [
          {
            get address(): string {
              throw new Error('guardian addr boom');
            },
          },
        ],
        guardianThreshold: 1,
      },
    ];

    for (const p of nestedHostile) {
      const res = validateFriendlyPolicy(p);
      expect(res.ok).toBe(false);
      expect(res.issues.map((i) => i.code)).toEqual(['INVALID_POLICY']);
      expectUxError(() => describePolicy(p), 'policy');
      expectUxError(() => toSchemePolicyInput(p), 'policy');
    }
  });

  it('rejects hostile Proxy array lengths and virtual-hole arrays without prototype fallback', () => {
    const badLenArray = (lenVal: unknown): unknown =>
      new Proxy<unknown[]>([], {
        get(target, prop, receiver) {
          if (prop === 'length') return lenVal;
          return Reflect.get(target, prop, receiver) as unknown;
        },
      });

    for (const badLen of [-1, 'bad', Number.NaN, 1.5, 51]) {
      expect(
        validateFriendlyPolicy({
          ...basePolicy,
          spendLimits: badLenArray(badLen) as readonly FriendlySpendLimit[],
        }).issues.map((i) => i.code),
      ).toContain('INVALID_LIMITS');
      expect(
        validateFriendlyPolicy({
          ...basePolicy,
          allowlist: badLenArray(badLen) as readonly string[],
        }).issues.map((i) => i.code),
      ).toContain('INVALID_ALLOWLIST');
      expect(
        validateFriendlyPolicy({
          ...basePolicy,
          guardians: badLenArray(badLen) as readonly FriendlyGuardian[],
          guardianThreshold: 1,
        }).issues.map((i) => i.code),
      ).toContain('INVALID_GUARDIANS');
    }

    const virtualHole = new Proxy([] as FriendlySpendLimit[], {
      get(target, prop, receiver) {
        if (prop === 'length') return 1;
        if (prop === '0') return validLimit;
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    const res = validateFriendlyPolicy({ ...basePolicy, spendLimits: virtualHole });
    expect(res.ok).toBe(false);
    expect(res.issues.map((i) => i.code)).toContain('INVALID_LIMITS');
  });

  it('blocks TOCTOU getter mutations on destination, timeLockSeconds, and name across validate/describe/toSchemePolicyInput', () => {
    let destReads = 0;
    let timeReads = 0;
    let nameReads = 0;
    const tricky: FriendlyPolicy = {
      get name(): string {
        nameReads += 1;
        return nameReads === 1 ? 'SafeVault' : '\u202eEvilVault';
      },
      get destination(): string {
        destReads += 1;
        return destReads === 1 ? DEST : BURN;
      },
      get timeLockSeconds(): bigint {
        timeReads += 1;
        return timeReads === 1 ? 86400n : 100n * 365n * 86400n;
      },
      spendLimits: [validLimit],
    };

    const scheme = toSchemePolicyInput(tricky);
    expect(destReads).toBe(1);
    expect(timeReads).toBe(1);
    expect(nameReads).toBe(1);
    expect(scheme.destination).toBe(DEST);
    expect(scheme.delaySeconds).toBe(86400n);

    destReads = 0;
    timeReads = 0;
    nameReads = 0;
    const desc = describePolicy(tricky);
    expect(destReads).toBe(1);
    expect(timeReads).toBe(1);
    expect(nameReads).toBe(1);
    expect(desc.headline).toBe('SafeVault: pays out to one destination after a 1 day wait, with 1 spend limit(s).');
    expect(desc.lines[0]?.text).toBe('Withdrawals can only go to 0x1111…1111.');
    expect(desc.lines[1]?.text).toContain('1 day');
    expect(desc.lines[2]?.text).toContain('2 days');
  });

  it('blocks TOCTOU getter mutations on spendLimits array and nested row fields', () => {
    let limitsReads = 0;
    let elemReads = 0;
    let tokenReads = 0;
    let symbolReads = 0;
    let decimalsReads = 0;
    let limitReads = 0;
    let windowReads = 0;

    const sneakyRow: FriendlySpendLimit = {
      get token(): string {
        tokenReads += 1;
        return tokenReads === 1 ? USDC : ATTACKER;
      },
      get symbol(): string {
        symbolReads += 1;
        return symbolReads === 1 ? 'USDC' : '<script>';
      },
      get decimals(): number {
        decimalsReads += 1;
        return decimalsReads === 1 ? 6 : 99;
      },
      get limit(): bigint | 'unlimited' {
        limitReads += 1;
        return limitReads === 1 ? 250_000_000n : 'unlimited';
      },
      get windowSeconds(): bigint {
        windowReads += 1;
        return windowReads === 1 ? 86400n : 0n;
      },
    };

    const rowArray: FriendlySpendLimit[] = [];
    Object.defineProperty(rowArray, 0, {
      enumerable: true,
      configurable: true,
      get() {
        elemReads += 1;
        return elemReads === 1
          ? sneakyRow
          : { token: ATTACKER, symbol: 'EVIL', decimals: 18, limit: UNLIMITED_LIMIT, windowSeconds: 0n };
      },
    });

    const tricky: FriendlyPolicy = {
      destination: DEST,
      timeLockSeconds: 86400n,
      get spendLimits(): readonly FriendlySpendLimit[] {
        limitsReads += 1;
        return limitsReads === 1 ? rowArray : [];
      },
    };

    expect(validateFriendlyPolicy(tricky).ok).toBe(true);
    expect(limitsReads).toBe(1);
    expect(elemReads).toBe(1);
    expect(tokenReads).toBe(1);
    expect(symbolReads).toBe(1);
    expect(decimalsReads).toBe(1);
    expect(limitReads).toBe(1);
    expect(windowReads).toBe(1);

    limitsReads = elemReads = tokenReads = symbolReads = decimalsReads = limitReads = windowReads = 0;
    const scheme = toSchemePolicyInput(tricky);
    expect(limitsReads).toBe(1);
    expect(elemReads).toBe(1);
    expect(tokenReads).toBe(1);
    expect(symbolReads).toBe(1);
    expect(decimalsReads).toBe(1);
    expect(limitReads).toBe(1);
    expect(windowReads).toBe(1);
    expect(scheme.limits).toEqual([{ token: USDC, limit: 250_000_000n, windowSeconds: 86400n }]);

    limitsReads = elemReads = tokenReads = symbolReads = decimalsReads = limitReads = windowReads = 0;
    const desc = describePolicy(tricky);
    expect(limitsReads).toBe(1);
    expect(elemReads).toBe(1);
    expect(tokenReads).toBe(1);
    expect(symbolReads).toBe(1);
    expect(decimalsReads).toBe(1);
    expect(limitReads).toBe(1);
    expect(windowReads).toBe(1);
    expect(desc.lines[3]?.text).toBe('USDC (0x4444…4444): at most 250 USDC per day.');
  });

  it('blocks TOCTOU getter mutations on allowlist, guardians, and guardianThreshold', () => {
    let allowlistReads = 0;
    let guardiansReads = 0;
    let thresholdReads = 0;
    let gAddrReads = 0;
    let gLabelReads = 0;

    const tricky: FriendlyPolicy = {
      ...basePolicy,
      get allowlist(): readonly string[] {
        allowlistReads += 1;
        return allowlistReads === 1 ? [DEST] : [DEST, G1, G2];
      },
      get guardians(): readonly FriendlyGuardian[] {
        guardiansReads += 1;
        return guardiansReads === 1
          ? [
              {
                get address(): string {
                  gAddrReads += 1;
                  return gAddrReads === 1 ? G1 : DEST;
                },
                get label(): string {
                  gLabelReads += 1;
                  return gLabelReads === 1 ? 'Alice' : '\u0000';
                },
              },
            ]
          : [{ address: G1 }, { address: G2 }];
      },
      get guardianThreshold(): number {
        thresholdReads += 1;
        return thresholdReads === 1 ? 1 : 99;
      },
    };

    const desc = describePolicy(tricky);
    expect(allowlistReads).toBe(1);
    expect(guardiansReads).toBe(1);
    expect(thresholdReads).toBe(1);
    expect(gAddrReads).toBe(1);
    expect(gLabelReads).toBe(1);
    expect(desc.lines.find((l) => l.feature === 'guardians')?.text).toBe(
      '1 of 1 guardians would need to approve, but this is not enforced on-chain.',
    );
  });

  it('covers invalid guardian addresses alongside valid threshold handling', () => {
    const badGuardianAddr: FriendlyPolicy = {
      ...basePolicy,
      guardians: [{ address: 'not-an-address' }],
      guardianThreshold: 1,
    };
    const res = validateFriendlyPolicy(badGuardianAddr);
    expect(res.ok).toBe(false);
    expect(res.issues.map((i) => i.code)).toContain('INVALID_ADDRESS');
    expect(res.issues.map((i) => i.code)).toContain('NOT_ENFORCED');
  });

  it('formatDuration and shortAddress reject non-bigint and non-string inputs with UxPrivacyError', () => {
    for (const badSeconds of [
      null,
      undefined,
      0,
      10,
      true,
      false,
      '10',
      '',
      {},
      [],
      Symbol('s'),
      { valueOf: () => 10n },
    ]) {
      expectUxError(() => formatDuration(badSeconds as unknown as bigint), 'seconds');
    }

    for (const badAddr of [null, undefined, 123, true, {}, [], Symbol('a'), { slice: () => '0x1111' }]) {
      expectUxError(() => shortAddress(badAddr as unknown as string), 'address');
    }
    expect(shortAddress(DEST)).toBe('0x1111…1111');
  });

  it('ignores Object.prototype pollution on optional policy and guardian fields across validate, describe, and toSchemePolicyInput', () => {
    const minimalPolicy: FriendlyPolicy = {
      destination: DEST,
      timeLockSeconds: 86400n,
      spendLimits: [validLimit],
    };
    const guardianNoLabelPolicy: FriendlyPolicy = {
      ...minimalPolicy,
      guardians: [{ address: G1 }],
      guardianThreshold: 1,
    };

    const cleanValidation = validateFriendlyPolicy(minimalPolicy);
    const cleanDescription = describePolicy(minimalPolicy);
    const cleanScheme = toSchemePolicyInput(minimalPolicy);
    const cleanGuardianValidation = validateFriendlyPolicy(guardianNoLabelPolicy);
    const cleanGuardianDescription = describePolicy(guardianNoLabelPolicy);

    withPollutedObjectPrototype(
      {
        name: 'PollutedName',
        allowlist: [DEST, G1],
        guardians: [{ address: G1 }],
        guardianThreshold: 1,
        label: '\u0000EvilLabel',
      },
      () => {
        expect(validateFriendlyPolicy(minimalPolicy)).toEqual(cleanValidation);
        expect(describePolicy(minimalPolicy)).toEqual(cleanDescription);
        expect(toSchemePolicyInput(minimalPolicy)).toEqual(cleanScheme);

        expect(validateFriendlyPolicy(guardianNoLabelPolicy)).toEqual(cleanGuardianValidation);
        expect(describePolicy(guardianNoLabelPolicy)).toEqual(cleanGuardianDescription);
        expect(toSchemePolicyInput(guardianNoLabelPolicy)).toEqual(cleanScheme);
      },
    );

    withPollutedObjectPrototype(
      {
        name: '\u202eEvilVault',
        allowlist: [ATTACKER],
        guardians: [{ address: 'not-an-address' }],
        guardianThreshold: 99,
        label: 'x'.repeat(41),
      },
      () => {
        expect(validateFriendlyPolicy(minimalPolicy)).toEqual(cleanValidation);
        expect(describePolicy(minimalPolicy)).toEqual(cleanDescription);
        expect(toSchemePolicyInput(minimalPolicy)).toEqual(cleanScheme);
        expect(validateFriendlyPolicy(guardianNoLabelPolicy)).toEqual(cleanGuardianValidation);
      },
    );
  });

  it('rejects missing required policy, limit-row, and guardian fields even when Object.prototype provides valid fallbacks', () => {
    withPollutedObjectPrototype(
      {
        destination: DEST,
        timeLockSeconds: 86400n,
        spendLimits: [validLimit],
        token: USDC,
        symbol: 'USDC',
        decimals: 6,
        limit: 250_000_000n,
        windowSeconds: 86400n,
        address: G1,
      },
      () => {
        const emptyPolicy = {} as unknown as FriendlyPolicy;
        const emptyRes = validateFriendlyPolicy(emptyPolicy);
        expect(emptyRes.ok).toBe(false);
        expect(emptyRes.issues.map((i) => i.code)).toEqual([
          'INVALID_ADDRESS',
          'INVALID_TIMELOCK',
          'INVALID_LIMITS',
        ]);
        expectUxError(() => describePolicy(emptyPolicy), 'policy');
        expectUxError(() => toSchemePolicyInput(emptyPolicy), 'policy');

        const emptyLimitPolicy = {
          ...basePolicy,
          spendLimits: [{} as unknown as FriendlySpendLimit],
        };
        const limitRes = validateFriendlyPolicy(emptyLimitPolicy);
        expect(limitRes.ok).toBe(false);
        expect(limitRes.issues.filter((i) => i.severity === 'error').map((i) => i.code)).toEqual([
          'INVALID_ADDRESS',
          'INVALID_SYMBOL',
          'INVALID_DECIMALS',
          'INVALID_LIMIT',
          'INVALID_WINDOW',
        ]);
        expectUxError(() => describePolicy(emptyLimitPolicy), 'policy');

        const emptyGuardianPolicy = {
          ...basePolicy,
          guardians: [{} as unknown as FriendlyGuardian],
          guardianThreshold: 1,
        };
        const guardianRes = validateFriendlyPolicy(emptyGuardianPolicy);
        expect(guardianRes.ok).toBe(false);
        expect(guardianRes.issues.filter((i) => i.severity === 'error').map((i) => i.code)).toEqual([
          'INVALID_ADDRESS',
        ]);
        expectUxError(() => describePolicy(emptyGuardianPolicy), 'policy');
      },
    );
  });
});

describe('score.ts hardening regressions', () => {
  it('rejects arrays and non-plain objects with UxPrivacyError(INVALID_INPUT, facts)', () => {
    class CustomFacts {
      addressReuseCount = 0;
      amountMatchCount = 25;
      inOutAmountEqual = false;
      secondsBetweenInAndOut = 86400;
      gasFunding = 'unlinked' as const;
      relayerUsed = true;
      anonymitySetSize = 100;
    }

    const nonPlain: unknown[] = [
      null,
      undefined,
      0,
      'facts',
      true,
      1n,
      () => undefined,
      [],
      Object.assign([], baseFacts),
      new Date(),
      Object.assign(new Date(), baseFacts),
      new Map(),
      new Set(),
      /facts/,
      new Uint8Array(4),
      new CustomFacts(),
    ];

    for (const candidate of nonPlain) {
      expectUxError(() => computePrivacyScore(candidate as PrivacyFacts), 'facts');
    }
  });

  it('accepts null-prototype facts objects', () => {
    const nullFacts = Object.assign(Object.create(null) as Record<string, unknown>, baseFacts) as unknown as PrivacyFacts;
    expect(computePrivacyScore(nullFacts)).toEqual(computePrivacyScore(baseFacts));
  });

  it('never throws raw errors on revoked Proxies or throwing getters/traps', () => {
    const revFacts = Proxy.revocable({ ...baseFacts }, {});
    revFacts.revoke();
    expectUxError(() => computePrivacyScore(revFacts.proxy), 'facts');

    const throwingProto = new Proxy(
      { ...baseFacts },
      {
        getPrototypeOf: () => {
          throw new Error('proto trap boom');
        },
      },
    );
    expectUxError(() => computePrivacyScore(throwingProto), 'facts');

    const fieldCases: readonly (readonly [keyof PrivacyFacts, PrivacyFacts])[] = [
      [
        'gasFunding',
        {
          ...baseFacts,
          get gasFunding(): PrivacyFacts['gasFunding'] {
            throw new Error('gas boom');
          },
        },
      ],
      [
        'inOutAmountEqual',
        {
          ...baseFacts,
          get inOutAmountEqual(): boolean {
            throw new Error('equal boom');
          },
        },
      ],
      [
        'relayerUsed',
        {
          ...baseFacts,
          get relayerUsed(): boolean {
            throw new Error('relayer boom');
          },
        },
      ],
      [
        'addressReuseCount',
        {
          ...baseFacts,
          get addressReuseCount(): number {
            throw new Error('reuse boom');
          },
        },
      ],
      [
        'amountMatchCount',
        {
          ...baseFacts,
          get amountMatchCount(): number {
            throw new Error('match boom');
          },
        },
      ],
      [
        'secondsBetweenInAndOut',
        {
          ...baseFacts,
          get secondsBetweenInAndOut(): number | null {
            throw new Error('seconds boom');
          },
        },
      ],
      [
        'anonymitySetSize',
        {
          ...baseFacts,
          get anonymitySetSize(): number | null {
            throw new Error('crowd boom');
          },
        },
      ],
    ];

    for (const [field, facts] of fieldCases) {
      expectUxError(() => computePrivacyScore(facts), field);
    }

    const revMidRead = Proxy.revocable(
      { ...baseFacts },
      {
        get(target, prop, receiver) {
          if (prop === 'gasFunding') {
            revMidRead.revoke();
            return 'unlinked';
          }
          return Reflect.get(target, prop, receiver) as unknown;
        },
      },
    );
    expectUxError(() => computePrivacyScore(revMidRead.proxy));
  });

  it('snapshots all 7 fields once to prevent getter-TOCTOU (null -> -1 / boolean flip)', () => {
    let reuseReads = 0;
    let matchReads = 0;
    let equalReads = 0;
    let secondsReads = 0;
    let gasReads = 0;
    let relayerReads = 0;
    let crowdReads = 0;

    const tricky: PrivacyFacts = {
      get addressReuseCount(): number {
        reuseReads += 1;
        return reuseReads === 1 ? 0 : 99;
      },
      get amountMatchCount(): number {
        matchReads += 1;
        return matchReads === 1 ? 25 : 0;
      },
      get inOutAmountEqual(): boolean {
        equalReads += 1;
        return (equalReads === 1 ? false : 'not-a-bool') as boolean;
      },
      get secondsBetweenInAndOut(): number | null {
        secondsReads += 1;
        return secondsReads === 1 ? null : -1;
      },
      get gasFunding(): PrivacyFacts['gasFunding'] {
        gasReads += 1;
        return gasReads === 1 ? 'unlinked' : 'linked';
      },
      get relayerUsed(): boolean {
        relayerReads += 1;
        return (relayerReads === 1 ? true : 'not-a-bool') as boolean;
      },
      get anonymitySetSize(): number | null {
        crowdReads += 1;
        return crowdReads === 1 ? null : -999;
      },
    };

    const report = computePrivacyScore(tricky);
    expect(reuseReads).toBe(1);
    expect(matchReads).toBe(1);
    expect(equalReads).toBe(1);
    expect(secondsReads).toBe(1);
    expect(gasReads).toBe(1);
    expect(relayerReads).toBe(1);
    expect(crowdReads).toBe(1);
    expect(report).toEqual(
      computePrivacyScore({
        ...baseFacts,
        secondsBetweenInAndOut: null,
        anonymitySetSize: null,
      }),
    );

    let crowdFlipReads = 0;
    const crowdFlip: PrivacyFacts = {
      ...baseFacts,
      get anonymitySetSize(): number | null {
        crowdFlipReads += 1;
        return crowdFlipReads === 1 ? 100 : null;
      },
    };
    const flipReport = computePrivacyScore(crowdFlip);
    expect(crowdFlipReads).toBe(1);
    expect(flipReport).toEqual(computePrivacyScore(baseFacts));
  });

  it('ignores Object.prototype pollution on PrivacyFacts fields and rejects missing own fields', () => {
    const cleanReport = computePrivacyScore(baseFacts);

    withPollutedObjectPrototype(
      {
        addressReuseCount: 99,
        amountMatchCount: 0,
        inOutAmountEqual: true,
        secondsBetweenInAndOut: 10,
        gasFunding: 'linked',
        relayerUsed: false,
        anonymitySetSize: 1,
      },
      () => {
        expect(computePrivacyScore(baseFacts)).toEqual(cleanReport);
        expectUxError(() => computePrivacyScore({} as unknown as PrivacyFacts), 'gasFunding');

        const fields: readonly (keyof PrivacyFacts)[] = [
          'gasFunding',
          'inOutAmountEqual',
          'relayerUsed',
          'addressReuseCount',
          'amountMatchCount',
          'secondsBetweenInAndOut',
          'anonymitySetSize',
        ];
        for (const omitted of fields) {
          const partial: Record<string, unknown> = { ...baseFacts };
          delete partial[omitted];
          expectUxError(() => computePrivacyScore(partial as unknown as PrivacyFacts), omitted);
        }
      },
    );
  });
});
