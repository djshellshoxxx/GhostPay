import { describe, expect, it } from 'vitest';
import { deriveStealthPayment } from '@ghostpay/core-crypto';
import { planChange, orderOutputs, type OrderStrategy } from './btc.js';
import { assertHardening, defaultHardening, validateHardening } from './catalogue.js';
import { deriveInvoiceKeys, type SignerMode } from './derive.js';
import { buildDirectPayment, type DirectPaymentInput } from './direct.js';
import { MetadataHardeningError, parseEndpoint } from './guard.js';
import { padLengthFor, padPrivatePart, stripPrivatePad } from './invoice.js';
import { padBody } from './release.js';
import { alignedScanRange, assertNoUserAddressFilter, roleForRequest } from './scan.js';
import { CANONICAL_ANNOUNCER, buildMinimalMetadata, describeTagMode, encodeViewTagByte, viewTagAccepts, type TagMode } from './tags.js';
import { SEED, constRng } from './testutil.testutil.js';
import { buildConnectSources, buildCsp, findUnsafeAnchors } from './web.js';

function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canon(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

const enc = new TextEncoder();

describe('security regressions: CSP and endpoint hostname validation', () => {
  it('rejects CSP directive injection and punctuation characters in WHATWG hostnames', () => {
    const payloads = [
      'https://0.example;script-src-elem',
      'https://0.example%3Breport-uri',
      "https://'unsafe-inline'",
      'https://a.example,b.example',
      'https://*.example',
      'wss://0.example;object-src',
    ];
    for (const bad of payloads) {
      expect(() => buildConnectSources([bad]), bad).toThrow(MetadataHardeningError);
      expect(() => buildCsp([bad, 'https://attacker.example']), bad).toThrow(MetadataHardeningError);
      if (bad.startsWith('https://')) {
        expect(() => parseEndpoint(bad), bad).toThrow(MetadataHardeningError);
      }
    }
    expect(buildConnectSources(['https://rpc.example', 'http://[::1]:8545', 'https://a1b2c3.onion'])).toEqual([
      'http://[::1]:8545',
      'https://a1b2c3.onion',
      'https://rpc.example',
    ]);
  });
});

describe('security regressions: MH-WEB-1 HTML5 anchor scanning', () => {
  it('catches target=_blank across quoted >, fake rel inside quotes, adjacent quotes, and / separators', () => {
    expect(
      findUnsafeAnchors(`<a href="https://evil.example" title=" rel='noreferrer noopener'" target="_blank">x</a>`),
    ).toEqual([{ index: 0, reason: 'MISSING_REL' }]);
    expect(findUnsafeAnchors('<a href="https://evil.example"target="_blank">x</a>')).toEqual([
      { index: 0, reason: 'MISSING_REL' },
    ]);
    expect(findUnsafeAnchors('<a/target="_blank" href="https://evil.example">x</a>')).toEqual([
      { index: 0, reason: 'MISSING_REL' },
    ]);
    expect(findUnsafeAnchors('<a title="a > b" href="https://evil.example" target="_blank">x</a>')).toEqual([
      { index: 0, reason: 'MISSING_REL' },
    ]);
    expect(
      findUnsafeAnchors('<a title="a > b" href="https://ok.example"target="_blank"rel="noopener noreferrer">ok</a>'),
    ).toEqual([]);
  });
});

describe('security regressions: fail-closed signerMode, asset.kind, and TagMode', () => {
  it('rejects unknown signerMode instead of silently deriving a cross-chain long-lived signer', () => {
    expect(() =>
      deriveInvoiceKeys(SEED, 0, { chainId: 11155111, signerMode: 'per_invoice' as unknown as SignerMode }),
    ).toThrow(MetadataHardeningError);
    expect(() =>
      deriveInvoiceKeys(SEED, 0, { signerMode: '' as unknown as SignerMode }),
    ).toThrow(MetadataHardeningError);
  });

  it('rejects unknown asset.kind and out-of-range uint256 amounts in buildDirectPayment', () => {
    const pay = deriveStealthPayment(deriveInvoiceKeys(SEED, 0).metaAddress);
    const router = '0x' + '77'.repeat(20);
    const base: DirectPaymentInput = {
      chainId: 31337,
      announcer: CANONICAL_ANNOUNCER,
      routerAddress: router,
      stealthAddress: pay.stealthAddress,
      asset: { kind: 'native' },
      amount: 1_000_000n,
      ephemeralPublicKey: pay.ephemeralPublicKey,
      metadata: buildMinimalMetadata(pay.viewTag[0] as number),
    };
    expect(() =>
      buildDirectPayment({
        ...base,
        asset: { kind: 'ERC20', token: router } as unknown as DirectPaymentInput['asset'],
      }),
    ).toThrow(MetadataHardeningError);
    expect(() => buildDirectPayment({ ...base, amount: 1n << 256n })).toThrow(MetadataHardeningError);
    expect(() => buildDirectPayment({ ...base, amount: (1n << 256n) - 1n })).not.toThrow();
  });

  it('rejects invalid TagMode kinds and out-of-range mask bit counts across encode, accept, describe, and catalogue', () => {
    const badModes: readonly unknown[] = [
      { kind: 'mask', bits: 0 },
      { kind: 'mask', bits: 8 },
      { kind: 'mask', bits: -1 },
      { kind: 'mask', bits: Number.NaN },
      { kind: 'mask', bits: 40 },
      { kind: 'bogus' },
      null,
    ];
    for (const m of badModes) {
      const mode = m as TagMode;
      expect(() => encodeViewTagByte(0xab, mode, constRng(0xff))).toThrow(MetadataHardeningError);
      expect(() => viewTagAccepts(0x00, 0xff, mode)).toThrow(MetadataHardeningError);
      expect(() => describeTagMode(mode)).toThrow(MetadataHardeningError);
    }

    const baseEnabled = { ...defaultHardening().enabled, 'MH-TAG-1': false, 'MH-TAG-2': true };
    for (const badTagMode of ['mask:0', 'mask:8', '', 'garbage', 'MASK:3']) {
      expect(validateHardening({ enabled: baseEnabled, tagMode: badTagMode }).errors.length).toBeGreaterThan(0);
      expect(() => assertHardening({ enabled: baseEnabled, tagMode: badTagMode })).toThrow(MetadataHardeningError);
    }
    expect(validateHardening({ enabled: baseEnabled, tagMode: 'mask:4' }).errors).toEqual([]);
  });
});

describe('security regressions: BTC Bech32 reuse, scan topic normalization, and padding bounds', () => {
  it('treats Bech32/Bech32m addresses case-insensitively in planChange and rejects unknown OrderStrategy', () => {
    expect(() =>
      planChange({
        network: 'signet',
        inputTotalSats: 100_000n,
        amountSats: 60_000n,
        feeSats: 1_000n,
        changeAddress: 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx',
        inputAddresses: ['TB1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KXPJZSX'],
      }),
    ).toThrow(MetadataHardeningError);
    expect(() =>
      orderOutputs('regtest', [{ amountSats: 1000n, scriptPubKey: '0014aa' }], 'unknown' as unknown as OrderStrategy),
    ).toThrow(MetadataHardeningError);
  });

  it('catches unpadded user address topics, skips undefined topic slots, and bounds maxRequests', () => {
    const me = '0x' + 'ab'.repeat(20);
    const bareMe = 'ab'.repeat(20);
    expect(() => assertNoUserAddressFilter({ topics: ['0xaa', '0x01', me] }, [me])).toThrow(MetadataHardeningError);
    expect(() => assertNoUserAddressFilter({ topics: ['0xaa', '0x01', bareMe] }, [me])).toThrow(MetadataHardeningError);
    expect(roleForRequest('eth_getLogs', { topics: ['0xaa', '0x01', me] }, [me])).toBe('query');
    expect(roleForRequest('eth_getLogs', { address: bareMe }, [me])).toBe('query');
    expect(
      roleForRequest(
        'eth_getLogs',
        { topics: [undefined as unknown as null, undefined as unknown as null, me] },
        [me],
      ),
    ).toBe('query');
    expect(() =>
      alignedScanRange({ chainId: 31337, wantedFrom: 0, head: 1_000_000, windowSize: 1, maxRequests: 10_001 }),
    ).toThrow(MetadataHardeningError);
  });

  it('pads empty private parts to exact bucket size and rejects oversized/sparse buckets and non-object bodies', () => {
    const padded = padPrivatePart({}, canon);
    expect(enc.encode(canon(padded)).length).toBe(256);
    expect(stripPrivatePad(padded)).toEqual({});

    expect(() => padPrivatePart({ memo: 'a' }, canon, [Number.MAX_SAFE_INTEGER])).toThrow(MetadataHardeningError);
    const sparseBuckets = new Array<number>(2);
    sparseBuckets[1] = 256;
    expect(() => padLengthFor(20, sparseBuckets)).toThrow(MetadataHardeningError);
    expect(() => padPrivatePart([] as unknown as Record<string, unknown>, canon)).toThrow(MetadataHardeningError);
    expect(() => padBody([] as unknown as Record<string, unknown>)).toThrow(MetadataHardeningError);
    expect(() => padBody({}, sparseBuckets)).toThrow(MetadataHardeningError);
    expect(() => buildConnectSources('https://rpc.example' as unknown as readonly string[])).toThrow(MetadataHardeningError);
    expect(() => buildConnectSources(null as unknown as readonly string[])).toThrow(MetadataHardeningError);
  });
});
