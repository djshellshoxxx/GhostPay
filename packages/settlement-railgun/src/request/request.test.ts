/** Detached RAILGUN payment request: codec, signature and invoice match (design section 9, RT-Q01 to RT-Q06). */
import { existsSync, readFileSync } from 'node:fs';
import { isSettlementError } from '@ghostpay/settlement-provider';
import { keccak256, stringToBytes, toHex } from 'viem';
import { sign } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import {
  MAX_RAILGUN_REQUEST_BYTES, RAILGUN_REQUEST_DOMAIN, RailgunRequestError, decodeRailgunRequest, encodeRailgunRequest, railgunRequestDigest,
  isVerifiedRailgunRequest, matchRequestToInvoice, signRailgunRequest, type InvoiceFacts, type RailgunRequestReason, type SignedRailgunRequest,
} from './index.js';
import {
  AMOUNT, ATTACKER_0ZK, ATTACKER_KEY, LOCAL, NOW, PAYEE_0ZK, SELLER_KEY, TOKEN, bodyFor, bytesOf, factsOf, forChain, realInvoice, reference,
  scalar, schema, type RealSignedInvoice,
} from './request.testutil.js';

const ORDER = ['v', 'invoiceDigest', 'chainId', 'token', 'amount', 'railgunAddress', 'issuedAt', 'expiresAt', 'signer', 'signature'];

const facts = factsOf(realInvoice());
const good = await signRailgunRequest(bodyFor(facts), SELLER_KEY);
const goodText = encodeRailgunRequest(good);

/** The reason of the refusal. Any other outcome fails the test. */
async function refusal(run: () => unknown): Promise<RailgunRequestReason> {
  try {
    await run();
  } catch (e) {
    if (e instanceof RailgunRequestError) return e.reason;
    throw e;
  }
  throw new Error('was accepted');
}
const decodeRefusal = (text: unknown): Promise<RailgunRequestReason> => refusal(() => decodeRailgunRequest(text as string));
const signRefusal = (overrides: Record<string, unknown>): Promise<RailgunRequestReason> => refusal(() => signRailgunRequest(bodyFor(facts, overrides), SELLER_KEY));
const matchRefusal = (r: SignedRailgunRequest, i: unknown, now = NOW): Promise<RailgunRequestReason> => refusal(() => matchRequestToInvoice(r, i as InvoiceFacts, now));
/** The good request with some raw fields changed, as text. The signature stays the old one. */
const patched = (overrides: Record<string, unknown>): string => JSON.stringify({ ...good, ...overrides });

describe('RT-Q01 sign and verify', () => {
  it('RT-Q01 a request signed for a real invoice round-trips and names the invoice signer', async () => {
    const facts = factsOf(realInvoice());
    const signed = await signRailgunRequest(bodyFor(facts), SELLER_KEY);
    expect(signed.signer).toBe(schema.signerPublicKeyHex(SELLER_KEY));
    expect(signed.signer).toBe(facts.signer);
    expect(Object.keys(signed)).toEqual(ORDER);
    const text = encodeRailgunRequest(signed);
    expect(text).toBe(JSON.stringify(signed));
    expect(await decodeRailgunRequest(text)).toEqual(signed);
  });

  it('RT-Q01 the digest is keccak256 over the domain and the body text without the signature', async () => {
    const signed = await signRailgunRequest(bodyFor(factsOf(realInvoice())), SELLER_KEY);
    const { signature, ...body } = signed;
    expect(RAILGUN_REQUEST_DOMAIN).toBe('GhostPay.RailgunRequest.v1\0');
    expect(railgunRequestDigest(signed)).toBe(keccak256(stringToBytes(`GhostPay.RailgunRequest.v1\0${JSON.stringify(body)}`)));
    expect(signature).toMatch(/^[0-9a-f]{128}$/);
  });

  it('RT-Q01 an independent secp256k1 implementation accepts the signature as low-s', async () => {
    for (const n of [1, 7, 8, 200]) {
      const signed = await signRailgunRequest(bodyFor(factsOf(realInvoice())), scalar(n));
      const point = reference.decompress(bytesOf(signed.signer));
      expect(reference.refEcdsaVerify(bytesOf(signed.signature), bytesOf(railgunRequestDigest(signed)), point, true)).toBe(true);
    }
  });

  it('RT-Q01 an address encoded for the same chain is accepted', async () => {
    const railgunAddress = forChain(PAYEE_0ZK, LOCAL);
    const signed = await signRailgunRequest(bodyFor(factsOf(realInvoice()), { railgunAddress }), SELLER_KEY);
    expect((await decodeRailgunRequest(encodeRailgunRequest(signed))).railgunAddress).toBe(railgunAddress);
  });

  it('RT-Q01 the key may be wiped as soon as the call returns (the app wipes it before the promise settles)', async () => {
    const key = Uint8Array.from(SELLER_KEY);
    const pending = signRailgunRequest(bodyFor(factsOf(realInvoice())), key);
    key.fill(0);
    const signed = await pending;
    expect(signed.signer).toBe(schema.signerPublicKeyHex(SELLER_KEY));
    await expect(decodeRailgunRequest(encodeRailgunRequest(signed))).resolves.toEqual(signed);
  });
});

