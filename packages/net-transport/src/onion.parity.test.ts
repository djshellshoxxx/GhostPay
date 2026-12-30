import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { isValidV3OnionHost as chainAdaptersIsValidV3OnionHost, validateRpcUrl } from '@ghostpay/chain-adapters';
import { isValidV3OnionHost as browserIsValidV3OnionHost } from './browser.js';
import { isValidV3OnionHost, validateOnionUrl } from './index.js';

/** Real v3 address (DuckDuckGo), same vector as torLeakPrevention.test.ts. */
const DDG_LABEL = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad';

// ---------------------------------------------------------------------------------------------------------------
// Independent reference. Deliberately shares no code with either implementation: node:crypto SHA3-256 and a
// bit-string base32 codec. Construction per Tor rend-spec, "Encoding onion addresses"
// (https://spec.torproject.org/rend-spec/encoding-onion-addresses.html):
//   onion_address = base32(PUBKEY | CHECKSUM | VERSION) + ".onion"
//   CHECKSUM      = SHA3_256(".onion checksum" | PUBKEY | VERSION)[:2],  VERSION = 0x03
// ---------------------------------------------------------------------------------------------------------------
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

function encodeBase32(bytes: Uint8Array): string {
  let bits = '';
  for (const b of bytes) bits += b.toString(2).padStart(8, '0');
  let out = '';
  for (let i = 0; i + 5 <= bits.length; i += 5) out += ALPHABET[Number.parseInt(bits.slice(i, i + 5), 2)] as string;
  return out;
}

function decodeBase32(label: string): Uint8Array | null {
  let bits = '';
  for (const ch of label) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) return null;
    bits += v.toString(2).padStart(5, '0');
  }
  const out = new Uint8Array(Math.floor(bits.length / 8));
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  return out;
}

function checksum(pub: Uint8Array, version: number): Uint8Array {
  const h = createHash('sha3-256').update('.onion checksum').update(pub).update(Uint8Array.of(version)).digest();
  return Uint8Array.from(h.subarray(0, 2));
}

/** Encoder: `PUBKEY | CHECKSUM(over `sumVersion`) | VERSION(`version`)`. */
function label(pub: Uint8Array, version = 3, sumVersion = version): string {
  return encodeBase32(Uint8Array.from([...pub, ...checksum(pub, sumVersion), version]));
}

/** Reference verdict for a bare label. */
function refValid(l: string): boolean {
  if (!/^[a-z2-7]{56}$/.test(l)) return false;
  const raw = decodeBase32(l);
  if (raw === null || raw.length !== 35 || raw[34] !== 3) return false;
  const want = checksum(raw.subarray(0, 32), 3);
  return raw[32] === want[0] && raw[33] === want[1];
}

const accepts = (f: () => unknown): boolean => {
  try {
    f();
    return true;
  } catch {
    return false;
  }
};
const rpcAccepts = (url: string): boolean => accepts(() => validateRpcUrl(url, { allowOnionHttp: true }));
const onionAccepts = (url: string): boolean => accepts(() => validateOnionUrl(url, { allowHttp: true }));

const pubArb = fc.uint8Array({ minLength: 32, maxLength: 32 });
const schemeArb = fc.constantFrom('http', 'https');
const pathArb = fc.constantFrom('', '/', '/rpc', '/v2/key?x=1');
const posArb = fc.integer({ min: 0, max: 55 });
const RUNS = { numRuns: 150 } as const;

