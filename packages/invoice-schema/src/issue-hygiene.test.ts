import { describe, expect, it } from 'vitest';
import {
  createInvoice,
  encodeFragment,
  ForbiddenCharacterError,
  invoiceDigest,
  merchantIdFor,
  parseFragment,
  signerPublicKeyHex,
  signInvoice,
  signMerchantProfile,
  SigningError,
  validatePrivatePart,
  verifyInvoiceSignature,
  verifyMerchantProfile,
  type MerchantProfileBody,
} from './index.js';
import { newInvoiceInput, sampleInvoice, seededRng, SIGNING_KEY } from './fixtures.testutil.js';

/*
 * The refusals of format controls, private-use characters, noncharacters and U+2800 apply where this package issues
 * something, not where it reads: what an earlier version signed must still open, verify and digest.
 */

const cp = (n: number): string => String.fromCodePoint(n);
const named = (points: readonly number[]): [string, number][] =>
  points.map((n) => [n.toString(16).toUpperCase().padStart(4, '0'), n]);

// Made with the sources of 1ed6a24a0, before the issue-time rule: the text holds U+F8FF, U+2800 and U+06DD.
const OLD_TEXT = 'a\uF8FFb\u2800c\u06DDd';
const OLD_DIGEST = '32cd61bd18c18a458abf68a749431443befc79bd4f38b0d3fe5671ef43ac818b';
const OLD_PASSPHRASE = 'correct horse battery';
const OLD_PLAIN = [
  '#gpi=v1.eyJhbGciOiJub25lIiwiaW52Ijp7ImFtb3VudFBvbGljeSI6eyJtb2RlIjoiZmlhdF9xdW90ZSJ9LCJjaGFpbklkIjo4NDUzLCJleH',
  'BpcmVzQXQiOjE4MDAwMDM2MDAsImZlZVBvbGljeSI6InBheWVyX3BheXMiLCJmaWF0Ijp7ImN1cnJlbmN5IjoiVVNEIiwibWlub3JVbml0cyI6',
  'IjEwMCJ9LCJsaW5lSXRlbXMiOlt7ImRlc2NyaXB0aW9uIjoiYe-jv2LioIBj251kIiwicXVhbnRpdHkiOiIxIiwidW5pdE1pbm9yVW5pdHMiOi',
  'IxMDAifV0sIm1lbW8iOiJh76O_YuKggGPbnWRcbmHvo79i4qCAY9udZCIsIm1ldGFBZGRyZXNzIjoic3Q6ZXRoOjB4MDJmOTMwOGEwMTkyNThj',
  'MzEwNDkzNDRmODVmODlkNTIyOWI1MzFjODQ1ODM2Zjk5YjA4NjAxZjExM2JjZTAzNmY5MDJlNDkzZGJmMWMxMGQ4MGYzNTgxZTQ5MDQ5MzBiMT',
  'QwNGNjNmMxMzkwMGVlMDc1ODQ3NGZhOTRhYmU4YzRjZDEzIiwibm9uY2UiOiI5Y2MxODlmNjczYTBjNjZlZTg0M2VlMjFmY2VlZjEzMSIsInF1',
  'b3RlIjp7ImV4cGlyZXNBdCI6MTgwMDAwMDYwMCwibWF4U2xpcHBhZ2VCcHMiOjUwLCJzb3VyY2UiOiJjaGFpbmxpbms6ZXRoLXVzZCIsInRpbW',
  'VzdGFtcCI6MTgwMDAwMDAwMH0sInNjaGVtZUlkIjoxLCJzaWduZXIiOiIwMjVjYmRmMDY0NmU1ZGI0ZWFhMzk4ZjM2NWYyZWE3YTBlM2Q0MTli',
  'N2UwMzMwZTM5Y2U5MmJkZGVkY2FjNGY5YmMiLCJ0YXgiOnsibWlub3JVbml0cyI6IjAiLCJyYXRlQnBzIjowfSwidG9rZW4iOiJuYXRpdmUiLC',
  'J2IjoxfSwic2lnIjoiODk3OGUwMzNiZGFhYTJlZGVlZDNiYTZlMjg0ZWJkNzdhM2FmMjBmZTVhNjljODQxNDNkNTg3MzFlOTU0MDEwZDFkNWU2',
  'MDlhMjQ0YjFhYTA4MmM0YWRkYzMxYzlkMDY4OGRkOWIxODIwNWNiZGE0NDhkZTE1NDZkYzgwMDNmN2EifQ',
].join('');
const OLD_ENCRYPTED = [
  '#gpi=v1.eyJhbGciOiJBMjU2R0NNIiwiZW5jIjp7ImMiOiJkYTcxNjE3OWFiMmQwNGJmZDZmYzJmZTZjNDM2ZTM1ZDk1ZDg3NTIzNjkyNDdiOT',
  'cyMmZiNzdlYWE2NmUzODA2MmFiYzQ0ZTE3MmNhOWRmMjg4ZWUzODNlMWQ5ZGM1ODRmNTQ0ZTA3NGI3ZjcxODY5NDhkOTgyNjc1MThiNjQwN2E5',
  'ZGE4NTQxODk1ZTViZWNhNTJlYWE5NmZhNWVmMDU4MThhY2U5MmNmOTAxNjkxYTQ5YWNiZTQyM2Q3YmQ0ZDY0MWUxMDFjZmIzY2VjNDBmZWU2M2',
  'IxNzdjNWRiNTVlYzdhNTFkZTM2ZTllZDUxZmU2MDA2NzAwZjlkYWNiZTAzMmFlODVjYzdkNzMwOGJkMCIsImsiOiI2ZDU1ZWQwYjE2NzJlYjY1',
  'YzgyZDVkNTVhYzRmMzJmMDEzNWMxMTljYjlhNGEwYjE5MTVlNGVhMDE0NGI0NDVlIiwibiI6ImRlZjUzYjljNDI1YzQwMGYwYTQ4Njk1NSJ9LC',
  'JwdWIiOnsiYW1vdW50UG9saWN5Ijp7Im1vZGUiOiJmaWF0X3F1b3RlIn0sImNoYWluSWQiOjg0NTMsImV4cGlyZXNBdCI6MTgwMDAwMzYwMCwi',
  'ZmVlUG9saWN5IjoicGF5ZXJfcGF5cyIsImZpYXQiOnsiY3VycmVuY3kiOiJVU0QiLCJtaW5vclVuaXRzIjoiMTAwIn0sIm1ldGFBZGRyZXNzIj',
  'oic3Q6ZXRoOjB4MDJmOTMwOGEwMTkyNThjMzEwNDkzNDRmODVmODlkNTIyOWI1MzFjODQ1ODM2Zjk5YjA4NjAxZjExM2JjZTAzNmY5MDJlNDkz',
  'ZGJmMWMxMGQ4MGYzNTgxZTQ5MDQ5MzBiMTQwNGNjNmMxMzkwMGVlMDc1ODQ3NGZhOTRhYmU4YzRjZDEzIiwibm9uY2UiOiI5Y2MxODlmNjczYT',
  'BjNjZlZTg0M2VlMjFmY2VlZjEzMSIsInF1b3RlIjp7ImV4cGlyZXNBdCI6MTgwMDAwMDYwMCwibWF4U2xpcHBhZ2VCcHMiOjUwLCJzb3VyY2Ui',
  'OiJjaGFpbmxpbms6ZXRoLXVzZCIsInRpbWVzdGFtcCI6MTgwMDAwMDAwMH0sInNjaGVtZUlkIjoxLCJzaWduZXIiOiIwMjVjYmRmMDY0NmU1ZG',
  'I0ZWFhMzk4ZjM2NWYyZWE3YTBlM2Q0MTliN2UwMzMwZTM5Y2U5MmJkZGVkY2FjNGY5YmMiLCJ0YXgiOnsibWlub3JVbml0cyI6IjAiLCJyYXRl',
  'QnBzIjowfSwidG9rZW4iOiJuYXRpdmUiLCJ2IjoxfSwic2lnIjoiODk3OGUwMzNiZGFhYTJlZGVlZDNiYTZlMjg0ZWJkNzdhM2FmMjBmZTVhNj',
  'ljODQxNDNkNTg3MzFlOTU0MDEwZDFkNWU2MDlhMjQ0YjFhYTA4MmM0YWRkYzMxYzlkMDY4OGRkOWIxODIwNWNiZGE0NDhkZTE1NDZkYzgwMDNm',
  'N2EifQ',
].join('');
const OLD_PROTECTED = [
  '#gpi=v1.eyJhbGciOiJBMjU2R0NNLVBXIiwiY2hhaW5JZCI6ODQ1MywiZW5jIjp7ImMiOiJfei0wSXlfQjdFVGhpa2RKenVKRElLbnVTa2tRQl',
  '9nZWlFWVVFUkhnaW5QYXJaSEt4RWtDMVhPTmhDMTVYbnNhdl8zcHNlMEQ2ZGNOSTFoRHJFQ0hCYWJVcDJrRmkyV2ZkTEdJbUEzMjUydjNsQmpt',
  'T2kyLThSSEo0U1dveEVLZXlmbldsVHdrTWVqV3ZXeXAyZVAyb2NEckpIaFlYOXdHM1NyY191YXhHNGluUFJYSXI5Rl9MYWZjVXVyazZoa2E1V0',
  'hVbm5ka2NNbWZueDdWc0UtSERuTFJBM1A3ZE5TSERWaUsxUHlHTVdKMjdjWkpoSVZHZmVWM0loS0dPZXVGeWVuQW13dS1kcXVBOVNrckdPYTFo',
  'MGIwNk9za2lzdTBDRVU4S3JLMmswc1JtR09WUWw2U2xGdFVhanFWdkI3RWd2aFRTR29iWXJfZ1dRTTJoS1RieGpyMTNFWTFqTXl4VmFxUTAwZE',
  'VzRG0xSlJkLUlqODdHUHFUcXdkSmRVeHAyRTBVWmlyTlRUWjZpRWZGM0p4ckZFUTg0VFdZM1BzYUlNbHVyNk5JcE5JQnRjOEZYYnNmUUNEQ1Ex',
  'VThQYXZBbUlBZkh4NWpuU3hKcVdIY3c3WUpISDc5X1N3cVgyd3g1bXFqbXhhM1lvMlpwMHFIZlI1VEJadGNKMnJLckxqRVFSV003Y2k5TVVPUl',
  'ZjcFp5TGpZSGZJYWFqMm40WU5RUW9KYlB4RnVCQlN0dzV0c2l0cnB1UmtfbFBsMWRQR3dRelBKWEo2d2x5azFtQTRWVFZvNm5RN1J3RWN0MGp5',
  'c0ZRNms4NzZya0RVN0s2clpkZ0tpZ3Y0dWl3WGZtdjB1RTJPUUZnZ1FSUVNVeEotUmk4bFpkU3BTZEc5cUJ2WmYydEVLQjFVVVpxbGZZc1ZrYk',
  '9JUG4tUFAtZHhtTG9iSFRiX01XV2NUNEc2TTZCSTRLNHVCWlhod3FEVk56SjZmbmx3MkJZNjVEOW9LU1pGU1NWX1U0ZlVEM0E4d1k0ajBvcmxk',
  'TlU1eW1wQmJmYTNvbWNnTWVPTGlLd2ZUVVVoMDhlQ3d1SjFxdVlwN25TT1lSaHdhNjJkQjBJaFVrbTVid2FiQmdsYld4Wjk4bkRtY0FzTVNSMH',
  'l6TTA5UlQzeHA5b0hOOGRmRTJ6WWZLUWZqdEtvdlZXbjFmWkUyVTM0NUxrdnNJNEdFY0JtSENJRV9ZMzlrQ2h2RkRUNDRWR09zNmJOb0VrZzgz',
  'c1V4TmMydGkyQlZYVHlTT1pyeEdPX2x1MVRlbGZrM2R4Mm1FUklXOU5TbFpqR2lwc1o3VWRTZnZIdGRVbXR0QjhjMWtKZEdqa2ZkWVplcWJBRE',
  'taRVNMakhuVzZJdU9zMEhzRzIzSlVzNDF3bEFfOXRDOXA2WktPZ19RQVFGQ25NVGpDSHltUktkQ2cwbHZBTWJNQ21sbVNBQVFqQzB3X2FueUV5',
  'YW5WVjV1a3FqcEE1Q19EQ1RhYURacW9HSHFPVTJUMzBUT0VWWnZ1ZGhXNVNQcFNRYTN4QXByNjMyWEV1RDNjT2Y5djdTM0pvSzV0USIsIm4iOi',
  'J6bGdSRjFnTFd5eE0yN3J6In0sImtkZiI6eyJOIjozMjc2OCwicCI6MSwiciI6OCwicyI6Ino3WEJPZ1Q0ZlR2MWNGY19LUFVEMkEifSwic2ln',
  'bmVyIjoiMDI1Y2JkZjA2NDZlNWRiNGVhYTM5OGYzNjVmMmVhN2EwZTNkNDE5YjdlMDMzMGUzOWNlOTJiZGRlZGNhYzRmOWJjIn0',
].join('');
const OLD_PROFILE = '{"v":1,"merchantId":"wreiswxnwgzvh3qa","name":"Shopa\uf8ffb\u2800c\u06ddd","signer":"025cbdf0646e5db4eaa398f365f2ea7a0e3d419b7e0330e39ce92bddedcac4f9bc","chains":[8453],"tokens":["USDC"],"templates":[{"id":"t1","amountMinor":"50000","currency":"USD","expires":1800}],"origins":["https://shop.example"],"exp":4000000000,"sig":"70e1069d02471c417b76a8ff008553cc471127d911a3484fe4ff14b54a1d7bc133e4217708d5f0884b1f09af952999da85cbddb3f3fd7c4c6ae649bc9b67c7ab"}';