/** `request.vectors.json`: input for this test and for other readers of the format. */
interface Vectors {
  readonly note: string;
  readonly domain: string;
  readonly valid: readonly { readonly name: string; readonly now: number; readonly invoice: RealSignedInvoice; readonly facts: InvoiceFacts; readonly request: SignedRailgunRequest; readonly digest: string; readonly text: string }[];
  readonly invalidText: readonly { readonly name: string; readonly reason: RailgunRequestReason; readonly text: string }[];
  readonly invalidMatch: readonly { readonly name: string; readonly reason: RailgunRequestReason; readonly now: number; readonly facts: InvoiceFacts; readonly text: string }[];
}
const VECTORS = './request.vectors.json';

/**
 * Builds the vectors from real invoice-schema invoices. Everything in it is deterministic (RFC 6979 nonces, seeded
 * invoice nonce). To write the file again, run in packages/settlement-railgun:
 *   npx vitest run src/request/request.test.ts --coverage=false -u
 * and then once more without `-u`. Without `-u` a difference between the committed file and this function fails the test.
 */
async function buildVectors(): Promise<Vectors> {
  const valid: Vectors['valid'][number][] = [];
  for (const [name, chainId, address, seed] of [
    ['local chain, address for all chains', LOCAL, PAYEE_0ZK, 'vector-1'],
    ['Sepolia, address for that chain', 11155111, forChain(PAYEE_0ZK, 11155111), 'vector-2'],
  ] as const) {
    const invoice = realInvoice({ chainId }, seed);
    const i = factsOf(invoice);
    const request = await signRailgunRequest(bodyFor(i, { railgunAddress: address }), SELLER_KEY);
    valid.push({ name, now: NOW, invoice, facts: i, request, digest: railgunRequestDigest(request), text: encodeRailgunRequest(request) });
  }
  const { facts: i, request, text } = valid[0] as Vectors['valid'][number];
  const change = (overrides: Record<string, unknown>): string => JSON.stringify({ ...request, ...overrides });
  const highS = request.signature.slice(0, 64) + (reference.N - BigInt(`0x${request.signature.slice(64)}`)).toString(16).padStart(64, '0');
  const attacker = await signRailgunRequest(bodyFor(i, { railgunAddress: ATTACKER_0ZK }), ATTACKER_KEY);
  const longer = await signRailgunRequest(bodyFor(i, { expiresAt: i.expiresAt + 1 }), SELLER_KEY);
  const fiat = factsOf(realInvoice({ amountPolicy: { mode: 'fiat_quote' } }, 'vector-3'));
  const native = factsOf(realInvoice({ token: 'native' }, 'vector-4'));
  const forInvoice = async (f: InvoiceFacts): Promise<string> => encodeRailgunRequest(await signRailgunRequest(bodyFor(f, { token: TOKEN, amount: AMOUNT }), SELLER_KEY));
  return {
    note: 'SYNTHETIC. The signing keys are the scalars 7 (seller) and 8 (attacker). Built by request.test.ts, which says how to write this file again.',
    domain: RAILGUN_REQUEST_DOMAIN,
    valid,
    invalidText: [
      { name: 'address swapped, old signature', reason: 'signature', text: change({ railgunAddress: ATTACKER_0ZK }) },
      { name: 'high s', reason: 'signature', text: change({ signature: highS }) },
      { name: 'invoice signature reused', reason: 'signature', text: change({ signature: (valid[0] as Vectors['valid'][number]).invoice.signature }) },
      { name: 'trailing newline', reason: 'not-canonical', text: `${text}\n` },
      { name: 'escaped character', reason: 'not-canonical', text: text.replace('"0zk1', '"\\u0030zk1') },
      { name: 'extra key', reason: 'malformed', text: change({ memo: 'x' }) },
      { name: 'version 2', reason: 'malformed', text: change({ v: 2 }) },
      { name: 'upper-case token', reason: 'malformed', text: change({ token: `0x${TOKEN.slice(2).toUpperCase()}` }) },
      { name: 'mainnet', reason: 'chain-mismatch', text: change({ chainId: 1 }) },
      { name: 'address for another chain', reason: 'address-invalid', text: change({ railgunAddress: forChain(PAYEE_0ZK, 11155111) }) },
    ],
    invalidMatch: [
      { name: 'another signer', reason: 'signer-mismatch', now: NOW, facts: i, text: encodeRailgunRequest(attacker) },
      { name: 'unsigned invoice', reason: 'invoice-unsigned', now: NOW, facts: { ...i, signatureValid: false }, text },
      { name: 'another invoice', reason: 'invoice-mismatch', now: NOW, facts: (valid[1] as Vectors['valid'][number]).facts, text },
      { name: 'request outlives the invoice', reason: 'invoice-mismatch', now: NOW, facts: i, text: encodeRailgunRequest(longer) },
      { name: 'fiat_quote invoice', reason: 'amount-not-fixed', now: NOW, facts: fiat, text: await forInvoice(fiat) },
      { name: 'native invoice', reason: 'native-token', now: NOW, facts: native, text: await forInvoice(native) },
      { name: 'expired', reason: 'expired', now: i.expiresAt, facts: i, text },
      { name: 'clock 301 s behind', reason: 'not-yet-valid', now: NOW - 301, facts: i, text },
    ],
  };
}

