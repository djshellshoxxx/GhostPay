/**
 * Light structured fuzz and stress for the parsers and planners.
 *
 * `contract-fuzz.test.ts` feeds random runtime types to every export. This file mutates *valid*
 * inputs (the shape a real attacker or corrupted store produces) and checks semantic properties of
 * the results, then runs the hot paths at their documented size limits under a time budget.
 * Seeded (fast-check `seed`, `seededRng`), so every failure reproduces.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  MAX_MARKUP_LENGTH,
  MH_IDS,
  MetadataHardeningError,
  alignedScanRange,
  buildCsp,
  dedupeLogs,
  deriveInvoiceKeyRange,
  findUnsafeAnchors,
  orderInputs,
  orderOutputs,
  padBody,
  parseEndpoint,
  parseHardeningJson,
  planRelease,
  sriDigest,
  stripPad,
  stripPsbtFingerprints,
  validateHardening,
  verifySri,
  type PsbtRecord,
} from './index.js';
import { seededRng } from './testutil.testutil.js';

const SEED = 0x6d68_2026;
/** Successful (non-rejected) cases per property, so no property passes by rejecting everything. */
const hits = { settings: 0, pad: 0, endpoint: 0, csp: 0 };
const RUNS = 400;

/** Returns the result, or `undefined` when the call failed with the package's typed error; anything else fails the test. */
function typedOrValue<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch (e) {
    if (e instanceof MetadataHardeningError) return undefined;
    throw e;
  }
}

/** Seeded string mutation: insert, delete or replace characters drawn from a hostile alphabet. */
function mutate(base: string, alphabet: string, steps: readonly [number, number, number][]): string {
  let s = base;
  for (const [op, pos, ch] of steps) {
    const i = s.length === 0 ? 0 : pos % (s.length + 1);
    const c = alphabet[ch % alphabet.length]!;
    if (op === 0) s = s.slice(0, i) + c + s.slice(i);
    else if (op === 1) s = s.slice(0, i) + s.slice(i + 1);
    else s = s.slice(0, i) + c + s.slice(i + 1);
  }
  return s;
}
const mutations = fc.array(fc.tuple(fc.integer({ min: 0, max: 2 }), fc.nat(), fc.nat()), { maxLength: 12 });

describe('fuzz: findUnsafeAnchors on mutated real markup', () => {
  const CORPUS = [
    '<p>x</p><a href="https://e.example" target="_blank" rel="noopener noreferrer">ok</a>',
    '<a target=_blank href=/x>bad</a><A TARGET="_BLANK" REL="noreferrer">half</A>',
    '<!-- <a target="_blank"> --><script>"<a target=_blank>"</script><a title=">" target="_blank">t</a>',
  ];
  const ALPHABET = '<>"\'= /\t\nabtrgeklnopfAT_-!';

  it('returns increasing anchor ordinals bounded by the number of <a substrings, deterministically', () => {
    fc.assert(
      fc.property(fc.constantFrom(...CORPUS), mutations, (base, steps) => {
        const markup = mutate(base, ALPHABET, steps);
        const first = findUnsafeAnchors(markup);
        expect(findUnsafeAnchors(markup)).toEqual(first);
        const anchors = (markup.match(/<a/gi) ?? []).length;
        expect(new Set(first.map((f) => `${f.index}:${f.reason}`)).size).toBe(first.length);
        let last = -1;
        let lastLink = -1;
        for (const f of first) {
          expect(f.index).toBeGreaterThanOrEqual(last);
          last = f.index;
          if (f.reason === 'UNMODELLED_CONTENT') {
            // Carries the ordinal of the next link (WS-4: the input ended inside a comment or script,
            // or a script holds "<!--"); only those constructs can come out of this corpus and alphabet.
            expect(f.index).toBeLessThanOrEqual(anchors);
            expect(markup).toMatch(/<[!?/]|<script/i);
            continue;
          }
          // `index` is the ordinal among <a> start tags, so it is below the count of "<a" substrings.
          expect(f.index).toBeGreaterThan(lastLink);
          lastLink = f.index;
          expect(f.index).toBeLessThan(anchors);
          expect(['MISSING_REL', 'MISSING_NOREFERRER', 'MISSING_NOOPENER']).toContain(f.reason);
        }
      }),
      { seed: SEED, numRuns: RUNS },
    );
  });

  it('never reports a link for markup that has no target attribute', () => {
    fc.assert(
      fc.property(fc.constantFrom(...CORPUS), mutations, (base, steps) => {
        const markup = mutate(base, ALPHABET, steps);
        if (/target/i.test(markup)) return;
        // Only the WS-4 sentinel can remain (a mutation can leave a comment or script unterminated).
        const found = findUnsafeAnchors(markup);
        expect(found.filter((f) => f.reason !== 'UNMODELLED_CONTENT')).toEqual([]);
        if (found.length > 0) expect(markup).toMatch(/<[!?/]|<script/i);
      }),
      { seed: SEED + 1, numRuns: RUNS },
    );
  });
});

