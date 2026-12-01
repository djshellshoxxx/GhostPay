/** Regression tests for the EVM findings (EV-*) of the metadata-hardening audit. Seeded, so failures reproduce. */
import { generateKeySet } from '@ghostpay/core-crypto';
import { decodeFunctionData, encodeFunctionData, parseAbi } from 'viem';
import { describe, expect, it } from 'vitest';
import { buildDirectPayment, type DirectPaymentInput } from './direct.js';
import { MetadataHardeningError } from './guard.js';
import { CANONICAL_ANNOUNCER } from './tags.js';
import { seededRng } from './testutil.testutil.js';

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof MetadataHardeningError) return e.code;
    throw e;
  }
  return 'NO_THROW';
}

const ROUTER = `0x${'22'.repeat(20)}`;
const STEALTH = `0x${'11'.repeat(20)}`;
const TOKEN = `0x${'33'.repeat(20)}`;
const EPH = generateKeySet(seededRng(9)).spendingPublicKey;
const DIRECT: DirectPaymentInput = {
  chainId: 31337,
  announcer: CANONICAL_ANNOUNCER,
  routerAddress: ROUTER,
  stealthAddress: STEALTH,
  asset: { kind: 'erc20', token: TOKEN },
  amount: 5n,
  ephemeralPublicKey: EPH,
  metadata: new Uint8Array([7]),
};
const ANNOUNCE_ABI = parseAbi(['function announce(uint256 schemeId, address stealthAddress, bytes ephemeralPubKey, bytes metadata)']);
const ERC20_ABI = parseAbi(['function transfer(address to, uint256 amount) returns (bool)']);
const hex = (b: Uint8Array): `0x${string}` => `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;

describe('EV-1 buildDirectPayment: the announcement is sent before the funds', () => {
  it('returns announce first, then transfer, for erc20 and native (funds never precede their announcement)', () => {
    for (const asset of [{ kind: 'erc20', token: TOKEN }, { kind: 'native' }] as const) {
      const r = buildDirectPayment({ ...DIRECT, asset });
      expect(r.calls.map((c) => c.label)).toEqual(['announce', 'transfer']);
      expect(r.calls[0].to).toBe(CANONICAL_ANNOUNCER);
      expect(r.calls[0].value).toBe(0n);
    }
  });
  it('keeps the calldata of both calls byte-identical (only the order changed)', () => {
    const announce = encodeFunctionData({ abi: ANNOUNCE_ABI, functionName: 'announce', args: [1n, STEALTH as `0x${string}`, hex(EPH), '0x07'] });
    const erc20 = buildDirectPayment(DIRECT);
    expect(erc20.calls[0]).toEqual({ label: 'announce', to: CANONICAL_ANNOUNCER, data: announce, value: 0n });
    expect(erc20.calls[1]).toEqual({
      label: 'transfer',
      to: TOKEN,
      data: encodeFunctionData({ abi: ERC20_ABI, functionName: 'transfer', args: [STEALTH as `0x${string}`, 5n] }),
      value: 0n,
    });
    const native = buildDirectPayment({ ...DIRECT, asset: { kind: 'native' } });
    expect(native.calls[0]).toEqual({ label: 'announce', to: CANONICAL_ANNOUNCER, data: announce, value: 0n });
    expect(native.calls[1]).toEqual({ label: 'transfer', to: STEALTH, data: '0x', value: 5n });
    expect(decodeFunctionData({ abi: ANNOUNCE_ABI, data: native.calls[0].data as `0x${string}` }).args[0]).toBe(1n);
  });
  it('still refuses every bad input before building anything', () => {
    expect(codeOf(() => buildDirectPayment({ ...DIRECT, announcer: ROUTER }))).toBe('POLICY_REJECTED');
  });
});

describe('EV-11 buildDirectPayment: a swapped address field is refused', () => {
  it('rejects a stealth address equal to the token or the announcer (any case), and a token equal to the announcer', () => {
    const upper = (a: string): string => `0x${a.slice(2).toUpperCase()}`;
    for (const stealth of [TOKEN, upper(TOKEN)]) {
      expect(codeOf(() => buildDirectPayment({ ...DIRECT, stealthAddress: stealth }))).toBe('POLICY_REJECTED');
    }
    for (const asset of [{ kind: 'erc20', token: TOKEN }, { kind: 'native' }] as const) {
      expect(codeOf(() => buildDirectPayment({ ...DIRECT, asset, stealthAddress: CANONICAL_ANNOUNCER }))).toBe('POLICY_REJECTED');
      expect(codeOf(() => buildDirectPayment({ ...DIRECT, asset, stealthAddress: CANONICAL_ANNOUNCER.toLowerCase() }))).toBe('POLICY_REJECTED');
    }
    expect(codeOf(() => buildDirectPayment({ ...DIRECT, asset: { kind: 'erc20', token: CANONICAL_ANNOUNCER } }))).toBe('POLICY_REJECTED');
  });
  it('error text names no address', () => {
    let err: unknown;
    try {
      buildDirectPayment({ ...DIRECT, stealthAddress: TOKEN });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MetadataHardeningError);
    expect((err as Error).message).not.toMatch(/0x|3333/);
  });
  it('the router check still wins (POLICY_REJECTED) and distinct addresses still build', () => {
    expect(codeOf(() => buildDirectPayment({ ...DIRECT, stealthAddress: ROUTER, asset: { kind: 'erc20', token: ROUTER } }))).toBe('POLICY_REJECTED');
    expect(codeOf(() => buildDirectPayment(DIRECT))).toBe('NO_THROW');
    expect(codeOf(() => buildDirectPayment({ ...DIRECT, asset: { kind: 'native' } }))).toBe('NO_THROW');
  });
});