describe('RT-Q01 committed vectors', () => {
  it('RT-Q01 the committed file is what the current code and invoice-schema build', async () => {
    await expect(`${JSON.stringify(await buildVectors(), null, 2)}\n`).toMatchFileSnapshot(VECTORS);
  });

  it('RT-Q01 every committed vector decodes, verifies and matches, or fails with its reason', async () => {
    const file = new URL(VECTORS, import.meta.url);
    expect(existsSync(file)).toBe(true);
    const vectors = JSON.parse(readFileSync(file, 'utf8')) as Vectors;
    expect([vectors.valid.length, vectors.invalidText.length, vectors.invalidMatch.length]).toEqual([2, 10, 8]);
    for (const v of vectors.valid) {
      expect(schema.verifyInvoiceSignature(v.invoice), v.name).toBe(true);
      expect(factsOf(v.invoice), v.name).toEqual(v.facts);
      const decoded = await decodeRailgunRequest(v.text);
      expect(decoded, v.name).toEqual(v.request);
      const { signature, ...body } = v.request;
      const digest = keccak256(stringToBytes(vectors.domain + JSON.stringify(body)));
      expect([v.digest, railgunRequestDigest(decoded)], v.name).toEqual([digest, digest]);
      expect(reference.refEcdsaVerify(bytesOf(signature), bytesOf(digest), reference.decompress(bytesOf(v.request.signer)), true), v.name).toBe(true);
      expect(matchRequestToInvoice(decoded, v.facts, v.now), v.name).toEqual({ recipient: v.request.railgunAddress, token: TOKEN, amount: BigInt(AMOUNT), expiresAt: v.facts.expiresAt });
    }
    for (const v of vectors.invalidText) expect(await decodeRefusal(v.text), v.name).toBe(v.reason);
    for (const v of vectors.invalidMatch) {
      const decoded = await decodeRailgunRequest(v.text);
      expect(await matchRefusal(decoded, v.facts, v.now), v.name).toBe(v.reason);
    }
  });
});