describe('fuzz: parseHardeningJson on mutated persisted settings', () => {
  const valid = JSON.stringify({ enabled: Object.fromEntries(MH_IDS.map((id, i) => [id, i % 3 === 0])), tagMode: 'full' });
  const ALPHABET = '{}[]":,tfnul0123456789e-_ \\MHID';

  it('either fails typed or returns complete boolean settings without blocking conflicts and no prototype pollution', () => {
    fc.assert(
      fc.property(fc.constantFrom(valid, '{"enabled":{"__proto__":{"x":true}}}', '{"enabled":{},"tagMode":"mask:3"}'), mutations, (base, steps) => {
        const out = typedOrValue(() => parseHardeningJson(mutate(base, ALPHABET, steps)));
        expect(({} as Record<string, unknown>).x).toBeUndefined();
        if (out === undefined) return;
        hits.settings++;
        expect(Object.keys(out.enabled).sort()).toEqual([...MH_IDS].sort());
        for (const id of MH_IDS) expect(typeof out.enabled[id]).toBe('boolean');
        expect(validateHardening(out).errors).toEqual([]);
        expect(Object.isFrozen(out) && Object.isFrozen(out.enabled)).toBe(true);
      }),
      { seed: SEED + 2, numRuns: RUNS },
    );
  });
});

describe('fuzz: padBody / stripPad round trip', () => {
  const body = fc.dictionary(
    fc.string({ maxLength: 12 }).filter((k) => k !== 'pad'),
    fc.oneof(fc.string({ maxLength: 60 }), fc.integer(), fc.boolean(), fc.constant(null), fc.array(fc.string({ maxLength: 8 }), { maxLength: 4 })),
    { maxKeys: 12 },
  );

  it('pads to an exact bucket byte length and strips back to the same object', () => {
    const rng = seededRng(SEED);
    const enc = new TextEncoder();
    fc.assert(
      fc.property(body, (b) => {
        const text = typedOrValue(() => padBody(b, [512, 1024, 4096], rng));
        if (text === undefined) return;
        hits.pad++;
        expect([512, 1024, 4096]).toContain(enc.encode(text).length);
        expect(stripPad(JSON.parse(text) as Record<string, unknown>)).toEqual(JSON.parse(JSON.stringify(b)));
      }),
      { seed: SEED + 3, numRuns: RUNS },
    );
  });
});

