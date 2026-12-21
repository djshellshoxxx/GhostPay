import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { NewInvoice, ParsedInvoice, SignedInvoice } from '@ghostpay/invoice-schema';
import {
  buildInvoice,
  encodeInvoiceLink,
  extractInvoiceFragment,
  invoiceBuilder,
  parseInvoiceLink,
  signInvoiceWith,
} from './builder.js';
import { createClient } from './client.js';
import {
  SdkConfigError,
  SdkHttpError,
  SdkInputError,
  SdkInvoiceError,
  SdkResponseError,
} from './errors.js';
import { TypedEmitter, type SdkEvent } from './events.js';
import { NOW, SIGNER, SIGNING_KEY, input, testRng } from './fixtures.testutil.js';
import { createMerchantApi, normalizeBaseUrl, type FetchLike } from './merchant.js';
import {
  TEST_CHAIN_ID_MAX,
  TEST_CHAIN_ID_MIN,
  TEST_MEMO_PREFIX,
  verifyFragment,
  verifyInvoice,
  type VerifyOptions,
} from './verify.js';

const SEEDS = {
  baseUrl: 2026121701,
  parseLink: 2026121702,
  encodeLink: 2026121703,
  verify: 2026121704,
  merchant: 2026121705,
  builder: 2026121706,
} as const;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function hasCtl(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

const hostArb = fc.oneof(
  fc.constant('pay.example.test'),
  fc.constant('merchant.example.test'),
  fc.constant('localhost'),
  fc.constant('localhost:8787'),
  fc.constant('127.0.0.1'),
  fc.constant('127.0.0.1:8080'),
  fc.constant('[::1]'),
  fc.constant('[::1]:8080'),
  fc.constant('[::1'),
  fc.constant('localhost.evil.test'),
  fc.constant('0.0.0.0'),
  fc.constant('[::ffff:127.0.0.1]'),
  fc.constant('127.0.0.2'),
  fc.constant('127.1'),
  fc.constant('evil.test'),
);

const schemeArb = fc.oneof(
  fc.constant('https://'),
  fc.constant('HTTPS://'),
  fc.constant('http://'),
  fc.constant('https:///'),
  fc.constant('https:/'),
  fc.constant('https:'),
  fc.constant('https://\\'),
  fc.constant('https:\\\\'),
  fc.constant('javascript:'),
  fc.constant('data:text/html,'),
  fc.constant('file:///'),
  fc.constant('ftp://'),
  fc.constant('ws://'),
  fc.constant(''),
);

const authPrefixArb = fc.oneof(
  fc.constant(''),
  fc.constant('u:p@'),
  fc.constant('user@'),
  fc.constant(':pass@'),
  fc.constant('@'),
);

const suffixArb = fc.oneof(
  fc.constant(''),
  fc.constant('/'),
  fc.constant('/api'),
  fc.constant('/api/'),
  fc.constant('/pay'),
  fc.constant('/@handle'),
  fc.constant('\\@evil.com'),
  fc.constant('/?'),
  fc.constant('/?a=1'),
  fc.constant('/#'),
  fc.constant('/#h'),
  fc.constant('/\r\n'),
  fc.constant('/\t'),
  fc.constant('/\u0000'),
);

const urlCandidateArb = fc.oneof(
  fc
    .tuple(
      fc.oneof(fc.constant(''), fc.constant(' '), fc.constant('\t')),
      schemeArb,
      authPrefixArb,
      hostArb,
      suffixArb,
      fc.oneof(fc.constant(''), fc.constant(' '), fc.constant('\n')),
    )
    .map(([pre, scheme, auth, host, suf, post]) => `${pre}${scheme}${auth}${host}${suf}${post}`),
  fc.string({ maxLength: 64 }),
);

const hex32Arb = fc.stringMatching(/^[0-9a-f]{32}$/);
const currencyArb = fc.stringMatching(/^[A-Z]{3}$/);
const decMinorArb = fc.oneof(fc.constant('0'), fc.integer({ min: 1, max: 999_999_999 }).map(String));

describe('SDK deterministic seeded fuzz suite (12,500 cases)', () => {
  it(`fuzzes normalizeBaseUrl invariants (3,000 cases, seed=${SEEDS.baseUrl})`, () => {
    fc.assert(
      fc.property(fc.oneof(urlCandidateArb, fc.constant(null), fc.integer(), fc.boolean()), (raw) => {
        let out: string | undefined;
        let err: unknown;
        try {
          out = normalizeBaseUrl(raw as string);
        } catch (e) {
          err = e;
        }
        if (err !== undefined) {
          expect(err).toBeInstanceOf(SdkConfigError);
          if (typeof raw === 'string' && raw.length >= 12 && err instanceof Error) {
            expect(err.message).not.toContain(raw);
          }
          return;
        }
        if (out === undefined) throw new Error('expected normalized URL');
        expect(out.endsWith('/')).toBe(false);
        expect(out.includes('?')).toBe(false);
        expect(out.includes('#')).toBe(false);
        expect(out.includes('\\')).toBe(false);
        expect(hasCtl(out)).toBe(false);
        const u = new URL(out);
        expect(u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname))).toBe(true);
        expect(u.username).toBe('');
        expect(u.password).toBe('');
        expect(normalizeBaseUrl(out)).toBe(out);
      }),
      { numRuns: 3000, seed: SEEDS.baseUrl, endOnFailure: true },
    );
  });

  it(`fuzzes parseInvoiceLink & client.invoices.verify prefix and fragment safety (2,500 cases, seed=${SEEDS.parseLink})`, async () => {
    const signed = signInvoiceWith(buildInvoice(input(), testRng()), SIGNING_KEY);
    const validFrag = await encodeInvoiceLink(signed);
    const client = createClient({ now: () => NOW * 1000 });
    const events: SdkEvent[] = [];
    client.on((e) => void events.push(e));

    const badPrefixArb = fc
      .tuple(
        fc.oneof(fc.constant(''), fc.constant(' '), fc.constant('\t')),
        fc.oneof(
          fc.constant('javascript:alert(1)'),
          fc.constant('data:text/html,<script>1</script>'),
          fc.constant('file:///etc/passwd'),
          fc.constant('ftp://pay.example.test/p'),
          fc.constant('http://remote.example.test/p'),
          fc.constant('http://localhost.evil.test/p'),
          fc.constant('http://0.0.0.0/p'),
          fc.constant('http://127.1/p'),
          fc.constant('https://u:p@pay.example.test/p'),
          fc.constant('https://@pay.example.test/p'),
          fc.constant('https:///@example.com/pay'),
          fc.constant('https://\\@example.com/pay'),
          fc.constant('https:/@example.com/pay'),
          fc.constant('https:@example.com/pay'),
          fc.constant('https://pay.example.com\\@evil.com'),
          fc.constant('https://[::1'),
          fc.constant('not a url'),
          fc.constant('https://pay.example.test/p\r\n'),
        ),
        fc.oneof(fc.constant(''), fc.constant(' '), fc.constant('\n')),
      )
      .map(([a, b, c]) => `${a}${b}${c}`);

    const linkArb = fc.oneof(
      { weight: 10, arbitrary: badPrefixArb.map((prefix) => `${prefix}${validFrag}`) },
      { weight: 6, arbitrary: fc.string({ maxLength: 80 }) },
      { weight: 5, arbitrary: fc.string({ maxLength: 40 }).map((s) => `#gpi=v1.${s}`) },
      {
        weight: 2,
        arbitrary: fc.constantFrom(
          validFrag,
          `${validFrag} `,
          `${validFrag}\r\n`,
          `https://pay.example.test/p${validFrag}`,
          `http://localhost:3000/p${validFrag}`,
          `http://127.0.0.1:8080/p${validFrag}`,
          `http://[::1]:8080/p${validFrag}`,
        ),
      },
      { weight: 2, arbitrary: fc.oneof(fc.constant(null as unknown as string), fc.integer().map((n) => n as unknown as string)) },
    );

    await fc.assert(
      fc.asyncProperty(linkArb, async (candidate) => {
        const extracted = extractInvoiceFragment(candidate);
        let parsedOk = false;
        let parseErr: unknown;
        try {
          await parseInvoiceLink(candidate);
          parsedOk = true;
        } catch (e) {
          parseErr = e;
        }
        if (!parsedOk) {
          expect(parseErr instanceof SdkInputError || parseErr instanceof SdkInvoiceError).toBe(true);
          expect(parseErr instanceof Error ? parseErr.message : '').not.toContain('gpi=v1.');
          if (extracted === undefined) expect(parseErr).toBeInstanceOf(SdkInputError);
        }

        const verified = await client.invoices.verify(candidate);
        if (parsedOk) {
          expect(extracted).toBeDefined();
          expect(verified.parsed).toBe(true);
          expect(typeof candidate).toBe('string');
          expect(hasCtl(candidate)).toBe(false);
          expect(candidate).toBe(candidate.trim());
          if (!candidate.startsWith('#gpi=v1.')) {
            const prefix = candidate.slice(0, candidate.indexOf('#'));
            const u = new URL(prefix);
            expect(u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname))).toBe(true);
            expect(u.username).toBe('');
            expect(u.password).toBe('');
          }
        } else {
          expect(verified.parsed).toBe(false);
          expect(verified.verdict).toBeUndefined();
        }
      }),
      { numRuns: 2500, seed: SEEDS.parseLink, endOnFailure: true },
    );

    const dump = JSON.stringify(events);
    expect(dump).not.toContain('gpi=v1.');
    expect(dump).not.toContain(signed.invoice.nonce);
  });

  it(`fuzzes encodeInvoiceLink baseUrl boundary and roundtrip safety (1,500 cases, seed=${SEEDS.encodeLink})`, async () => {
    const signed: SignedInvoice = signInvoiceWith(buildInvoice(input(), testRng()), SIGNING_KEY);
    // Keep valid URLs ~10% so total secp256k1 encode operations stay fast while heavily fuzzing rejects
    const baseArb = fc.oneof(
      { weight: 8, arbitrary: urlCandidateArb },
      { weight: 1, arbitrary: fc.constantFrom('https://pay.example.test/p', 'http://localhost:5173/p', 'http://127.0.0.1:8080/', 'http://[::1]:8080/pay') },
      { weight: 1, arbitrary: fc.oneof(fc.constant(null), fc.integer(), fc.constant('https://m.test/?'), fc.constant('https://m.test/#')) },
    );

    await fc.assert(
      fc.asyncProperty(baseArb, async (baseUrl) => {
        let link: string | undefined;
        let err: unknown;
        try {
          link = await encodeInvoiceLink(signed, { baseUrl: baseUrl as string });
        } catch (e) {
          err = e;
        }
        if (err !== undefined) {
          expect(err).toBeInstanceOf(SdkInputError);
          return;
        }
        if (link === undefined) throw new Error('expected encoded link');
        const hashAt = link.indexOf('#gpi=v1.');
        expect(hashAt).toBeGreaterThan(0);
        const prefix = link.slice(0, hashAt);
        expect(prefix.includes('?')).toBe(false);
        expect(prefix.includes('#')).toBe(false);
        expect(hasCtl(prefix)).toBe(false);
        const u = new URL(prefix);
        expect(u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname))).toBe(true);
        expect(u.username).toBe('');
        expect(u.password).toBe('');
      }),
      { numRuns: 1500, seed: SEEDS.encodeLink, endOnFailure: true },
    );
  });

  it(`fuzzes verifyInvoice & verifyFragment policy, independent pinning, clock, and tamper invariants (2,500 cases, seed=${SEEDS.verify})`, async () => {
    const liveParsed = await parseInvoiceLink(
      await encodeInvoiceLink(signInvoiceWith(buildInvoice(input({ chainId: 8453 }), testRng()), SIGNING_KEY)),
      { pinnedSigners: [SIGNER] },
    );
    const liveUnpinned = await parseInvoiceLink(
      await encodeInvoiceLink(signInvoiceWith(buildInvoice(input({ chainId: 1 }), testRng()), SIGNING_KEY)),
    );
    const testMarked = await parseInvoiceLink(
      await encodeInvoiceLink(
        signInvoiceWith(buildInvoice(input({ chainId: 31337, memo: `${TEST_MEMO_PREFIX}order` }), testRng()), SIGNING_KEY),
      ),
    );
    const testUnmarked = await parseInvoiceLink(
      await encodeInvoiceLink(signInvoiceWith(buildInvoice(input({ chainId: 31399, memo: 'plain' }), testRng()), SIGNING_KEY)),
    );
    const baseFixtures = [liveParsed, liveUnpinned, testMarked, testUnmarked];

    const parsedArb = fc.record({
      fixtureIdx: fc.integer({ min: 0, max: baseFixtures.length - 1 }),
      sigValid: fc.oneof(fc.boolean(), fc.constant('false'), fc.constant(1), fc.constant(null)),
      pinned: fc.oneof(fc.boolean(), fc.constant('true'), fc.constant(1)),
      encrypted: fc.oneof(fc.boolean(), fc.constant('true')),
      corruptExpiry: fc.boolean(),
    });

    const optsArb = fc.record({
      nowSeconds: fc.oneof(
        fc.integer({ min: NOW - 10, max: NOW + 5000 }),
        fc.constantFrom(-1, 1.5, NaN, Infinity, -Infinity, '1800000000' as unknown as number),
      ),
      mode: fc.oneof(
        fc.constantFrom('live', 'test', 'any', undefined),
        fc.constantFrom('LIVE', 'prod', '', null, 42),
      ),
      expectedChainId: fc.oneof(
        fc.constantFrom(undefined, 1, 8453, 31337, 31399),
        fc.constantFrom(0, -1, 1.5, NaN, Infinity, '8453'),
      ),
      passPins: fc.boolean(),
    });

    fc.assert(
      fc.property(parsedArb, optsArb, (pSpec, oSpec) => {
        const base = baseFixtures[pSpec.fixtureIdx];
        if (base === undefined) return;
        const candidate: ParsedInvoice = {
          ...base,
          invoice: pSpec.corruptExpiry ? { ...base.invoice, expiresAt: NaN } : base.invoice,
          encrypted: pSpec.encrypted as boolean,
          verification: {
            signatureValid: pSpec.sigValid as boolean,
            signerPinned: pSpec.pinned as boolean,
          },
        };
        const options: VerifyOptions = {
          nowSeconds: oSpec.nowSeconds,
          ...(oSpec.mode === undefined ? {} : { mode: oSpec.mode as unknown as 'live' }),
          ...(oSpec.expectedChainId === undefined ? {} : { expectedChainId: oSpec.expectedChainId as unknown as number }),
          ...(oSpec.passPins ? { pinnedSigners: [SIGNER] } : {}),
        };

        const validNow = typeof oSpec.nowSeconds === 'number' && Number.isSafeInteger(oSpec.nowSeconds) && oSpec.nowSeconds >= 0;
        const validMode = oSpec.mode === undefined || oSpec.mode === 'live' || oSpec.mode === 'test' || oSpec.mode === 'any';
        const validExpected =
          oSpec.expectedChainId === undefined ||
          (typeof oSpec.expectedChainId === 'number' && Number.isSafeInteger(oSpec.expectedChainId) && oSpec.expectedChainId >= 1);

        if (!validNow) {
          expect(() => verifyInvoice(candidate, options)).toThrow(SdkInvoiceError);
          return;
        }
        if (!validMode || !validExpected || pSpec.corruptExpiry) {
          expect(() => verifyInvoice(candidate, options)).toThrow(SdkInputError);
          return;
        }

        const v = verifyInvoice(candidate, options);
        const effMode = oSpec.mode ?? 'live';
        const isTestChain = base.invoice.chainId >= TEST_CHAIN_ID_MIN && base.invoice.chainId <= TEST_CHAIN_ID_MAX;

        expect(v.ok).toBe(v.blockers.length === 0);
        expect(v.mayShowVerifiedSeller).toBe(v.trust === 'trusted-seller');
        expect(Number.isSafeInteger(v.secondsRemaining) && v.secondsRemaining >= 0).toBe(true);
        expect(Object.isFrozen(v)).toBe(true);
        expect(Object.isFrozen(v.blockers)).toBe(true);
        expect(Object.isFrozen(v.warnings)).toBe(true);

        if (!oSpec.passPins) {
          // #1033: parsed.verification.signerPinned can never grant trusted-seller without independent pins
          expect(v.mayShowVerifiedSeller).toBe(false);
          expect(v.trust).not.toBe('trusted-seller');
        } else if (pSpec.sigValid === true) {
          expect(v.trust).toBe('trusted-seller');
        }

        if (pSpec.sigValid !== true) {
          expect(v.ok).toBe(false);
          expect(v.signature).toBe('invalid');
          expect(v.trust).toBe('invalid-signature');
          expect(v.mayShowVerifiedSeller).toBe(false);
          expect(v.blockers).toContain('invalid-signature');
        }
        if (isTestChain && effMode === 'live') {
          expect(v.ok).toBe(false);
          expect(v.blockers).toContain('test-invoice-in-live-mode');
        }
        if (!isTestChain && effMode === 'test') {
          expect(v.ok).toBe(false);
          expect(v.blockers).toContain('live-invoice-in-test-mode');
        }
        if (oSpec.expectedChainId !== undefined && oSpec.expectedChainId !== base.invoice.chainId) {
          expect(v.ok).toBe(false);
          expect(v.blockers).toContain('chain-mismatch');
        }
      }),
      { numRuns: 2000, seed: SEEDS.verify, endOnFailure: true },
    );

    // 500 additional verifyFragment cases covering garbage fragments + arbitrary pinnedSigners
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.string({ maxLength: 60 }), fc.constant('#gpi=v1.@@@')),
        fc.oneof(
          fc.constant(undefined),
          fc.array(fc.oneof(fc.string({ maxLength: 70 }), fc.constant(123 as unknown as string)), { maxLength: 4 }),
          fc.constant({ length: 1 } as unknown as readonly string[]),
        ),
        async (frag, pins) => {
          const r = await verifyFragment(frag, {
            nowSeconds: NOW,
            ...(pins === undefined ? {} : { pinnedSigners: pins }),
          });
          expect(r.parsed).toBe(false);
          expect(r.verdict).toBeUndefined();
          if (!r.parsed) expect(r.invoiceCode).toMatch(/^[A-Z0-9_]+$/);
        },
      ),
      { numRuns: 500, seed: SEEDS.verify + 100, endOnFailure: true },
    );
  });

  it(`fuzzes merchant API apiKey, wire minimization, and response validation (2,000 cases, seed=${SEEDS.merchant})`, async () => {
    // 5a: 800 apiKey cases
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 80 }),
          fc.constantFrom('', '   ', 'sk\r\nX-Evil: 1', 'sk test', 'sk_valid_123', 'a'.repeat(8193)),
          fc.constant(123 as unknown as string),
        ),
        (apiKey) => {
          const isValid =
            typeof apiKey === 'string' &&
            apiKey.length >= 1 &&
            apiKey.length <= 8192 &&
            [...apiKey].every((ch) => {
              const c = ch.charCodeAt(0);
              return c >= 0x21 && c <= 0x7e && ch.length === 1;
            });
          if (isValid) {
            const c = createClient({ baseUrl: 'https://m.example.test', apiKey });
            expect(c.merchant).toBeDefined();
          } else {
            let err: unknown;
            try {
              createClient({ baseUrl: 'https://m.example.test', apiKey });
            } catch (e) {
              err = e;
            }
            expect(err).toBeInstanceOf(SdkConfigError);
            if (err instanceof Error && typeof apiKey === 'string' && apiKey.length >= 6) {
              expect(err.message).not.toContain(apiKey);
            }
          }
        },
      ),
      { numRuns: 800, seed: SEEDS.merchant, endOnFailure: true },
    );

    // 5b: 600 registerInvoice wire-minimization & input validation cases
    await fc.assert(
      fc.asyncProperty(
        hex32Arb,
        fc.integer({ min: 1, max: 1_000_000 }),
        currencyArb,
        decMinorArb,
        fc.integer({ min: 0, max: 2_000_000_000 }),
        fc.dictionary(fc.string({ minLength: 1, maxLength: 12 }), fc.string({ maxLength: 32 }), { maxKeys: 5 }),
        async (nonce, chainId, currency, minorUnits, expiresAt, extras) => {
          let sentBody = '';
          const api = createMerchantApi({
            baseUrl: 'https://m.example.test',
            fetch: (_url, init) => {
              sentBody = init.body ?? '';
              return Promise.resolve({
                status: 200,
                ok: true,
                text: () => Promise.resolve(JSON.stringify({ nonce, state: 'pending', receivedMinorUnits: '0', updatedAt: NOW })),
              });
            },
            apiKey: undefined,
            nowMs: () => 1000,
            emitter: new TypedEmitter(),
          });
          const req = {
            ...extras,
            fragment: '#gpi=v1.SECRET_LEAK_GUARD',
            signingKey: 'ff'.repeat(32),
            nonce,
            chainId,
            currency,
            minorUnits,
            expiresAt,
          };
          const res = await api.registerInvoice(req);
          expect(res.nonce).toBe(nonce);
          const parsedBody = JSON.parse(sentBody) as Record<string, unknown>;
          expect(Object.keys(parsedBody).sort()).toEqual(['chainId', 'currency', 'expiresAt', 'minorUnits', 'nonce']);
          expect(sentBody).not.toContain('SECRET_LEAK_GUARD');
        },
      ),
      { numRuns: 600, seed: SEEDS.merchant + 1, endOnFailure: true },
    );

    // 5c: 600 adversarial merchant response cases (mismatched nonce, malformed JSON, bad status, extra keys)
    await fc.assert(
      fc.asyncProperty(
        hex32Arb,
        fc.oneof(
          hex32Arb.map((other) => JSON.stringify({ nonce: other, state: 'paid', receivedMinorUnits: '10', updatedAt: NOW })),
          fc.string({ maxLength: 64 }),
          fc.constant('{"nonce":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","state":"paid","receivedMinorUnits":10,"updatedAt":1}'),
          fc.constant('{"nonce":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","state":"paid","receivedMinorUnits":"10","updatedAt":1,"extra":1}'),
          fc.constant('{"__proto__":{"polluted":true},"status":"ok","version":"1"}'),
        ),
        fc.constantFrom(200, 200, 200, 400, 401, 500, 999, NaN),
        async (requestedNonce, rawBody, status) => {
          const fetch: FetchLike = () =>
            Promise.resolve({
              status,
              ok: status >= 200 && status < 300,
              text: () => Promise.resolve(rawBody),
            });
          const api = createMerchantApi({
            baseUrl: 'https://m.example.test',
            fetch,
            apiKey: undefined,
            nowMs: () => 1000,
            emitter: new TypedEmitter(),
          });
          let outNonce: string | undefined;
          let err: unknown;
          try {
            const st = await api.getInvoiceStatus(requestedNonce);
            outNonce = st.nonce;
          } catch (e) {
            err = e;
          }
          if (err === undefined) {
            expect(status).toBe(200);
            expect(outNonce).toBe(requestedNonce);
          } else {
            expect(err instanceof SdkResponseError || err instanceof SdkHttpError).toBe(true);
            if (err instanceof Error && rawBody.length >= 12) {
              expect(err.message).not.toContain(rawBody);
            }
          }
        },
      ),
      { numRuns: 600, seed: SEEDS.merchant + 2, endOnFailure: true },
    );
  });

  it(`fuzzes invoiceBuilder deep immutability across nested mutations (1,000 cases, seed=${SEEDS.builder})`, () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 100_000 }),
        currencyArb,
        decMinorArb,
        decMinorArb,
        fc.integer({ min: 0, max: 10_000 }),
        fc.array(
          fc.record({
            description: fc.stringMatching(/^[A-Za-z0-9 ,._-]{1,24}$/),
            quantity: fc.integer({ min: 1, max: 99 }).map(String),
            unitMinorUnits: decMinorArb,
          }),
          { minLength: 1, maxLength: 4 },
        ),
        (chainId, currency, minorUnits, mutatedUnits, slippage, items) => {
          const defaults: NewInvoice = input({
            chainId,
            fiat: { currency, minorUnits },
            quote: { source: 'chainlink:eth-usd', timestamp: NOW, expiresAt: NOW + 600, maxSlippageBps: slippage },
            lineItems: items.map((x) => ({ ...x })),
          });
          const expectedItems = items.map((x) => ({ ...x }));
          const base = invoiceBuilder(defaults);

          // Mutate every nested structure on caller's object after creating builder
          (defaults.fiat as { minorUnits: string }).minorUnits = mutatedUnits === minorUnits ? '999999999' : mutatedUnits;
          (defaults.quote as { maxSlippageBps: number }).maxSlippageBps = (slippage + 1) % 10001;
          const mutableItems = defaults.lineItems as { description: string; quantity: string; unitMinorUnits: string }[];
          const firstItem = mutableItems[0];
          if (firstItem !== undefined) firstItem.description = 'MUTATED';
          mutableItems.push({
            description: 'EXTRA',
            quantity: '1',
            unitMinorUnits: '1',
          });

          const patch = { fiat: { currency: 'EUR', minorUnits: '42' } };
          const derived = base.with(patch);
          patch.fiat.minorUnits = '777';

          const builtBase = base.build(testRng());
          const builtDerived = derived.build(testRng());

          expect(builtBase.chainId).toBe(chainId);
          expect(builtBase.fiat).toEqual({ currency, minorUnits });
          expect(builtBase.quote.maxSlippageBps).toBe(slippage);
          expect(builtBase.lineItems).toEqual(expectedItems);

          expect(builtDerived.fiat).toEqual({ currency: 'EUR', minorUnits: '42' });
          expect(builtDerived.lineItems).toEqual(expectedItems);
        },
      ),
      { numRuns: 1000, seed: SEEDS.builder, endOnFailure: true },
    );
  });
});