describe('RT-Q02 only one text per request', () => {
  it('RT-Q02 whitespace, key order, escapes, number spelling and duplicate keys are not canonical', async () => {
    const { v, ...rest } = good;
    const variants: Record<string, string> = {
      'leading space': ` ${goodText}`,
      'trailing newline': `${goodText}\n`,
      'pretty printed': JSON.stringify(good, null, 1),
      'key order': JSON.stringify({ ...rest, v }),
      'escaped character': goodText.replace('"0zk1', '"\\u0030zk1'),
      'escaped key': goodText.replace('"token"', '"\\u0074oken"'),
      'exponent number': goodText.replace(`"issuedAt":${String(NOW)}`, `"issuedAt":${String(NOW / 1e8)}e8`),
      'fraction number': goodText.replace('"v":1,', '"v":1.0,'),
      'duplicate key, last one wins': goodText.replace('"v":1,', '"v":1,"v":1,'),
      'duplicate address, last one wins': goodText.replace('"railgunAddress"', `"railgunAddress":"${ATTACKER_0ZK}","railgunAddress"`),
    };
    for (const [name, text] of Object.entries(variants)) {
      expect(text, name).not.toBe(goodText);
      expect(await decodeRefusal(text), name).toBe('not-canonical');
    }
  });

  it('RT-Q02 extra, missing and wrongly typed fields are malformed', async () => {
    const texts = [
      '', 'null', '1', '"x"', '[]', '{}', '{', `[${goodText}]`, JSON.stringify(Object.values(good)), goodText.slice(0, -1), `${goodText}${goodText}`,
      patched({ extra: 1 }), patched({ memo: 'pay here' }), patched({ signature: undefined }), patched({ expiresAt: undefined }),
      patched({ v: 2 }), patched({ v: '1' }), patched({ v: undefined }),
      patched({ invoiceDigest: good.invoiceDigest.slice(2) }), patched({ invoiceDigest: `${good.invoiceDigest}00` }), patched({ invoiceDigest: `0x${'AB'.repeat(32)}` }),
      patched({ chainId: '31337' }), patched({ chainId: 31337.5 }), patched({ chainId: -1 }), patched({ chainId: 2 ** 53 }), patched({ chainId: null }),
      patched({ token: `0x${'AB'.repeat(20)}` }), patched({ token: 'usdc' }), patched({ token: [TOKEN] }),
      patched({ amount: 1250000 }), patched({ amount: '0' }), patched({ amount: '01' }), patched({ amount: '-1' }), patched({ amount: '1.5' }), patched({ amount: '1e6' }),
      patched({ amount: ' 1' }), patched({ amount: '0x10' }), patched({ amount: '' }), patched({ amount: (2n ** 120n).toString() }), patched({ amount: '9'.repeat(400) }),
      patched({ issuedAt: String(NOW) }), patched({ issuedAt: -1 }), patched({ issuedAt: NOW + 0.5 }), patched({ issuedAt: good.expiresAt }),
      patched({ expiresAt: NOW }), patched({ expiresAt: 253_402_300_800 }), patched({ expiresAt: 1e300 }),
      patched({ signer: `0x${good.signer}` }), patched({ signer: `04${good.signer.slice(2)}` }), patched({ signer: good.signer.toUpperCase().replace('02', '0A') }), patched({ signer: 7 }),
      patched({ signature: good.signature.slice(2) }), patched({ signature: `${good.signature}1b` }), patched({ signature: `0x${good.signature}` }), patched({ signature: 'AB'.repeat(64) }), patched({ signature: null }),
    ];
    for (const text of texts) expect(await decodeRefusal(text), text.slice(0, 200)).toBe('malformed');
    for (const v of [undefined, null, 1, {}, [goodText], new String(goodText)]) expect(await decodeRefusal(v)).toBe('malformed');
  });

  it('RT-Q02 the largest amount a RAILGUN note can hold is accepted, one more is not', async () => {
    const max = (2n ** 120n - 1n).toString();
    expect((await signRailgunRequest(bodyFor(facts, { amount: max }), SELLER_KEY)).amount).toBe(max);
    expect(await signRefusal({ amount: (2n ** 120n).toString() })).toBe('malformed');
  });

  it('RT-Q02 look-alike characters are refused in every field', async () => {
    // Cyrillic a and o, fullwidth digit one, Arabic-Indic digit one, zero width space, combining accent, Kelvin sign.
    for (const bad of ['\u0430', '\u043e', '\uff11', '\u0661', '\u200b', '\u0301', '\u212a']) {
      for (const [key, value] of Object.entries(good)) {
        const text = patched({ [key]: String(value).slice(0, -1) + bad });
        expect(['malformed', 'address-invalid'], `${key} ${bad}`).toContain(await decodeRefusal(text));
        expect(await decodeRefusal(goodText.replace(`"${key}"`, `"${key}${bad}"`)), key).toBe('malformed');
      }
      expect(await decodeRefusal(goodText + bad)).toBe('malformed');
    }
    expect(await decodeRefusal(`\ufeff${goodText}`)).toBe('malformed');
    expect(await decodeRefusal(goodText.replace('0zk1', '\ud800zk1'))).toBe('address-invalid');
  });

  it('RT-Q02 a text above 2048 bytes is refused before it is parsed', async () => {
    expect(MAX_RAILGUN_REQUEST_BYTES).toBe(2048);
    expect(await decodeRefusal(goodText.padEnd(2048))).toBe('not-canonical');
    expect(await decodeRefusal(goodText.padEnd(2049))).toBe('too-large');
    expect(await decodeRefusal('['.repeat(1 << 20))).toBe('too-large');
    expect(await decodeRefusal('['.repeat(2048))).toBe('malformed');
    // 2048 characters can be more bytes. Such a text holds a character that no canonical request has.
    expect(await decodeRefusal(patched({ memo: '\u20ac'.repeat(700) }))).toBe('malformed');
  });

  it('RT-Q02 the longest possible request fits the limit', async () => {
    const long = await signRailgunRequest(
      bodyFor(facts, { chainId: 11155111, railgunAddress: forChain(PAYEE_0ZK, 11155111), amount: (2n ** 120n - 1n).toString(), issuedAt: 253_402_300_798, expiresAt: 253_402_300_799 }),
      SELLER_KEY,
    );
    expect(new TextEncoder().encode(encodeRailgunRequest(long)).length).toBeLessThan(MAX_RAILGUN_REQUEST_BYTES / 2);
  });

  it('RT-Q02 the high-s twin of a valid signature is refused', async () => {
    const r = good.signature.slice(0, 64);
    const s = BigInt(`0x${good.signature.slice(64)}`);
    const twin = r + (reference.N - s).toString(16).padStart(64, '0');
    // The twin is a real signature of the same body: without the low-s rule there would be two texts for one request.
    const digest = bytesOf(railgunRequestDigest(good));
    const point = reference.decompress(bytesOf(good.signer));
    expect(reference.refEcdsaVerify(bytesOf(twin), digest, point, false)).toBe(true);
    expect(reference.refEcdsaVerify(bytesOf(twin), digest, point, true)).toBe(false);
    expect(await decodeRefusal(patched({ signature: twin }))).toBe('signature');
    expect(await refusal(() => encodeRailgunRequest({ ...good, signature: twin }))).toBe('signature');
  });

  it('RT-Q02 signature values outside the curve order are refused', async () => {
    const r = good.signature.slice(0, 64);
    const s = good.signature.slice(64);
    const zero = '0'.repeat(64);
    const n = reference.N.toString(16);
    for (const signature of [zero + s, r + zero, zero + zero, n + s, r + n, 'f'.repeat(64) + s, r + 'f'.repeat(64), s + r]) {
      expect(await decodeRefusal(patched({ signature })), signature).toBe('signature');
    }
  });

  it('RT-Q02 the address must be a valid 0zk address for the same chain', async () => {
    const last = PAYEE_0ZK.slice(-1) === 'q' ? 'p' : 'q';
    for (const railgunAddress of ['', '0zk1', PAYEE_0ZK.slice(0, -1) + last, PAYEE_0ZK.toUpperCase(), ` ${PAYEE_0ZK}`, forChain(PAYEE_0ZK, 11155111), '0x' + '11'.repeat(20)]) {
      expect(await signRefusal({ railgunAddress }), railgunAddress).toBe('address-invalid');
      expect(await decodeRefusal(patched({ railgunAddress })), railgunAddress).toBe('address-invalid');
    }
    expect(await decodeRefusal(patched({ railgunAddress: 5 }))).toBe('address-invalid');
  });

  it('RT-Q02 only allowlisted test networks and ERC-20 tokens can be requested', async () => {
    for (const chainId of [1, 8453, 42161, 5, 11155112]) {
      expect(await signRefusal({ chainId }), String(chainId)).toBe('chain-mismatch');
      expect(await decodeRefusal(patched({ chainId })), String(chainId)).toBe('chain-mismatch');
    }
    for (const token of ['native', `0x${'0'.repeat(40)}`]) {
      expect(await signRefusal({ token })).toBe('native-token');
      expect(await decodeRefusal(patched({ token }))).toBe('native-token');
    }
  });

  it('RT-Q02 a bad signing key is refused and never named', async () => {
    const order = bytesOf(reference.N.toString(16));
    for (const key of [new Uint8Array(32), order, new Uint8Array(31).fill(1), new Uint8Array(33).fill(1), new Uint8Array(0), 'ab'.repeat(32), Array.from(SELLER_KEY), null, undefined]) {
      expect(await refusal(() => signRailgunRequest(bodyFor(facts), key as Uint8Array))).toBe('malformed');
    }
    const secret = new Uint8Array(32).fill(0xff);
    const error: unknown = await signRailgunRequest(bodyFor(facts), secret).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RailgunRequestError);
    expect((error as Error).cause).toBeUndefined();
    expect(`${(error as Error).message} ${String((error as Error).stack)}`).not.toContain('ffffffffffffffff');
  });
});