describe('fuzz: stripPsbtFingerprints on random record maps', () => {
  const rec = fc.record({
    keyType: fc.oneof(fc.integer({ min: 0, max: 0x20 }), fc.constantFrom(0xfb, 0xfc, 0xff, 0x1_0000)),
    key: fc.uint8Array({ maxLength: 8 }).map((u) => Buffer.from(u).toString('hex')),
    value: fc.uint8Array({ maxLength: 8 }).map((u) => Buffer.from(u).toString('hex')),
  });
  // Unique (type, key) per map: BIP-174 duplicates are rejected (tested in audit-20261203.test.ts).
  const map = fc.uniqueArray(rec, { maxLength: 10, selector: (r) => `${r.keyType}:${r.key}` });
  const GLOBAL_KEEP = new Set([0x00, 0x02, 0x03, 0x04, 0x05, 0x06, 0xfb]);
  const INPUT_KEEP = new Set([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x07, 0x08, 0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x17, 0x18]);
  const OUTPUT_KEEP = new Set([0x00, 0x01, 0x03, 0x04, 0x05, 0x06]);

  it('keeps only allowlisted types, conserves the record count and never mutates its input', () => {
    fc.assert(
      fc.property(map, fc.array(map, { maxLength: 4 }), fc.array(map, { maxLength: 4 }), (global, inputs, outputs) => {
        const psbt = structuredClone({ global, inputs, outputs });
        const before = JSON.stringify(psbt);
        const { psbt: out, removed } = stripPsbtFingerprints('signet', psbt);
        expect(JSON.stringify(psbt)).toBe(before);
        const kept = (m: readonly PsbtRecord[], allow: Set<number>): number => {
          for (const r of m) expect(allow.has(r.keyType)).toBe(true);
          return m.length;
        };
        const total = global.length + inputs.flat().length + outputs.flat().length;
        const keptCount = kept(out.global, GLOBAL_KEEP) + out.inputs.reduce((n, m) => n + kept(m, INPUT_KEEP), 0) + out.outputs.reduce((n, m) => n + kept(m, OUTPUT_KEEP), 0);
        expect(keptCount + removed).toBe(total);
      }),
      { seed: SEED + 4, numRuns: RUNS },
    );
  });
});

describe('fuzz: parseEndpoint and buildCsp on mutated URLs', () => {
  const ALPHABET = ':/@?#.%[]; \'"\\\tAZaz09-_';
  const BASES = ['https://rpc.example/v1/key', 'http://127.0.0.1:8545', 'https://[::1]/x//', 'wss://ws.example'];

  it('parseEndpoint output never carries credentials, query or fragment and is idempotent', () => {
    fc.assert(
      fc.property(fc.constantFrom(...BASES), mutations, (base, steps) => {
        const out = typedOrValue(() => parseEndpoint(mutate(base, ALPHABET, steps)));
        if (out === undefined) return;
        hits.endpoint++;
        const u = new URL(out);
        expect(u.username + u.password + u.search + u.hash).toBe('');
        expect(['https:', 'http:']).toContain(u.protocol);
        expect(parseEndpoint(out)).toBe(out);
      }),
      { seed: SEED + 5, numRuns: RUNS },
    );
  });

  it('buildCsp output always has exactly ten directives and no quote outside the fixed keywords', () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.constantFrom(...BASES), mutations), { maxLength: 4 }), (list) => {
        const csp = typedOrValue(() => buildCsp(list.map(([b, s]) => mutate(b, ALPHABET, s))));
        if (csp === undefined) return;
        hits.csp++;
        expect(csp.split(';')).toHaveLength(10);
        expect(csp.replaceAll("'self'", '').replaceAll("'none'", '')).not.toMatch(/['",\\]/);
      }),
      { seed: SEED + 6, numRuns: RUNS },
    );
  });
});

describe('fuzz: SRI round trip and single-bit tamper', () => {
  it('a digest verifies its bytes and fails after any one-bit flip', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 1, maxLength: 256 }), fc.nat(), fc.constantFrom<'sha256' | 'sha384' | 'sha512'>('sha256', 'sha384', 'sha512'), (bytes, bit, algo) => {
        const integrity = sriDigest(bytes, algo);
        expect(verifySri(bytes, integrity)).toBe(true);
        const t = Uint8Array.from(bytes);
        t[bit % t.length]! ^= 1 << (bit % 8);
        expect(verifySri(t, integrity)).toBe(false);
      }),
      { seed: SEED + 7, numRuns: RUNS },
    );
  });
});

