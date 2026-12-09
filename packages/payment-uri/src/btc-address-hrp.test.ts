import { bech32, bech32m } from '@scure/base';
import { describe, expect, it } from 'vitest';
import { parseBitcoinUri, parseBtcAddress } from './index.js';
import { PaymentUriError } from './errors.js';

/** Returns the PaymentUriError code thrown by `fn`, or 'NO_THROW' when it returns normally. */
function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof PaymentUriError) return e.code;
    throw e;
  }
  return 'NO_THROW';
}

const prog20 = new Uint8Array(20).fill(7);
const prog32 = new Uint8Array(32).fill(9);

/** Checksum-valid segwit strings whose real bech32 HRP (split at the LAST '1') is not bc/tb/bcrt. */
const bogus: Array<[string, string]> = [
  ['bc1x', bech32.encode('bc1x', [0, ...bech32.toWords(prog20)])],
  ['bc1qq', bech32.encode('bc1qq', [0, ...bech32.toWords(prog32)])],
  ['tb1zz', bech32.encode('tb1zz', [0, ...bech32.toWords(prog20)])],
  ['bcrt1q', bech32.encode('bcrt1q', [0, ...bech32.toWords(prog20)])],
  ['bc1p', bech32m.encode('bc1p', [1, ...bech32m.toWords(prog32)])],
];

describe('parseBtcAddress checks the decoded bech32 HRP (addresses.ts:91)', () => {
  it('still accepts genuine bc/tb/bcrt segwit addresses', () => {
    expect(parseBtcAddress(bech32.encode('bc', [0, ...bech32.toWords(prog20)])).network).toBe('main');
    expect(parseBtcAddress(bech32.encode('tb', [0, ...bech32.toWords(prog20)])).network).toBe('test');
    expect(parseBtcAddress(bech32.encode('bcrt', [0, ...bech32.toWords(prog20)])).network).toBe('regtest');
    expect(parseBtcAddress(bech32m.encode('bc', [1, ...bech32m.toWords(prog32)])).type).toBe('p2tr');
  });

  it.each(bogus)('rejects a checksum-valid string whose HRP is %s', (_hrp, addr) => {
    expect(codeOf(() => parseBtcAddress(addr))).toBe('INVALID_ADDRESS');
    expect(codeOf(() => parseBtcAddress(addr.toUpperCase()))).toBe('INVALID_ADDRESS');
  });

  it('rejects the reported bc1x vector and a BIP-21 URI carrying it', () => {
    const addr = 'bc1x1qqurswpc8qurswpc8qurswpc8qurswpc8p3k458';
    expect(bech32.decode(addr).prefix).toBe('bc1x');
    expect(codeOf(() => parseBtcAddress(addr))).toBe('INVALID_ADDRESS');
    expect(codeOf(() => parseBitcoinUri(`bitcoin:${addr}?amount=1`, { expectedNetwork: 'main' }))).toBe(
      'INVALID_ADDRESS',
    );
  });
});

describe('seeded fuzz: the network always follows the decoded HRP', () => {
  it('rejects every checksum-valid HRP that only STARTS like bc/tb/bcrt and accepts the real three', () => {
    let a = 0x5eed1;
    const next = (): number => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const chars = 'abcdefghijklmnopqrstuvwxyz01';
    const prefixes = ['bc1', 'tb1', 'bcrt1'];
    for (let i = 0; i < 300; i += 1) {
      // Always begins with `bc1`, `tb1` or `bcrt1`, so the first-'1' network slice believes it is a real address.
      let hrp = prefixes[Math.floor(next() * prefixes.length)] as string;
      for (let j = 0, n = 1 + Math.floor(next() * 4); j < n; j += 1) hrp += chars[Math.floor(next() * chars.length)];
      const addr = bech32.encode(hrp, [0, ...bech32.toWords(prog20)], 90);
      expect(codeOf(() => parseBtcAddress(addr)), hrp).toBe('INVALID_ADDRESS');
    }
    for (const [hrp, network] of [['bc', 'main'], ['tb', 'test'], ['bcrt', 'regtest']] as const) {
      expect(parseBtcAddress(bech32.encode(hrp, [0, ...bech32.toWords(prog20)], 90)).network).toBe(network);
    }
  });
});

describe('seeded fuzz: unrelated HRPs are never read as Bitcoin addresses', () => {
  it('rejects 200 checksum-valid segwit strings whose lowercase HRP does not start with bc, tb or bcrt', () => {
    let a = 0xb1a5;
    const next = (): number => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const letters = 'abcdefghijklmnopqrstuvwxyz';
    let made = 0;
    while (made < 200) {
      let hrp = '';
      for (let n = 1 + Math.floor(next() * 12); n > 0; n -= 1) hrp += letters[Math.floor(next() * letters.length)];
      if (hrp.startsWith('bc') || hrp.startsWith('tb')) continue;
      const prog = new Uint8Array(20).map(() => Math.floor(next() * 256));
      const addr = bech32.encode(hrp as 'x', [0, ...bech32.toWords(prog)]);
      expect(codeOf(() => parseBtcAddress(addr)), addr).toBe('INVALID_ADDRESS');
      made += 1;
    }
  });
});

