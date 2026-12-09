import { BlockList, isIP } from 'node:net';
import { performance } from 'node:perf_hooks';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { TrustedProxies, resolveClientIp } from './client.js';
import { GuardError } from './errors.js';
import { bucketKey, cidrContains, groupOfBucketKey, parseCidr, parseIp, type ParsedIp } from './ip.js';

/**
 * Parser fuzz round 2: ip.ts address/CIDR parsing and the X-Forwarded-For handling in client.ts. Ground truth
 * comes from generating random address BYTES and spelling them many ways; arbitrary strings check the
 * no-throw / typed-error contract; Node's BlockList is a differential oracle for CIDR membership.
 */

function timed<T>(fn: () => T): T {
  const t0 = performance.now();
  try {
    return fn();
  } finally {
    expect(performance.now() - t0).toBeLessThan(250);
  }
}

const hex16 = (b: Uint8Array, i: number): number => ((b[i] ?? 0) << 8) | (b[i + 1] ?? 0);
const isMapped = (b: Uint8Array): boolean => b.subarray(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff;

/** Many valid spellings of a 16-byte IPv6 address. */
function v6Spellings(b: Uint8Array): fc.Arbitrary<string> {
  const groups = Array.from({ length: 8 }, (_, i) => hex16(b, i * 2));
  const full = groups.map((g) => g.toString(16)).join(':');
  const padded = groups.map((g) => g.toString(16).padStart(4, '0')).join(':');
  const compress = (from: number, len: number): string => {
    const head = groups.slice(0, from).map((g) => g.toString(16)).join(':');
    const tail = groups.slice(from + len).map((g) => g.toString(16)).join(':');
    return `${head}::${tail}`;
  };
  const zeroRuns: [number, number][] = [];
  for (let i = 0; i < 8; i++) {
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j > i) zeroRuns.push([i, j - i]);
  }
  const dotted = `${groups.slice(0, 6).map((g) => g.toString(16)).join(':')}:${Array.from(b.subarray(12)).join('.')}`;
  return fc.constantFrom(full, padded, full.toUpperCase(), dotted, ...zeroRuns.map(([i, l]) => compress(i, l)));
}

const v4Bytes = fc.uint8Array({ minLength: 4, maxLength: 4 });
const v6Bytes = fc.oneof(
  fc.uint8Array({ minLength: 16, maxLength: 16 }),
  // sparse addresses with zero runs (exercise `::`)
  fc.array(fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 0xffff })), { minLength: 8, maxLength: 8 }).map((g) => {
    const out = new Uint8Array(16);
    g.forEach((v, i) => { out[i * 2] = v >> 8; out[i * 2 + 1] = v & 0xff; });
    return out;
  }),
  v4Bytes.map((v4) => Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ...v4])),
);

const hostileText = fc.oneof(
  fc.string({ maxLength: 70 }),
  fc.string({ unit: fc.constantFrom(...'0123456789abcdefABCDEF:.%/[] '), maxLength: 70 }),
  fc.constantFrom(
    '', '1.2.3.4', '01.2.3.4', '1.2.3.04', '1.2.3', '1.2.3.4.5', '256.1.1.1', '0x7f.0.0.1', '127.1', '\u0661.\u0662.\u0663.\u0664', '1.2.3.4\u200b',
    '::', '::1', ':::', '1::2::3', '1:2:3:4:5:6:7:8:9', '1:2:3:4::5:6:7:8', '1:2:3:4:5:6:7::', '::1.2.3.4', '::ffff:1.2.3.4',
    '::FFFF:1.2.3.4', '::ffff:0102:0304', 'fe80::1%eth0', '[::1]', '::1/128', '12345::', 'g::1', '1:2:3:4:5:6:1.2.3.4',
    '1:2:3:4:5:6:7:1.2.3.4', '::ffff:256.1.1.1', '0:0:0:0:0:ffff:1.2.3.4', `${'1:'.repeat(40)}1`, '1'.repeat(65), 'ffff'.repeat(16),
  ),
);