describe('RT-Q02 hostile objects', () => {
  /** `good` or a body with one field behind a getter that records its use. */
  const withGetter = (source: object, key: string): { object: Record<string, unknown>; runs: () => number } => {
    let n = 0;
    const object: Record<string, unknown> = { ...source };
    const value = object[key];
    Object.defineProperty(object, key, { enumerable: true, configurable: true, get: () => (n++, value) });
    return { object, runs: () => n };
  };

  it('RT-Q02 accessor fields are refused and never run', async () => {
    for (const key of Object.keys(good)) {
      const h = withGetter(good, key);
      expect(await refusal(() => encodeRailgunRequest(h.object as unknown as SignedRailgunRequest)), key).toBe('malformed');
      expect(await refusal(() => railgunRequestDigest(h.object as unknown as SignedRailgunRequest)), key).toBe('malformed');
      expect(h.runs(), key).toBe(0);
    }
    for (const key of Object.keys(bodyFor(facts))) {
      const h = withGetter(bodyFor(facts), key);
      expect(await refusal(() => signRailgunRequest(h.object as never, SELLER_KEY)), key).toBe('malformed');
      expect(h.runs(), key).toBe(0);
    }
  });

  it('RT-Q02 class instances, inherited fields, hidden fields, symbols, arrays and throwing proxies are refused', async () => {
    class Request {
      public constructor() {
        Object.assign(this, good);
      }
    }
    const hidden = { ...good };
    Object.defineProperty(hidden, 'token', { enumerable: false, value: TOKEN });
    const trap = (): never => {
      throw new Error('trap text');
    };
    const revoked = Proxy.revocable({ ...good }, {});
    revoked.revoke();
    const cases: Record<string, unknown> = {
      'class instance': new Request(),
      'inherited fields': Object.create(good) as unknown,
      'foreign prototype': Object.setPrototypeOf({ ...good }, { signature: good.signature }) as unknown,
      'hidden field': hidden,
      'symbol key': { ...good, [Symbol('x')]: 1 },
      array: Object.assign([], good),
      'descriptor trap': new Proxy({ ...good }, { getOwnPropertyDescriptor: trap }),
      'keys trap': new Proxy({ ...good }, { ownKeys: trap }),
      'prototype trap': new Proxy({ ...good }, { getPrototypeOf: trap }),
      'revoked proxy': revoked.proxy,
      null: null,
      undefined: undefined,
      text: goodText,
      function: Object.assign(() => 0, good),
    };
    for (const [name, value] of Object.entries(cases)) expect(await refusal(() => encodeRailgunRequest(value as SignedRailgunRequest)), name).toBe('malformed');
  });

  it('RT-Q02 a proxy cannot show one value to the check and another to the text', () => {
    let reads = 0;
    const flip = new Proxy({ ...good }, {
      getOwnPropertyDescriptor: (t, k) => {
        const d = Object.getOwnPropertyDescriptor(t, k);
        return k === 'railgunAddress' && d !== undefined && ++reads > 1 ? { ...d, value: ATTACKER_0ZK } : d;
      },
      get: () => ATTACKER_0ZK,
    });
    expect(encodeRailgunRequest(flip)).toBe(goodText);
    expect(reads).toBe(1);
  });

  it('RT-Q02 a __proto__, constructor or prototype key in the text is refused and pollutes nothing', async () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expect(await decodeRefusal(goodText.replace('{', `{"${key}":{"polluted":1},`))).toBe('malformed');
      expect(await decodeRefusal(goodText.replace('"v":1', `"${key}":1`))).toBe('malformed');
    }
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  /** Runs the synchronous part of `run` while `Object.prototype` carries `props`. */
  function whilePolluted<T>(props: Record<string, unknown>, run: () => T): T {
    const proto = Object.prototype as unknown as Record<string, unknown>;
    try {
      Object.assign(proto, props);
      return run();
    } finally {
      for (const k of Object.keys(props)) delete proto[k];
    }
  }

  it('RT-Q02 a polluted Object.prototype neither fills a missing field nor changes the text', async () => {
    const { signature, ...unsigned } = good;
    const unsignedText = JSON.stringify(unsigned);
    const accessor = withGetter(good, 'token');
    const noSignature = whilePolluted({ signature }, () => decodeRailgunRequest(unsignedText));
    expect(await refusal(() => noSignature)).toBe('malformed');
    const looksLikeData = whilePolluted({ value: TOKEN }, () => {
      try {
        return encodeRailgunRequest(accessor.object as unknown as SignedRailgunRequest);
      } catch (e) {
        return (e as RailgunRequestError).reason;
      }
    });
    expect(looksLikeData).toBe('malformed');
    expect(accessor.runs()).toBe(0);
    const pollution = { toJSON: () => 'x', v: 2, railgunAddress: ATTACKER_0ZK };
    expect(whilePolluted(pollution, () => encodeRailgunRequest(good))).toBe(goodText);
    expect(whilePolluted(pollution, () => railgunRequestDigest(good))).toBe(railgunRequestDigest(good));
    const decoded = whilePolluted(pollution, () => decodeRailgunRequest(goodText));
    expect(await decoded).toEqual(good);
    expect(({} as Record<string, unknown>)['toJSON']).toBeUndefined();
  });

  it('RT-Q02 results are frozen plain copies', async () => {
    const decoded = await decodeRailgunRequest(goodText);
    expect(Object.isFrozen(decoded)).toBe(true);
    expect(Object.isFrozen(good)).toBe(true);
    expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
    expect(() => {
      (decoded as { railgunAddress: string }).railgunAddress = ATTACKER_0ZK;
    }).toThrow(TypeError);
  });

  it('RT-Q02 a caller of sign cannot set the version, the signer or an extra field', async () => {
    for (const extra of [{ v: 2 }, { v: 1 }, { signer: good.signer }, { signature: good.signature }, { memo: 'x' }]) expect(await signRefusal(extra)).toBe('malformed');
  });

  it('RT-Q02 every refusal is a SettlementError with fixed text that repeats no input', async () => {
    const marker = '9876543210123456789';
    for (const overrides of [{ amount: `${marker}x` }, { token: marker }, { invoiceDigest: marker }, { railgunAddress: `0zk1${marker}` }, { signer: marker }, { signature: marker }]) {
      const e = await decodeRailgunRequest(patched(overrides)).catch((x: unknown) => x);
      expect(isSettlementError(e)).toBe(true);
      expect(`${String(e)} ${String((e as Error).cause)}`).not.toContain(marker);
    }
  });
});