/** Hidden or unrenderable: refused at issue, still read. */
const HIDDEN = [
  0x034f, 0x115f, 0x1160, 0x2061, 0x2064, 0x2065, 0x206a, 0x2800, 0x3164, 0xe000, 0xf0b7, 0xf8ff, 0xfdd0,
  0xffa0, 0xfff0, 0xfff8, 0xfff9, 0xfffa, 0xfffb, 0xfffe, 0x13430, 0x1d173, 0xe0080, 0xe00ff, 0xe01f0,
  0xe0fff, 0x100000, 0x10ffff,
];
/** Prepended concatenation marks: format controls with a visible glyph, used in ordinary Arabic, Syriac and Kaithi. */
const VISIBLE_MARKS = [
  0x0600, 0x0601, 0x0602, 0x0603, 0x0604, 0x0605, 0x06dd, 0x070f, 0x0890, 0x0891, 0x08e2, 0x110bd, 0x110cd,
];
/** Variation selectors and Khmer inherent vowels intentionally remain issuable until context-aware rules exist. */
const ALLOWED_IGNORABLES = [0x17b4, 0x17b5, 0x180b, 0x180d, 0x180f, 0xfe00, 0xfe0f, 0xe0100, 0xe01ef];

function profileBody(name: string): MerchantProfileBody {
  const signer = signerPublicKeyHex(SIGNING_KEY);
  return {
    v: 1,
    merchantId: merchantIdFor(signer),
    name,
    signer,
    chains: [8453],
    tokens: ['USDC'],
    templates: [{ id: 't1', amountMinor: '50000', currency: 'USD', expires: 1800 }],
    origins: ['https://shop.example'],
    exp: 4_000_000_000,
  };
}

