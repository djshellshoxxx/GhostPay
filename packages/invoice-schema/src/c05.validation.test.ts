import { utf8ToBytes } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';
import {
  FRAGMENT_PREFIX,
  SchemaError,
  SigningError,
  decodeBase64Url,
  canonicalize,
  createInvoice,
  encodeBase64Url,
  encodeFragment,
  parseFragment,
  signInvoice,
  validateInvoice,
  validatePrivatePart,
  verifyInvoiceSignature,
  type Invoice,
  type SignedInvoice,
} from './index.js';
import { OTHER_META, OTHER_SIGNER, SIGNING_KEY, newInvoiceInput, sampleInvoice, sampleSigned } from './fixtures.testutil.js';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const MAX_UINT256 = (1n << 256n) - 1n;
// Exact representable router limits: MAX_ROUTER_GROSS = floor((2^256-1)/25), MAX_NET = routerNet(MAX_ROUTER_GROSS)
const MAX_ROUTER_GROSS = MAX_UINT256 / 25n;
const MAX_ROUTER_NET = MAX_ROUTER_GROSS - (MAX_ROUTER_GROSS * 25n) / 10_000n;

describe('Strict invoice validation and signature snapshots', () => {
  it('rejects a zero-address token in validation, signing and plain or bearer fragments', async () => {
    const base = sampleInvoice();
    const zeroInv = { ...base, token: ZERO_ADDRESS };
    expect(() => validateInvoice(zeroInv)).toThrow(SchemaError);
    expect(() => signInvoice(zeroInv, SIGNING_KEY)).toThrow(SchemaError);

    const forgedSigned = signInvoice(base, SIGNING_KEY);
    const badSigned = { ...forgedSigned, invoice: zeroInv as Invoice };
    expect(() => verifyInvoiceSignature(badSigned)).toThrow(SchemaError);

    const plainFrag =
      FRAGMENT_PREFIX +
      encodeBase64Url(utf8ToBytes(canonicalize({ alg: 'none', inv: zeroInv, sig: forgedSigned.signature })));
    await expect(parseFragment(plainFrag)).rejects.toThrow(SchemaError);

    // Keep the authentic encrypted private fields but replace the public token.
    const validEnc = await encodeFragment(forgedSigned, { encrypt: true });
    const raw = new TextDecoder().decode(decodeBase64Url(validEnc.slice(FRAGMENT_PREFIX.length)));
    const changed = raw.replace(base.token, ZERO_ADDRESS);
    expect(changed).not.toBe(raw);
    await expect(parseFragment(FRAGMENT_PREFIX + encodeBase64Url(utf8ToBytes(changed)))).rejects.toThrow(SchemaError);
  });

  it('refuses to sign using either receiving key', () => {
    const invoice = sampleInvoice();
    const prefix = 'st:eth:0x';
    const other = invoice.metaAddress.slice(-66);
    for (const keys of [invoice.signer + other, other + invoice.signer]) {
      expect(() => signInvoice({ ...invoice, metaAddress: prefix + keys }, SIGNING_KEY)).toThrow(SigningError);
    }
  });

  it('rejects invisible fields and getters before reading untrusted invoice data', () => {
    const invoice = sampleInvoice();
    const hidden = Object.defineProperty({ ...invoice }, 'extra', { value: 42 });
    expect(() => validateInvoice(hidden)).toThrow(SchemaError);
    const unsafe = { ...invoice, get token(): string { throw new Error('must not run'); } };
    expect(() => validateInvoice(unsafe)).toThrow(SchemaError);
    const items = Object.assign([...invoice.lineItems], { [Symbol.iterator]: () => [][Symbol.iterator]() });
    expect(() => validateInvoice({ ...invoice, lineItems: items })).toThrow(SchemaError);
  });

  it('binds a single observable read of each field to the signed invoice snapshot', () => {
    const input = sampleInvoice({ chainId: 84532 });
    const reads = new Map<PropertyKey, number>();
    const wrapped = new Proxy(input, {
      get(target, key): unknown {
        reads.set(key, (reads.get(key) ?? 0) + 1);
        return Reflect.get(target, key);
      },
    });
    const signed = signInvoice(wrapped, SIGNING_KEY);
    for (const key of Object.keys(input)) expect(reads.get(key)).toBe(1);
    expect(signed.invoice).toEqual(input);
    expect(signed.invoice === wrapped).toBe(false);
    expect(verifyInvoiceSignature(signed)).toBe(true);
  });

  it('rejects an invoice whose visible terms disagree with its data descriptors', () => {
    const signed = sampleSigned({ chainId: 84532 });
    const { invoice } = signed;
    function change<T extends object>(data: T, field: string, replacement: unknown): T {
      return new Proxy(data, {
        get: (target, key): unknown => key === field ? replacement : Reflect.get(target, key),
      });
    }
    for (const input of [
      change(invoice, 'chainId', 11155111),
      change(invoice, 'signer', OTHER_SIGNER),
      change(invoice, 'metaAddress', OTHER_META),
      { ...invoice, fiat: change(invoice.fiat, 'minorUnits', '1') },
      { ...invoice, lineItems: change(invoice.lineItems, '0', invoice.lineItems[1]) },
    ]) {
      expect(() => signInvoice(input, SIGNING_KEY)).toThrow(SchemaError);
      expect(() => verifyInvoiceSignature({ ...signed, invoice: input })).toThrow(SchemaError);
    }
  });

  it('turns throwing field reads into a schema error without invoking declared accessors', () => {
    const invoice = sampleInvoice();
    const input = new Proxy(invoice, {
      get(): never { throw new Error('caller detail'); },
    });
    expect(() => validateInvoice(input)).toThrow(SchemaError);
    let reads = 0;
    const items = [...invoice.lineItems];
    Object.defineProperty(items, '0', { get() { reads += 1; return invoice.lineItems[0]; } });
    expect(() => validateInvoice({ ...invoice, lineItems: items })).toThrow(SchemaError);
    expect(reads).toBe(0);
  });

  it('selects the invoice version from the same validated input snapshot', () => {
    const input = newInvoiceInput({
      bufferPolicy: { accepted: false, maxWei: '0', minWei: '0', refund: 'none' },
    });
    let reads = 0;
    const wrapped = new Proxy(input, {
      get(target, key): unknown {
        if (key === 'bufferPolicy' && ++reads > 1) return undefined;
        return Reflect.get(target, key);
      },
    });
    expect(createInvoice(wrapped).v).toBe(2);
    expect(reads).toBe(1);
    let accessorReads = 0;
    const unsafe = Object.defineProperty({ ...input }, 'token', {
      get() { accessorReads += 1; return input.token; },
    });
    expect(() => createInvoice(unsafe)).toThrow(SchemaError);
    expect(accessorReads).toBe(0);
  });

  it('rejects own Symbol keys at invoice root, nested objects, and private part', () => {
    const inv = sampleInvoice();
    const sym = Symbol('sneaky');
    expect(() => validateInvoice({ ...inv, [sym]: 1 })).toThrow(SchemaError);
    expect(() => validateInvoice({ ...inv, fiat: { ...inv.fiat, [sym]: 1 } })).toThrow(SchemaError);
    expect(() => validateInvoice({ ...inv, quote: { ...inv.quote, [sym]: 1 } })).toThrow(SchemaError);
    expect(() => validateInvoice({ ...inv, tax: { ...inv.tax, [sym]: 1 } })).toThrow(SchemaError);
    expect(() =>
      validateInvoice({ ...inv, amountPolicy: { ...inv.amountPolicy, [sym]: 1 } }),
    ).toThrow(SchemaError);
    expect(() =>
      validateInvoice({
        ...inv,
        lineItems: [{ ...inv.lineItems[0]!, [sym]: 1 }, ...inv.lineItems.slice(1)],
      }),
    ).toThrow(SchemaError);
    expect(() =>
      validateInvoice({
        ...inv,
        v: 2,
        token: '0x1111111111111111111111111111111111111111',
        bufferPolicy: { accepted: false, maxWei: '0', minWei: '0', refund: 'none', [sym]: 1 },
      }),
    ).toThrow(SchemaError);
    expect(() => validatePrivatePart({ lineItems: inv.lineItems, [sym]: 1 })).toThrow(SchemaError);
  });

  it('verifyInvoiceSignature throws SchemaError on null/non-object and rejects non-string signature without invoking toString()', () => {
    for (const bad of [null, undefined, 'string', 42, true]) {
      expect(() => verifyInvoiceSignature(bad as unknown as SignedInvoice)).toThrow(SchemaError);
    }
    const signed = sampleSigned();
    let calls = 0;
    const hostileSig = {
      toString() {
        calls += 1;
        return signed.signature;
      },
    };
    expect(verifyInvoiceSignature({ invoice: signed.invoice, signature: hostileSig as unknown as string })).toBe(
      false,
    );
    expect(calls).toBe(0);
    for (const nonStr of [undefined, null, 123, {}, []]) {
      expect(verifyInvoiceSignature({ invoice: signed.invoice, signature: nonStr as string })).toBe(
        false,
      );
    }
  });

  it('rejects tampering of chain, asset, recipient, amount, feePolicy, or expiry on fixed-token signed invoices', () => {
    const signed = signInvoice(
      sampleInvoice({
        chainId: 11155111,
        token: '0x1111111111111111111111111111111111111111',
        amountPolicy: { mode: 'fixed_token', tokenAmount: '1000000' },
        feePolicy: 'payer_pays',
      }),
      SIGNING_KEY,
    );
    const mutations: Partial<Invoice>[] = [
      { chainId: 84532 },
      { token: 'native' },
      { metaAddress: OTHER_META },
      { amountPolicy: { mode: 'fixed_token', tokenAmount: '1000001' } },
      { feePolicy: 'seller_pays' },
      { expiresAt: signed.invoice.expiresAt + 1 },
    ];
    for (const patch of mutations) {
      const tampered = validateInvoice({ ...signed.invoice, ...patch });
      expect(verifyInvoiceSignature({ invoice: tampered, signature: signed.signature })).toBe(false);
    }
  });

  it('accepts representable boundary token amounts and rejects MAX_UINT256 + 1', () => {
    const base = sampleInvoice();
    for (const amt of ['1', MAX_ROUTER_GROSS.toString(), MAX_ROUTER_NET.toString(), MAX_UINT256.toString()]) {
      const v = validateInvoice({ ...base, amountPolicy: { mode: 'fixed_token', tokenAmount: amt } });
      expect(v.amountPolicy).toEqual({ mode: 'fixed_token', tokenAmount: amt });
    }
    expect(() =>
      validateInvoice({ ...base, amountPolicy: { mode: 'fixed_token', tokenAmount: (MAX_UINT256 + 1n).toString() } }),
    ).toThrow(SchemaError);
    expect(() =>
      validateInvoice({ ...base, amountPolicy: { mode: 'fixed_token', tokenAmount: '0' } }),
    ).toThrow(SchemaError);
  });

  it.each([true, false])('encodes only the signature checked before encryption=%s', async (encrypt) => {
    const signed = sampleSigned();
    let reads = 0;
    const fragment = await encodeFragment({
      invoice: signed.invoice,
      get signature() { return ++reads === 1 ? signed.signature : '0'.repeat(128); },
    }, { encrypt });
    expect((await parseFragment(fragment)).verification.signatureValid).toBe(true);
    expect(reads).toBe(1);
  });

  it('verifyInvoiceSignature reads signed.signature once even with a stateful getter', () => {
    const signed = signInvoice(sampleInvoice(), SIGNING_KEY);
    let reads = 0;
    const tricky: SignedInvoice = {
      invoice: signed.invoice,
      get signature(): string {
        reads += 1;
        if (reads > 1) throw new Error('second read should never occur');
        return signed.signature;
      },
    };
    expect(verifyInvoiceSignature(tricky)).toBe(true);
    expect(reads).toBe(1);
  });
});