describe('RT-Q03 a changed request does not verify', () => {
  it('RT-Q03 a changed address, amount, token, chain, digest or time breaks the signature (T10)', async () => {
    const changes: Record<string, unknown>[] = [
      { railgunAddress: ATTACKER_0ZK }, { railgunAddress: forChain(PAYEE_0ZK, LOCAL) }, { amount: `${AMOUNT}0` }, { amount: '1' },
      { token: `0x${'11'.repeat(20)}` }, { chainId: 11155111 }, { chainId: 84532 }, { invoiceDigest: `0x${'22'.repeat(32)}` },
      { issuedAt: NOW - 1 }, { expiresAt: good.expiresAt - 1 }, { expiresAt: good.expiresAt + 1 },
    ];
    for (const change of changes) expect(await decodeRefusal(patched(change)), JSON.stringify(change)).toBe('signature');
  });

  it('RT-Q03 a signature over another request, another domain or by another key does not verify (T10)', async () => {
    const other = await signRailgunRequest(bodyFor(facts, { railgunAddress: ATTACKER_0ZK }), ATTACKER_KEY);
    expect(await decodeRefusal(patched({ signature: other.signature }))).toBe('signature');
    expect(await decodeRefusal(patched({ railgunAddress: ATTACKER_0ZK, signature: other.signature }))).toBe('signature');
    expect(await decodeRefusal(patched({ signer: other.signer }))).toBe('signature');
    // Same key, but signed as an invoice.
    expect(await decodeRefusal(patched({ signature: realInvoice().signature }))).toBe('signature');
    // A signer that is no curve point (x = 5 has no y).
    expect(reference.decompress(bytesOf(`02${'0'.repeat(63)}5`))).toBeUndefined();
    expect(await decodeRefusal(patched({ signer: `02${'0'.repeat(63)}5` }))).toBe('signature');
  });

  it('RT-Q03 a key cannot sign in the name of the point with the other parity', async () => {
    const negated = { ...good, signer: (good.signer.startsWith('02') ? '03' : '02') + good.signer.slice(2) };
    const hash = railgunRequestDigest(negated);
    const { r, s } = await sign({ hash, privateKey: toHex(SELLER_KEY) });
    const signature = r.slice(2) + s.slice(2);
    expect(reference.refEcdsaVerify(bytesOf(signature), bytesOf(hash), reference.decompress(bytesOf(good.signer)), true)).toBe(true);
    expect(await decodeRefusal(JSON.stringify({ ...negated, signature }))).toBe('signature');
  });
});

/** A request by the invoice signer for `facts`, with changes. */
const bySeller = (overrides: Record<string, unknown> = {}, i: InvoiceFacts = facts): Promise<SignedRailgunRequest> => signRailgunRequest(bodyFor(i, overrides), SELLER_KEY);