const item = (description: string) => [{ description, quantity: '1', unitMinorUnits: '1' }];

describe('what was signed before the issue-time rule', () => {
  it.each([
    ['plain', OLD_PLAIN, undefined],
    ['encrypted', OLD_ENCRYPTED, undefined],
    ['passphrase-protected', OLD_PROTECTED, OLD_PASSPHRASE],
  ])('a %s link still parses, verifies and digests', async (_kind, link, passphrase) => {
    const parsed = await parseFragment(link, passphrase === undefined ? {} : { passphrase });
    expect(parsed.invoice.lineItems[0]?.description).toBe(OLD_TEXT);
    expect(parsed.invoice.memo).toBe(`${OLD_TEXT}\n${OLD_TEXT}`);
    expect(parsed.verification.signatureValid).toBe(true);
    expect(verifyInvoiceSignature({ invoice: parsed.invoice, signature: parsed.signature })).toBe(true);
    expect(Buffer.from(invoiceDigest(parsed.invoice)).toString('hex')).toBe(OLD_DIGEST);
  });

  it('can be encoded again, byte for byte', async () => {
    const parsed = await parseFragment(OLD_PLAIN);
    await expect(encodeFragment({ invoice: parsed.invoice, signature: parsed.signature })).resolves.toBe(OLD_PLAIN);
  });

  it('a merchant profile still verifies', () => {
    const r = verifyMerchantProfile(OLD_PROFILE, 1_800_000_000);
    expect(r).toMatchObject({ ok: true, profile: { name: `Shop${OLD_TEXT}` } });
  });
});