describe('parseIp fuzz r2', () => {
  it('every spelling of random IPv4 bytes parses to exactly those bytes', () => {
    fc.assert(
      fc.property(v4Bytes, (b) => {
        const r = timed(() => parseIp(Array.from(b).join('.')));
        expect(r).toEqual({ family: 4, bytes: Uint8Array.from(b) });
      }),
      { seed: 0x51a7e30, numRuns: 2000 },
    );
  });

  it('every spelling of random IPv6 bytes parses to exactly those bytes (mapped -> family 4)', () => {
    fc.assert(
      fc.property(v6Bytes.chain((b) => fc.tuple(fc.constant(b), v6Spellings(b))), ([b, text]) => {
        const r = timed(() => parseIp(text));
        if (isMapped(b)) expect(r).toEqual({ family: 4, bytes: Uint8Array.from(b.subarray(12)) });
        else expect(r).toEqual({ family: 6, bytes: Uint8Array.from(b) });
      }),
      { seed: 0x51a7e31, numRuns: 4000 },
    );
  });

  it('arbitrary text: null or a well-formed address that round-trips through its canonical bucket key', () => {
    fc.assert(
      fc.property(hostileText, (text) => {
        const r = timed(() => parseIp(text));
        if (r === null) return;
        // accepted only what Node accepts, and never zone ids or overlong text
        expect(isIP(text)).not.toBe(0);
        expect(text.includes('%') || text.length > 64).toBe(false);
        expect(r.bytes).toHaveLength(r.family === 4 ? 4 : 16);
        for (const x of r.bytes) expect(Number.isInteger(x) && x >= 0 && x <= 255).toBe(true);
        if (r.family === 6) expect(isMapped(r.bytes)).toBe(false);
        // re-serialise (full-length prefix) and parse again
        const key = bucketKey(r, { v4: 32, v6: 128 });
        const again = parseIp(key.slice(2).split('/')[0] as string);
        expect(again).toEqual(r);
        expect(groupOfBucketKey(key)).toBe(bucketKey(r, { v4: 24, v6: 48 }));
      }),
      { seed: 0x51a7e32, numRuns: 5000 },
    );
  });
});

function toText(ip: ParsedIp): string {
  return ip.family === 4
    ? Array.from(ip.bytes).join('.')
    : Array.from({ length: 8 }, (_, i) => hex16(ip.bytes, i * 2).toString(16)).join(':');
}

describe('parseCidr / cidrContains fuzz r2', () => {
  it('arbitrary CIDR text: a typed GuardError INVALID_ADDRESS or a masked in-range block', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          hostileText,
          fc.tuple(hostileText, fc.oneof(fc.integer({ min: -2, max: 200 }).map(String), fc.constantFrom('', '08', '032', ' 8', '8 ', '1e1', '0x8', '\uff18', '8/8'))).map(([a, p]) => `${a}/${p}`),
          fc.tuple(v4Bytes, fc.integer({ min: 0, max: 40 })).map(([b, p]) => `${Array.from(b).join('.')}/${String(p)}`),
          fc.tuple(v6Bytes, fc.integer({ min: 0, max: 140 })).map(([b, p]) => `${toText({ family: 6, bytes: b })}/${String(p)}`),
        ),
        (text) => {
          let block;
          try {
            block = timed(() => parseCidr(text));
          } catch (e) {
            expect(e).toBeInstanceOf(GuardError);
            expect((e as GuardError).code).toBe('INVALID_ADDRESS');
            expect((e as GuardError).message).toBe('invalid CIDR block'); // fixed text, no caller data
            return;
          }
          const max = block.family === 4 ? 32 : 128;
          expect(Number.isInteger(block.prefix) && block.prefix >= 0 && block.prefix <= max).toBe(true);
          expect(block.bytes).toHaveLength(max / 8);
          const [, pfx] = text.trim().split('/');
          if (pfx !== undefined) {
            expect(pfx).toMatch(/^\d{1,3}$/);
            expect(Number(pfx)).toBe(block.prefix);
          }
          // the block bytes are already masked: re-parsing the formatted block is a fixpoint
          expect(parseCidr(`${toText(block)}/${String(block.prefix)}`)).toEqual(block);
        },
      ),
      { seed: 0x51a7e33, numRuns: 5000 },
    );
  });

  it('cidrContains agrees with node:net BlockList on random blocks and addresses', () => {
    const arb = fc.oneof(
      fc.tuple(v4Bytes, fc.integer({ min: 0, max: 32 }), v4Bytes, fc.nat({ max: 32 })).map(([n, p, a, keep]) => {
        // make about half the addresses share a prefix with the network
        const addr = Uint8Array.from(a);
        for (let bit = 0; bit < Math.min(keep, p); bit++) {
          const i = bit >> 3;
          const m = 0x80 >> (bit & 7);
          addr[i] = ((addr[i] ?? 0) & ~m) | ((n[i] ?? 0) & m);
        }
        return { fam: 4 as const, net: n, p, addr };
      }),
      fc.tuple(fc.uint8Array({ minLength: 16, maxLength: 16 }), fc.integer({ min: 0, max: 128 }), fc.uint8Array({ minLength: 16, maxLength: 16 }), fc.nat({ max: 128 })).map(([n, p, a, keep]) => {
        const net = Uint8Array.from(n);
        net[0] = (net[0] ?? 0) | 0x20; // never IPv4-mapped
        const addr = Uint8Array.from(a);
        addr[0] = (addr[0] ?? 0) | 0x20;
        for (let bit = 0; bit < Math.min(keep, p); bit++) {
          const i = bit >> 3;
          const m = 0x80 >> (bit & 7);
          addr[i] = ((addr[i] ?? 0) & ~m) | ((net[i] ?? 0) & m);
        }
        return { fam: 6 as const, net, p, addr };
      }),
    );
    fc.assert(
      fc.property(arb, ({ fam, net, p, addr }) => {
        const netText = toText({ family: fam, bytes: net });
        const addrText = toText({ family: fam, bytes: addr });
        const block = parseCidr(`${netText}/${String(p)}`);
        const ip = parseIp(addrText) as ParsedIp;
        const bl = new BlockList();
        bl.addSubnet(netText, p, fam === 4 ? 'ipv4' : 'ipv6');
        expect(cidrContains(block, ip)).toBe(bl.check(addrText, fam === 4 ? 'ipv4' : 'ipv6'));
        expect(new TrustedProxies([`${netText}/${String(p)}`]).has(ip)).toBe(cidrContains(block, ip));
      }),
      { seed: 0x51a7e34, numRuns: 4000 },
    );
  });
});

