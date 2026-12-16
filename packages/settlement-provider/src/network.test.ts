import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { SettlementError } from './errors.js';
import {
  MAINNET_CHAIN_IDS, TESTNET_CHAIN_IDS, UINT120_MAX, UINT256_MAX, assertAmountInBounds, assertChainAllowed,
  canonicalAddress, createNetworkPolicy, formatAmount, isMainnet, parseAmount, resolveAsset, type AssetEntry,
} from './network.js';

const SEED = 0x5e771e;
const code = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof SettlementError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
};

const T_USD: AssetEntry = { chainId: 31337, address: '0x7e57000000000000000000000000000000000001', decimals: 6, symbol: 'tUSD', status: 'synthetic' };
const SEP: AssetEntry = { chainId: 11155111, address: '0x7e57000000000000000000000000000000000002', decimals: 18, symbol: 'tWETH', status: 'testnet-candidate' };

describe('chain policy', () => {
  it('refuses every listed mainnet with MAINNET_REFUSED, even if a caller puts it on an allowlist', () => {
    for (const id of [1, 10, 56, 137, 42161, 8453]) {
      expect(MAINNET_CHAIN_IDS).toContain(id);
      expect(isMainnet(id)).toBe(true);
      expect(code(() => assertChainAllowed(id))).toBe('MAINNET_REFUSED');
      expect(code(() => assertChainAllowed(id, [id]))).toBe('MAINNET_REFUSED');
    }
  });

  it('accepts only allowlisted testnets and fails closed on junk', () => {
    expect(TESTNET_CHAIN_IDS).toEqual([31337, 11155111, 84532]);
    expect(assertChainAllowed(31337)).toBe(31337);
    expect(code(() => assertChainAllowed(31337, [11155111]))).toBe('CHAIN_NOT_ALLOWED');
    for (const bad of [0, -1, 1.5, Number.NaN, Infinity, -0, '31337', 31337n, null, undefined, {}, 5, 2 ** 53]) {
      expect(code(() => assertChainAllowed(bad))).toBe('CHAIN_NOT_ALLOWED');
    }
  });

  it('createNetworkPolicy refuses mainnet and unknown chains, mismatched and duplicate assets', () => {
    expect(code(() => createNetworkPolicy({ chainIds: [1], assets: [] }))).toBe('MAINNET_REFUSED');
    expect(code(() => createNetworkPolicy({ chainIds: [5], assets: [] }))).toBe('CHAIN_NOT_ALLOWED');
    expect(code(() => createNetworkPolicy({ chainIds: [], assets: [] }))).toBe('INVALID_INPUT');
    expect(code(() => createNetworkPolicy({ chainIds: [31337, 31337], assets: [] }))).toBe('INVALID_INPUT');
    expect(code(() => createNetworkPolicy({ chainIds: [31337], assets: [SEP] }))).toBe('ASSET_CHAIN_MISMATCH');
    expect(code(() => createNetworkPolicy({ chainIds: [31337], assets: [T_USD, { ...T_USD, symbol: 'X' }] }))).toBe('ASSET_INVALID');
    const p = createNetworkPolicy({ chainIds: [31337, 11155111], assets: [T_USD, SEP] });
    expect(Object.isFrozen(p) && Object.isFrozen(p.assets) && Object.isFrozen(p.assets[0])).toBe(true);
  });

  it('validates asset entries field by field', () => {
    const mk = (a: Partial<AssetEntry>): (() => unknown) => () => createNetworkPolicy({ chainIds: [31337], assets: [{ ...T_USD, ...a }] });
    expect(code(mk({ decimals: 37 }))).toBe('ASSET_INVALID');
    expect(code(mk({ decimals: -1 }))).toBe('ASSET_INVALID');
    expect(code(mk({ decimals: 1.5 }))).toBe('ASSET_INVALID');
    expect(code(mk({ symbol: '' }))).toBe('ASSET_INVALID');
    expect(code(mk({ symbol: 'tUSD\n' }))).toBe('ASSET_INVALID');
    expect(code(mk({ status: 'approved' as never }))).toBe('ASSET_INVALID');
    expect(code(mk({ address: '0x' + '0'.repeat(40) }))).toBe('ASSET_INVALID');
    expect(code(mk({ address: '0x123' }))).toBe('ASSET_INVALID');
    expect(code(() => createNetworkPolicy({ chainIds: [31337], assets: [null as never] }))).toBe('ASSET_INVALID');
    expect(code(() => createNetworkPolicy(null as never))).toBe('INVALID_INPUT');
    expect(createNetworkPolicy({ chainIds: [31337], assets: [{ ...T_USD, decimals: 0 }, { ...T_USD, address: 'native', decimals: 36 }] }).assets).toHaveLength(2);
  });
});