describe('fuzz: no property above passed vacuously', () => {
  it('each typed-or-value property saw successful cases', () => {
    expect(hits.settings).toBeGreaterThan(20);
    expect(hits.pad).toBeGreaterThan(RUNS / 2);
    expect(hits.endpoint).toBeGreaterThan(20);
    expect(hits.csp).toBeGreaterThan(20);
  });
});

describe('stress: documented size limits finish within a time budget', () => {
  const budget = (ms: number, run: () => void): number => {
    const t0 = performance.now();
    run();
    const dt = performance.now() - t0;
    expect(dt).toBeLessThan(ms);
    return dt;
  };

  it('findUnsafeAnchors at MAX_MARKUP_LENGTH of dense anchors is linear', () => {
    const unit = '<a target=_blank x>';
    const markup = unit.repeat(Math.floor(MAX_MARKUP_LENGTH / unit.length));
    let n = 0;
    budget(10_000, () => { n = findUnsafeAnchors(markup).length; });
    expect(n).toBe(Math.floor(MAX_MARKUP_LENGTH / unit.length));
    expect(() => findUnsafeAnchors(markup + 'x'.repeat(unit.length))).toThrow(MetadataHardeningError);
  });

  it('planRelease with 100 000 sweeps schedules each id exactly once', () => {
    const sweeps = Array.from({ length: 100_000 }, (_, i) => ({ id: `s${i}`, deadlineSec: 10_000_000 }));
    let ranks: number[] = [];
    budget(10_000, () => {
      const plan = planRelease(sweeps, { chainId: 11155111, nowMs: 1_000_000, windowSec: 60 }, seededRng(SEED));
      ranks = plan.map((d) => (d.status === 'scheduled' ? d.rank : -1));
    });
    expect(new Set(ranks).size).toBe(100_000);
    expect(Math.min(...ranks)).toBe(0);
  });

  it('dedupeLogs over 200 000 logs with 50 % duplicates keeps each key once', () => {
    const logs = Array.from({ length: 200_000 }, (_, i) => ({ blockNumber: BigInt(i % 100_000), k: `k${i % 100_000}` }));
    const seen = new Set<string>();
    let out: unknown[] = [];
    budget(10_000, () => { out = dedupeLogs(logs, 0, seen, (l) => l.k); });
    expect(out).toHaveLength(100_000);
    expect(seen.size).toBe(100_000);
  });

  it('orderInputs / orderOutputs at 10 000 items are permutations under every strategy', () => {
    const rng = seededRng(SEED);
    const inputs = Array.from({ length: 10_000 }, (_, i) => ({ txid: (i * 2654435761 >>> 0).toString(16).padStart(64, '0'), vout: i % 7 }));
    const outputs = Array.from({ length: 10_000 }, (_, i) => ({ amountSats: BigInt((i * 7919) % 5000 + 546), scriptPubKey: `0014${(i % 97).toString(16).padStart(40, '0')}` }));
    budget(10_000, () => {
      for (const s of ['bip69', 'shuffle', 'none'] as const) {
        const oi = orderInputs('regtest', inputs, s, rng);
        expect([...oi.order].sort((a, b) => a - b)).toEqual(inputs.map((_, i) => i));
        const oo = orderOutputs('regtest', outputs, s, rng);
        expect(oo.items.map((_, i) => oo.items[i] === outputs[oo.order[i]!])).not.toContain(false);
      }
    });
  });

  it('alignedScanRange with the request cap stays bounded', () => {
    budget(5_000, () => {
      const r = alignedScanRange({ chainId: 84532, wantedFrom: 0, head: 9_999_000, grid: 1000, windowSize: 1000, maxRequests: 10_000 }, seededRng(SEED));
      expect(r.windows.length).toBeLessThanOrEqual(10_000);
    });
  });

  it('deriveInvoiceKeyRange of 200 keys gives 200 distinct spend keys', () => {
    const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
    let keys: ReturnType<typeof deriveInvoiceKeyRange> = [];
    budget(30_000, () => { keys = deriveInvoiceKeyRange(seed, 4_294_967_000, 200); });
    expect(new Set(keys.map((k) => k.metaAddress)).size).toBe(200);
  });
});