describe('resolveClientIp fuzz r2 (X-Forwarded-For)', () => {
  const trusted = new TrustedProxies(['10.0.0.0/8', '127.0.0.1', '::1', 'fd00::/8']);
  const ipText = fc.oneof(
    v4Bytes.map((b) => Array.from(b).join('.')),
    fc.constantFrom('10.1.2.3', '127.0.0.1', '::1', 'fd00::5', '203.0.113.7', '2001:db8::1', '::ffff:10.0.0.1', '::ffff:203.0.113.7'),
  );
  const entry = fc.oneof({ weight: 4, arbitrary: ipText }, { weight: 1, arbitrary: hostileText });
  const header = fc.oneof(
    fc.constant(undefined),
    fc.array(entry, { maxLength: 30 }).chain((es) => fc.constantFrom(es.join(','), es.join(' , '), es.join(',,'))),
    fc.array(fc.array(entry, { maxLength: 5 }).map((es) => es.join(', ')), { maxLength: 4 }),
  );

  it('never throws; the chosen client is the peer or a forwarded entry behind only trusted hops', () => {
    fc.assert(
      fc.property(fc.oneof(ipText, hostileText, fc.constant(undefined)), header, fc.option(fc.integer({ min: 1, max: 256 }), { nil: undefined }), (peer, xff, maxEntries) => {
        const r = timed(() => resolveClientIp({ peer, forwardedFor: xff, trusted, ...(maxEntries === undefined ? {} : { maxEntries }) }));
        const peerIp = peer === undefined ? null : parseIp(peer);
        if (peerIp === null) {
          expect(r).toBeNull();
          return;
        }
        if (!trusted.has(peerIp)) {
          expect(r).toEqual({ ip: peerIp, source: 'socket' });
          return;
        }
        const entries = (xff === undefined ? [] : typeof xff === 'string' ? [xff] : xff)
          .flatMap((v) => v.split(','))
          .map((e) => e.trim())
          .filter((e) => e.length > 0)
          .slice(-(maxEntries ?? 16));
        if (r === null) {
          // refused only because a malformed entry was met before an untrusted one
          expect(entries.some((e) => parseIp(e) === null)).toBe(true);
          return;
        }
        if (r.source === 'socket') {
          expect(entries).toHaveLength(0);
          expect(r.ip).toEqual(peerIp);
          return;
        }
        // forwarded: every entry to the right of the chosen one is a valid trusted proxy
        const parsed = entries.map((e) => parseIp(e));
        let idx = -1;
        for (let i = parsed.length - 1; i >= 0 && idx === -1; i--) {
          const p = parsed[i];
          if (p !== null && p !== undefined && !trusted.has(p)) idx = i;
        }
        if (idx === -1) {
          for (const e of entries) expect(trusted.has(parseIp(e) as ParsedIp)).toBe(true);
          expect(r.ip).toEqual(parseIp(entries[0] as string));
        } else {
          for (const e of entries.slice(idx + 1)) expect(trusted.has(parseIp(e) as ParsedIp)).toBe(true);
          expect(r.ip).toEqual(parseIp(entries[idx] as string));
          expect(trusted.has(r.ip)).toBe(false);
        }
      }),
      { seed: 0x51a7e35, numRuns: 5000 },
    );
  });

  it('an invalid maxEntries is a typed INVALID_CONFIG error', () => {
    for (const m of [0, -1, 257, 1.5, NaN, Infinity]) {
      expect(() => resolveClientIp({ peer: '127.0.0.1', forwardedFor: '1.2.3.4', trusted, maxEntries: m })).toThrow(GuardError);
    }
  });
});