describe('canonicalAddress', () => {
  const mixed = '0x7E57000000000000000000000000000000000001';
  it('accepts lowercase, rejects mixed case without a checksum validator port', () => {
    expect(canonicalAddress(T_USD.address)).toBe(T_USD.address);
    expect(code(() => canonicalAddress(mixed))).toBe('ASSET_INVALID');
    expect(canonicalAddress('native')).toBe('native');
  });
  it('uses the injected validator for non-lowercase input and canonicalises to lowercase', () => {
    expect(canonicalAddress(mixed, () => true)).toBe(T_USD.address);
    expect(code(() => canonicalAddress(mixed, () => false))).toBe('ASSET_INVALID');
    expect(code(() => canonicalAddress(mixed, () => { throw new Error('boom'); }))).toBe('ASSET_INVALID');
  });
  it('fuzz: anything that is not 0x + 40 hex is refused; accepted output is canonical', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 50 }), (s) => {
        const c = code(() => canonicalAddress(s, () => true));
        if (c === 'NO_ERROR') {
          const out = canonicalAddress(s, () => true);
          return out === 'native' || (/^0x[0-9a-f]{40}$/.test(out) && out === s.toLowerCase());
        }
        return c === 'ASSET_INVALID';
      }),
      { seed: SEED, numRuns: 2000 },
    );
  });
});

describe('resolveAsset (network/asset confusion)', () => {
  const policy = createNetworkPolicy({ chainIds: [31337, 11155111], assets: [T_USD, SEP] });
  const provider = { chainIds: [31337] as readonly number[] };
  it('resolves an asset that belongs to the chain and the provider', () => {
    expect(resolveAsset(policy, provider, 31337, T_USD.address)).toEqual(T_USD);
  });
  it('refuses provider/chain/asset confusion', () => {
    expect(code(() => resolveAsset(policy, provider, 11155111, SEP.address))).toBe('PROVIDER_CHAIN_UNSUPPORTED');
    expect(code(() => resolveAsset(policy, { chainIds: [31337, 11155111] }, 31337, SEP.address))).toBe('ASSET_CHAIN_MISMATCH');
    expect(code(() => resolveAsset(policy, provider, 31337, '0x7e57000000000000000000000000000000000009'))).toBe('ASSET_UNKNOWN');
    expect(code(() => resolveAsset(policy, provider, 1, T_USD.address))).toBe('MAINNET_REFUSED');
    expect(code(() => resolveAsset(policy, provider, 84532, T_USD.address))).toBe('CHAIN_NOT_ALLOWED');
  });
  it('requires owner approval for assets on non-local chains', () => {
    expect(code(() => resolveAsset(policy, { chainIds: [11155111] }, 11155111, SEP.address))).toBe('ASSET_NOT_APPROVED');
    const approved = createNetworkPolicy({ chainIds: [11155111], assets: [{ ...SEP, status: 'owner-approved' }] });
    expect(resolveAsset(approved, { chainIds: [11155111] }, 11155111, SEP.address).status).toBe('owner-approved');
  });
});