describe('RT-Q03 match with the invoice', () => {
  it('RT-Q03 a request for a real signed invoice gives the exact payment', async () => {
    const decoded = await decodeRailgunRequest(goodText);
    const match = matchRequestToInvoice(decoded, facts, NOW);
    expect(match).toEqual({ recipient: PAYEE_0ZK, token: TOKEN, amount: BigInt(AMOUNT), expiresAt: facts.expiresAt });
    expect(Object.isFrozen(match)).toBe(true);
    // The payee can check its own request before it hands it out.
    expect(matchRequestToInvoice(good, facts, NOW)).toEqual(match);
  });

  it('RT-Q03 a shorter request keeps its own expiry', async () => {
    expect(matchRequestToInvoice(await bySeller({ expiresAt: NOW + 60 }), facts, NOW).expiresAt).toBe(NOW + 60);
  });

  it('RT-Q03 the request of one invoice does not fit another invoice with the same terms', async () => {
    const other = factsOf(realInvoice({}, 'another nonce'));
    expect({ ...other, digest: facts.digest }).toEqual(facts);
    expect(await matchRefusal(good, other)).toBe('invoice-mismatch');
  });

  it('RT-Q03 a request whose signed terms differ from the invoice is refused, even when the seller signed it', async () => {
    const cases: [Record<string, unknown>, RailgunRequestReason][] = [
      [{ invoiceDigest: `0x${'22'.repeat(32)}` }, 'invoice-mismatch'],
      [{ chainId: 11155111 }, 'chain-mismatch'],
      [{ token: `0x${'11'.repeat(20)}` }, 'token-mismatch'],
      [{ amount: '1250001' }, 'amount-mismatch'],
      [{ amount: '1' }, 'amount-mismatch'],
      [{ expiresAt: facts.expiresAt + 1 }, 'invoice-mismatch'],
    ];
    for (const [change, reason] of cases) expect(await matchRefusal(await bySeller(change), facts), JSON.stringify(change)).toBe(reason);
  });

  it('RT-Q03 a changed invoice fact is refused', async () => {
    const cases: [Record<string, unknown>, RailgunRequestReason][] = [
      [{ digest: facts.digest.toUpperCase() }, 'invoice-mismatch'],
      [{ digest: facts.digest.slice(2) }, 'invoice-mismatch'],
      [{ digest: undefined }, 'invoice-mismatch'],
      [{ chainId: 11155111 }, 'chain-mismatch'],
      [{ chainId: '31337' }, 'chain-mismatch'],
      [{ token: `0x${'11'.repeat(20)}` }, 'token-mismatch'],
      [{ amountPolicy: { mode: 'fixed_token', tokenAmount: '1250001' } }, 'amount-mismatch'],
      [{ amountPolicy: { mode: 'fixed_token', tokenAmount: '01250000' } }, 'amount-mismatch'],
      [{ amountPolicy: { mode: 'fixed_token', tokenAmount: 1250000 } }, 'amount-mismatch'],
      [{ expiresAt: facts.expiresAt - 1 }, 'invoice-mismatch'],
    ];
    for (const [change, reason] of cases) expect(await matchRefusal(good, { ...facts, ...change }), JSON.stringify(change)).toBe(reason);
  });

  it('RT-Q03 only an object that was verified here is matched', async () => {
    for (const r of [{ ...good }, { ...good, railgunAddress: ATTACKER_0ZK }, structuredClone(good), new Proxy(good, {}), JSON.parse(goodText), goodText, null, undefined, 1]) {
      expect(isVerifiedRailgunRequest(r)).toBe(false);
      expect(await matchRefusal(r as SignedRailgunRequest, facts)).toBe('signature');
    }
    expect(isVerifiedRailgunRequest(good)).toBe(true);
  });

  it('RT-Q03 invoice facts with accessors, traps, wrong types or missing fields are refused', async () => {
    let runs = 0;
    for (const key of Object.keys(facts)) {
      const o: Record<string, unknown> = { ...facts };
      const value = o[key];
      Object.defineProperty(o, key, { enumerable: true, get: () => (runs++, value) });
      expect(await matchRefusal(good, o), key).toBe('malformed');
      delete o[key];
      expect(await matchRefusal(good, o), key).toBe('malformed');
    }
    const policy: Record<string, unknown> = { mode: 'fixed_token' };
    Object.defineProperty(policy, 'tokenAmount', { enumerable: true, get: () => (runs++, AMOUNT) });
    const trap = new Proxy({ ...facts }, { getOwnPropertyDescriptor: () => { throw new Error('trap text'); } });
    for (const i of [
      null, undefined, 1, [], trap, Object.create(facts),
      { ...facts, amountPolicy: policy }, { ...facts, amountPolicy: null }, { ...facts, amountPolicy: 'fixed_token' }, { ...facts, amountPolicy: { mode: 'fixed_token' } },
      { ...facts, amountPolicy: {} }, { ...facts, expiresAt: Number.NaN }, { ...facts, expiresAt: Number.POSITIVE_INFINITY }, { ...facts, expiresAt: String(facts.expiresAt) }, { ...facts, expiresAt: 1.5 },
    ]) expect(await matchRefusal(good, i)).toBe('malformed');
    expect(runs).toBe(0);
  });

  it('RT-Q03 the whole opened invoice may be spread into the facts', () => {
    const { invoice } = realInvoice();
    expect(matchRequestToInvoice(good, { ...invoice, digest: facts.digest, signatureValid: true }, NOW).recipient).toBe(PAYEE_0ZK);
  });
});