describe('issuing refuses hidden characters', () => {
  it.each(named(HIDDEN))('U+%s in a description, a memo or a profile name', (_hex, n) => {
    const text = `a${cp(n)}b`;
    for (const [patch, path] of [
      [{ lineItems: item(text) }, 'lineItems[0].description'],
      [{ memo: text }, 'memo'],
    ] as const) {
      expect(() => createInvoice(newInvoiceInput(patch), seededRng('issue'))).toThrow(
        expect.objectContaining({ code: 'FORBIDDEN_CHARACTER', path }),
      );
      // Signing issues too: a hand-written invoice must not get a new signature.
      expect(() => signInvoice({ ...sampleInvoice(), ...patch }, SIGNING_KEY)).toThrow(ForbiddenCharacterError);
    }
    // Reading is not issuing.
    expect(() => validatePrivatePart({ lineItems: item(text), memo: text })).not.toThrow();
    expect(() => signMerchantProfile(profileBody(`Shop${text}`), SIGNING_KEY)).toThrow(SigningError);
  });
});

describe('issuing keeps the visible prepended marks', () => {
  it.each(named(VISIBLE_MARKS))('U+%s before Arabic-Indic digits in a description, a memo and a profile name', async (_hex, n) => {
    const text = `${cp(n)}\u0661\u0662\u0663`;
    const invoice = createInvoice(newInvoiceInput({ lineItems: item(text), memo: text }), seededRng('issue'));
    const link = await encodeFragment(signInvoice(invoice, SIGNING_KEY));
    await expect(parseFragment(link)).resolves.toMatchObject({ invoice: { memo: text, lineItems: item(text) } });
    const profile = signMerchantProfile(profileBody(`Shop ${text}`), SIGNING_KEY);
    expect(verifyMerchantProfile(JSON.stringify(profile), 1_800_000_000)).toEqual({ ok: true, profile });
  });
});

describe('issuing keeps variation selectors and Khmer inherent vowels', () => {
  it.each(named(ALLOWED_IGNORABLES))('U+%s in a description, a memo and a profile name', async (_hex, n) => {
    const text = `a${cp(n)}b`;
    const invoice = createInvoice(newInvoiceInput({ lineItems: item(text), memo: text }), seededRng('issue'));
    const link = await encodeFragment(signInvoice(invoice, SIGNING_KEY));
    await expect(parseFragment(link)).resolves.toMatchObject({ invoice: { memo: text, lineItems: item(text) } });
    const profile = signMerchantProfile(profileBody(`Shop ${text}`), SIGNING_KEY);
    expect(verifyMerchantProfile(JSON.stringify(profile), 1_800_000_000)).toEqual({ ok: true, profile });
  });
});