describe('amounts', () => {
  it('parses exact base units without floats', () => {
    expect(parseAmount('1', 6)).toBe(1_000_000n);
    expect(parseAmount('0.000001', 6)).toBe(1n);
    expect(parseAmount('1.5', 6)).toBe(1_500_000n);
    expect(parseAmount('0', 0)).toBe(0n);
    expect(parseAmount('123456789012345678901234567890.123456789012345678', 18)).toBe(123456789012345678901234567890123456789012345678n);
    expect(parseAmount('0.1', 36)).toBe(10n ** 35n);
  });
  it('rejects malformed text and excess precision (no rounding)', () => {
    for (const bad of ['', ' 1', '1 ', '+1', '-1', '01', '1.', '.5', '1e6', '1_000', '0x10', '1,5', 'NaN', '١', '1.0000001', '٫5']) {
      expect(code(() => parseAmount(bad, 6))).toBe('AMOUNT_INVALID');
    }
    expect(code(() => parseAmount('1.5', 0))).toBe('AMOUNT_INVALID');
    expect(code(() => parseAmount('9'.repeat(200), 6))).toBe('AMOUNT_INVALID');
    expect(code(() => parseAmount(1 as never, 6))).toBe('AMOUNT_INVALID');
    expect(code(() => parseAmount('1', 37))).toBe('INVALID_INPUT');
  });
  it('formats canonically', () => {
    expect(formatAmount(1_500_000n, 6)).toBe('1.5');
    expect(formatAmount(1n, 6)).toBe('0.000001');
    expect(formatAmount(0n, 6)).toBe('0');
    expect(formatAmount(10n, 0)).toBe('10');
    // Regression (CodeQL js/polynomial-redos): trailing-zero trim is linear and exact at the 36-decimal bound.
    expect(formatAmount(10n ** 36n, 36)).toBe('1');
    expect(formatAmount(10n ** 36n + 10n, 36)).toBe('1.00000000000000000000000000000000001');
    expect(formatAmount(100n, 36)).toBe('0.0000000000000000000000000000000001');
    expect(code(() => formatAmount(-1n, 6))).toBe('AMOUNT_INVALID');
    expect(code(() => formatAmount(1 as never, 6))).toBe('AMOUNT_INVALID');
    expect(code(() => formatAmount(1n, -1))).toBe('INVALID_INPUT');
  });
  it('bounds: positive and <= provider maximum', () => {
    expect(UINT120_MAX).toBe(2n ** 120n - 1n);
    expect(assertAmountInBounds(UINT120_MAX, UINT120_MAX)).toBe(UINT120_MAX);
    expect(code(() => assertAmountInBounds(UINT120_MAX + 1n, UINT120_MAX))).toBe('AMOUNT_OUT_OF_BOUNDS');
    expect(code(() => assertAmountInBounds(0n, UINT120_MAX))).toBe('AMOUNT_OUT_OF_BOUNDS');
    expect(code(() => assertAmountInBounds(-5n, UINT120_MAX))).toBe('AMOUNT_OUT_OF_BOUNDS');
    expect(code(() => assertAmountInBounds(5 as never, UINT120_MAX))).toBe('AMOUNT_INVALID');
    expect(code(() => assertAmountInBounds(5n, 0n))).toBe('INVALID_INPUT');
    expect(code(() => assertAmountInBounds(5n, UINT256_MAX + 1n))).toBe('INVALID_INPUT');
  });
  it('property: format/parse round-trip for every decimals 0..36', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: UINT256_MAX }), fc.integer({ min: 0, max: 36 }), (v, d) => parseAmount(formatAmount(v, d), d) === v),
      { seed: SEED, numRuns: 3000 },
    );
  });
  it('fuzz: parser either rejects with AMOUNT_INVALID or agrees with a digit-by-digit reference', () => {
    const ref = (s: string, d: number): bigint | undefined => {
      const m = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(s);
      if (m === null || s.length > 100) return undefined;
      const frac = m[2] ?? '';
      if (frac.length > d) return undefined;
      let v = 0n;
      for (const ch of (m[1] ?? '') + frac.padEnd(d, '0')) v = v * 10n + BigInt(ch.charCodeAt(0) - 48);
      return v;
    };
    const alphabet = fc.constantFrom('0', '1', '9', '.', '-', '+', 'e', ' ', '_', 'x', '٣');
    fc.assert(
      fc.property(fc.array(alphabet, { maxLength: 24 }).map((a) => a.join('')), fc.integer({ min: 0, max: 36 }), (s, d) => {
        const expected = ref(s, d);
        const c = code(() => parseAmount(s, d));
        return expected === undefined ? c === 'AMOUNT_INVALID' : c === 'NO_ERROR' && parseAmount(s, d) === expected;
      }),
      { seed: SEED, numRuns: 3000 },
    );
  });
});