describe('RT-Q04 signer', () => {
  it('RT-Q04 a request signed by another key is refused, also for the right invoice (T10)', async () => {
    const forged = await decodeRailgunRequest(encodeRailgunRequest(await signRailgunRequest(bodyFor(facts, { railgunAddress: ATTACKER_0ZK }), ATTACKER_KEY)));
    expect(isVerifiedRailgunRequest(forged)).toBe(true);
    expect(await matchRefusal(forged, facts)).toBe('signer-mismatch');
    for (const signer of [facts.signer.toUpperCase(), `0x${facts.signer}`, '', forged.signer]) expect(await matchRefusal(good, { ...facts, signer })).toBe('signer-mismatch');
  });

  it('RT-Q04 an unsigned invoice, or one with a broken signature, is refused', async () => {
    const signed = realInvoice();
    const broken: RealSignedInvoice[] = [
      { ...signed, signature: '' },
      { ...signed, signature: realInvoice({}, 'another nonce').signature },
      { invoice: { ...signed.invoice, expiresAt: signed.invoice.expiresAt + 1 }, signature: signed.signature },
    ];
    for (const b of broken) {
      const f = factsOf(b);
      expect(f.signatureValid).toBe(false);
      expect(await matchRefusal(await bySeller({}, f), f)).toBe('invoice-unsigned');
    }
    for (const signatureValid of [false, undefined, null, 1, 'true', {}]) expect(await matchRefusal(good, { ...facts, signatureValid })).toBe('invoice-unsigned');
  });
});

describe('RT-Q05 amount policy and token', () => {
  it('RT-Q05 a real fiat_quote invoice is refused', async () => {
    const f = factsOf(realInvoice({ amountPolicy: { mode: 'fiat_quote' } }));
    expect(f).toMatchObject({ signatureValid: true, amountPolicy: { mode: 'fiat_quote' } });
    expect(await matchRefusal(await bySeller({ amount: AMOUNT }, f), f)).toBe('amount-not-fixed');
    for (const mode of ['', 'FIXED_TOKEN', 'fixed', undefined, 1]) expect(await matchRefusal(good, { ...facts, amountPolicy: { mode, tokenAmount: AMOUNT } })).toBe('amount-not-fixed');
  });

  it('RT-Q05 a real native-token invoice is refused by sign and by match', async () => {
    const f = factsOf(realInvoice({ token: 'native' }));
    expect(f).toMatchObject({ signatureValid: true, token: 'native' });
    expect(await refusal(() => bySeller({}, f))).toBe('native-token');
    expect(await matchRefusal(await bySeller({ token: TOKEN }, f), f)).toBe('native-token');
  });

  it('RT-Q05 an invoice amount that no RAILGUN note can hold cannot be requested', async () => {
    const f = factsOf(realInvoice({ amountPolicy: { mode: 'fixed_token', tokenAmount: (2n ** 120n).toString() } }));
    expect(f.signatureValid).toBe(true);
    expect(await refusal(() => bySeller({}, f))).toBe('malformed');
  });
});

describe('RT-Q06 expiry', () => {
  it('RT-Q06 the request and the invoice expire at the same unix second as in invoice-schema', async () => {
    const { invoice } = realInvoice();
    for (const [now, expired] of [[facts.expiresAt - 1, false], [facts.expiresAt, true], [facts.expiresAt + 1, true]] as const) {
      expect(schema.checkExpiry(invoice, now).invoiceExpired).toBe(expired);
      if (expired) expect(await matchRefusal(good, facts, now)).toBe('expired');
      else expect(matchRequestToInvoice(good, facts, now).recipient).toBe(PAYEE_0ZK);
    }
    const short = await bySeller({ expiresAt: NOW + 60 });
    expect(matchRequestToInvoice(short, facts, NOW + 59).expiresAt).toBe(NOW + 60);
    expect(await matchRefusal(short, facts, NOW + 60)).toBe('expired');
  });

  it('RT-Q06 WP4-V3 a matched request is refused when it is matched again after its expiry, right before the hand-off', async () => {
    const short = await decodeRailgunRequest(encodeRailgunRequest(await bySeller({ expiresAt: NOW + 60 })));
    const reviewed = matchRequestToInvoice(short, facts, NOW + 58);
    // Same object, later clock. Nothing on the chain knows this expiry, so the caller has to ask again.
    expect(matchRequestToInvoice(short, facts, NOW + 59)).toEqual(reviewed);
    expect(reviewed.expiresAt).toBe(NOW + 60);
    expect(await matchRefusal(short, facts, reviewed.expiresAt)).toBe('expired');
  });

  it('RT-Q06 the issue time may be at most 300 s ahead of the clock', async () => {
    const ahead = await bySeller({ issuedAt: NOW + 300 });
    expect(matchRequestToInvoice(ahead, facts, NOW).recipient).toBe(PAYEE_0ZK);
    expect(await matchRefusal(ahead, facts, NOW - 1)).toBe('not-yet-valid');
    expect(await matchRefusal(await bySeller({ issuedAt: NOW + 301 }), facts)).toBe('not-yet-valid');
  });

  it('RT-Q06 milliseconds or a broken clock never pass', async () => {
    expect(await matchRefusal(good, facts, NOW * 1000)).toBe('malformed');
    for (const now of [Number.NaN, Number.POSITIVE_INFINITY, -1, NOW + 0.5, String(NOW) as unknown as number, undefined as unknown as number]) {
      expect(await refusal(() => matchRequestToInvoice(good, facts, now))).toBe('malformed');
    }
    expect(await refusal(() => bySeller({ issuedAt: NOW * 1000, expiresAt: facts.expiresAt * 1000 }))).toBe('malformed');
  });
});