describe('single v3 onion checksum implementation (TOR-WP5)', () => {
  it('net-transport re-exports the chain-adapters function itself, from both entry points', () => {
    expect(chainAdaptersIsValidV3OnionHost).toBeTypeOf('function');
    expect(isValidV3OnionHost).toBe(chainAdaptersIsValidV3OnionHost);
    expect(browserIsValidV3OnionHost).toBe(chainAdaptersIsValidV3OnionHost);
  });

  it('onion.ts holds no private copy (no hash import or call, no UNVERIFIED remark) and points at the rend-spec construction', () => {
    const src = readFileSync(new URL('./onion.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/@noble\/hashes|sha3_256\s*\(|createHash/);
    expect(src).not.toContain('UNVERIFIED');
    expect(src).not.toMatch(/base32Decode|B32\b/);
    expect(src).toContain('@ghostpay/chain-adapters');
    expect(src).toContain('rend-spec');
  });

  it('the independent encoder reproduces a real address and the shared function accepts it', () => {
    const raw = decodeBase32(DDG_LABEL) as Uint8Array;
    expect(raw).toHaveLength(35);
    expect(label(raw.subarray(0, 32))).toBe(DDG_LABEL);
    expect(refValid(DDG_LABEL)).toBe(true);
    expect(isValidV3OnionHost(`${DDG_LABEL}.onion`)).toBe(true);
  });
});

describe('validateRpcUrl and validateOnionUrl agree on v3 onion URLs (TOR-WP5)', () => {
  it('real DuckDuckGo v3 vector: accepted by both over https and http; one mutated character is rejected by both', () => {
    for (const scheme of ['http', 'https']) {
      expect(rpcAccepts(`${scheme}://${DDG_LABEL}.onion/`)).toBe(true);
      expect(onionAccepts(`${scheme}://${DDG_LABEL}.onion/`)).toBe(true);
      const mutated = `${DDG_LABEL.slice(0, 10)}${DDG_LABEL[10] === 'a' ? 'b' : 'a'}${DDG_LABEL.slice(11)}`;
      expect(refValid(mutated)).toBe(false);
      expect(rpcAccepts(`${scheme}://${mutated}.onion/`)).toBe(false);
      expect(onionAccepts(`${scheme}://${mutated}.onion/`)).toBe(false);
    }
  });

  it('http is refused by both unless explicitly allowed', () => {
    const url = `http://${DDG_LABEL}.onion/`;
    expect(accepts(() => validateRpcUrl(url))).toBe(false);
    expect(accepts(() => validateOnionUrl(url))).toBe(false);
    expect(accepts(() => validateRpcUrl(`https://${DDG_LABEL}.onion/`))).toBe(true);
    expect(accepts(() => validateOnionUrl(`https://${DDG_LABEL}.onion/`))).toBe(true);
  });

  it('every independently encoded valid v3 address is accepted by both', () => {
    fc.assert(
      fc.property(pubArb, schemeArb, pathArb, (pub, scheme, path) => {
        const url = `${scheme}://${label(pub)}.onion${path}`;
        expect(refValid(label(pub))).toBe(true);
        expect(rpcAccepts(url)).toBe(true);
        expect(onionAccepts(url)).toBe(true);
        expect(isValidV3OnionHost(`${label(pub)}.onion`)).toBe(true);
      }),
      RUNS,
    );
  });

  it('one base32 character changed: both agree with the reference (checksum or version byte breaks)', () => {
    fc.assert(
      fc.property(pubArb, schemeArb, posArb, fc.integer({ min: 1, max: 31 }), (pub, scheme, pos, delta) => {
        const l = label(pub);
        const repl = ALPHABET[(ALPHABET.indexOf(l[pos] as string) + delta) % 32] as string;
        const m = `${l.slice(0, pos)}${repl}${l.slice(pos + 1)}`;
        expect(m).not.toBe(l);
        const url = `${scheme}://${m}.onion/`;
        const want = refValid(m);
        expect(rpcAccepts(url)).toBe(want);
        expect(onionAccepts(url)).toBe(want);
        expect(isValidV3OnionHost(`${m}.onion`)).toBe(want);
      }),
      RUNS,
    );
  });

  it('wrong length (shorter, longer, v2-sized) is rejected by both', () => {
    fc.assert(
      fc.property(pubArb, schemeArb, fc.integer({ min: 1, max: 55 }), (pub, scheme, cut) => {
        const l = label(pub);
        for (const m of [l.slice(0, 56 - cut), `${l}${l[0] as string}`, `${l}${l}`, l.slice(0, 16)]) {
          const url = `${scheme}://${m}.onion/`;
          expect(rpcAccepts(url)).toBe(false);
          expect(onionAccepts(url)).toBe(false);
          expect(isValidV3OnionHost(`${m}.onion`)).toBe(false);
        }
      }),
      RUNS,
    );
  });

  it('wrong version byte is rejected by both, even with a self-consistent checksum', () => {
    fc.assert(
      fc.property(pubArb, schemeArb, fc.constantFrom(0, 1, 2, 4, 5, 255), (pub, scheme, version) => {
        for (const m of [label(pub, version), label(pub, version, 3), label(pub, 3, version)]) {
          if (m === label(pub)) continue;
          const url = `${scheme}://${m}.onion/`;
          expect(refValid(m)).toBe(false);
          expect(rpcAccepts(url)).toBe(false);
          expect(onionAccepts(url)).toBe(false);
        }
      }),
      RUNS,
    );
  });

  it('non-canonical case is rejected by both (one letter, the whole host, the TLD)', () => {
    fc.assert(
      fc.property(
        pubArb.filter((p) => /[a-z]/.test(label(p))),
        schemeArb,
        fc.nat(),
        (pub, scheme, n) => {
          const l = label(pub);
          const letters = [...l].flatMap((c, i) => (/[a-z]/.test(c) ? [i] : []));
          const at = letters[n % letters.length] as number;
          const one = `${l.slice(0, at)}${(l[at] as string).toUpperCase()}${l.slice(at + 1)}`;
          for (const host of [`${one}.onion`, `${l.toUpperCase()}.onion`, `${l}.ONION`, `${l}.Onion`]) {
            const url = `${scheme}://${host}/`;
            expect(rpcAccepts(url)).toBe(false);
            expect(onionAccepts(url)).toBe(false);
          }
          expect(isValidV3OnionHost(`${one}.onion`)).toBe(false);
        },
      ),
      RUNS,
    );
  });

  it('trailing dot, userinfo and percent-escapes are rejected by both', () => {
    fc.assert(
      fc.property(pubArb, schemeArb, posArb, (pub, scheme, pos) => {
        const l = label(pub);
        const c = l[pos] as string;
        const escaped = `${l.slice(0, pos)}%${c.charCodeAt(0).toString(16).toUpperCase()}${l.slice(pos + 1)}`;
        const urls = [
          `${scheme}://${l}.onion./`,
          `${scheme}://${l}.onion.:8545/`,
          `${scheme}://user@${l}.onion/`,
          `${scheme}://user:pw@${l}.onion/`,
          `${scheme}://@${l}.onion/`,
          `${scheme}://${escaped}.onion/`,
          `${scheme}://${l}%2Eonion/`,
          `${scheme}://${l}.onion/#frag`,
        ];
        for (const url of urls) {
          expect(rpcAccepts(url)).toBe(false);
          expect(onionAccepts(url)).toBe(false);
        }
      }),
      RUNS,
    );
  });

  // Known, benign difference, pinned so it cannot drift silently. validateRpcUrl lets the WHATWG URL parser
  // lower-case the scheme (and returns the normalized string); validateOnionUrl matches the RAW scheme
  // case-sensitively on purpose (NP-T-7: non-canonical input must not be normalized into acceptance), so it is the
  // stricter of the two. Both validate the host identically; only the scheme spelling differs.
  describe('uppercase-scheme differences (pinned)', () => {
    const SCHEMES = ['HTTPS', 'HTTP', 'Https', 'Http', 'hTTps', 'hTTp', 'httpS', 'httP', 'HtTpS'] as const;
    it.each(SCHEMES)('%s://<valid v3>: validateRpcUrl accepts and normalizes, validateOnionUrl rejects', (scheme) => {
      const url = `${scheme}://${DDG_LABEL}.onion/`;
      expect(rpcAccepts(url)).toBe(true);
      expect(validateRpcUrl(url, { allowOnionHttp: true })).toBe(`${scheme.toLowerCase()}://${DDG_LABEL}.onion/`);
      expect(onionAccepts(url)).toBe(false);
    });
    it.each(SCHEMES)('%s://<invalid v3>: both reject (host check is identical)', (scheme) => {
      const bad = `${DDG_LABEL.slice(0, 20)}${DDG_LABEL[20] === 'a' ? 'b' : 'a'}${DDG_LABEL.slice(21)}`;
      const url = `${scheme}://${bad}.onion/`;
      expect(rpcAccepts(url)).toBe(false);
      expect(onionAccepts(url)).toBe(false);
    });
  });
});
