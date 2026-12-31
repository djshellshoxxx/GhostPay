import { describe, expect, it } from 'vitest';
import { MAX_PROFILE_BYTES, merchantIdFor, signMerchantProfile, verifyMerchantProfile, type MerchantProfileBody } from './merchantProfile.js';
import { signerPublicKeyHex } from './sign.js';

const KEY = new Uint8Array(32).fill(7);
const signer = signerPublicKeyHex(KEY);
const NOW = 1_700_000_000;
const body: MerchantProfileBody = {
  v: 1,
  merchantId: merchantIdFor(signer),
  name: 'Shop',
  signer,
  chains: [8453],
  tokens: ['USDC'],
  templates: [{ id: 't1', amountMinor: '50000', currency: 'USD', expires: 1800 }],
  origins: ['https://shop.example'],
  exp: NOW + 1000,
};
const good = signMerchantProfile(body, KEY);

function tampered(patch: Record<string, unknown>): unknown {
  return { ...good, ...patch };
}

describe('merchant profile', () => {
  it('round-trips through JSON text', () => {
    const r = verifyMerchantProfile(JSON.stringify(good), NOW);
    expect(r).toEqual({ ok: true, profile: good });
    expect(good.merchantId).toMatch(/^[a-z2-7]{16}$/);
  });
  it('rejects changed amount, token, origin and allowAmount (signature)', () => {
    expect(verifyMerchantProfile(tampered({ templates: [{ id: 't1', amountMinor: '1', currency: 'USD', expires: 1800 }] }), NOW)).toEqual({ ok: false, reason: 'signature' });
    expect(verifyMerchantProfile(tampered({ tokens: ['DAI'] }), NOW)).toEqual({ ok: false, reason: 'signature' });
    expect(verifyMerchantProfile(tampered({ origins: ['https://evil.example'] }), NOW)).toEqual({ ok: false, reason: 'signature' });
    expect(verifyMerchantProfile(tampered({ allowAmount: true }), NOW)).toEqual({ ok: false, reason: 'signature' });
  });
  it('rejects bad signatures, wrong signer, wrong merchantId', () => {
    expect(verifyMerchantProfile(tampered({ sig: '0'.repeat(128) }), NOW)).toMatchObject({ ok: false });
    expect(verifyMerchantProfile(tampered({ sig: 'zz' }), NOW)).toEqual({ ok: false, reason: 'format' });
    expect(verifyMerchantProfile(tampered({ merchantId: 'aaaaaaaaaaaaaaaa' }), NOW)).toEqual({ ok: false, reason: 'format' });
    const other = signerPublicKeyHex(new Uint8Array(32).fill(9));
    expect(verifyMerchantProfile(tampered({ signer: other, merchantId: merchantIdFor(other) }), NOW)).toEqual({ ok: false, reason: 'signature' });
  });
  it('rejects expired profiles and oversize input', () => {
    expect(verifyMerchantProfile(JSON.stringify(good), NOW + 1000)).toEqual({ ok: false, reason: 'expired' });
    expect(verifyMerchantProfile(' '.repeat(MAX_PROFILE_BYTES + 1), NOW)).toEqual({ ok: false, reason: 'size' });
  });
  it('fails closed when the verification clock is invalid', () => {
    for (const clock of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, undefined]) {
      expect(verifyMerchantProfile(good, clock as number)).toEqual({ ok: false, reason: 'format' });
    }
    expect(verifyMerchantProfile(good, NOW)).toEqual({ ok: true, profile: good });
    expect(verifyMerchantProfile(good, NOW + 1000)).toEqual({ ok: false, reason: 'expired' });
  });
  it('rejects unknown keys, bad origins, duplicate template ids, __proto__ and non-objects', () => {
    expect(verifyMerchantProfile(tampered({ extra: 1 }), NOW)).toEqual({ ok: false, reason: 'format' });
    expect(verifyMerchantProfile(tampered({ origins: ['https://shop.example/path'] }), NOW)).toEqual({ ok: false, reason: 'format' });
    expect(verifyMerchantProfile(tampered({ origins: ['http://shop.example'] }), NOW)).toEqual({ ok: false, reason: 'format' });
    expect(verifyMerchantProfile(tampered({ templates: [good.templates[0], good.templates[0]] }), NOW)).toEqual({ ok: false, reason: 'format' });
    expect(verifyMerchantProfile('{"__proto__":{}}', NOW)).toEqual({ ok: false, reason: 'format' });
    for (const x of [null, 1, 'x', [], undefined]) expect(verifyMerchantProfile(x, NOW)).toMatchObject({ ok: false });
  });
  it('refuses to sign with a mismatched key', () => {
    expect(() => signMerchantProfile(body, new Uint8Array(32).fill(9))).toThrow();
  });
  it('fuzz: random single-char mutations never throw and never verify to a different profile', () => {
    let s = 12345;
    const rnd = (): number => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const text = JSON.stringify(good);
    for (let i = 0; i < 500; i++) {
      const pos = Math.floor(rnd() * text.length);
      const m = text.slice(0, pos) + String.fromCharCode(32 + Math.floor(rnd() * 95)) + text.slice(pos + 1);
      if (m === text) continue;
      const r = verifyMerchantProfile(m, NOW);
      if (r.ok) expect(r.profile).toEqual(good);
    }
  });
  it('rejects non-plain prototypes, accessor properties, and isolates returned chains/tokens arrays', () => {
    const customProto = Object.assign(Object.create({ inherited: true }) as Record<string, unknown>, good);
    expect(verifyMerchantProfile(customProto, NOW)).toEqual({ ok: false, reason: 'format' });

    const getterProfile = { ...good };
    Object.defineProperty(getterProfile, 'name', { enumerable: true, get: () => good.name });
    expect(verifyMerchantProfile(getterProfile, NOW)).toEqual({ ok: false, reason: 'format' });

    const getterChains: number[] = [];
    Object.defineProperty(getterChains, '0', { enumerable: true, get: () => 8453 });
    expect(verifyMerchantProfile(tampered({ chains: getterChains }), NOW)).toEqual({ ok: false, reason: 'format' });

    const inputChains = [...good.chains];
    const inputTokens = [...good.tokens];
    const res = verifyMerchantProfile(tampered({ chains: inputChains, tokens: inputTokens }), NOW);
    expect(res).toEqual({ ok: true, profile: good });
    inputChains[0] = 1;
    inputTokens[0] = 'DAI';
    if (res.ok) {
      expect(res.profile.chains).toEqual([8453]);
      expect(res.profile.tokens).toEqual(['USDC']);
    }
  });
  it('rejects lone UTF-16 surrogates in name while accepting valid surrogate pairs', () => {
    for (const badName of ['Shop\ud800', 'Shop\udc00', '\udbffShop', '\udfff']) {
      expect(verifyMerchantProfile(tampered({ name: badName }), NOW)).toEqual({ ok: false, reason: 'format' });
      expect(() => signMerchantProfile({ ...body, name: badName }, KEY)).toThrow();
    }
    const emojiProfile = signMerchantProfile({ ...body, name: 'Café 😀' }, KEY);
    expect(verifyMerchantProfile(JSON.stringify(emojiProfile), NOW)).toEqual({ ok: true, profile: emojiProfile });
  });
  it('does not sign format controls, private-use, noncharacters and blank Braille in name', () => {
    for (const ch of ['\u2061', '\u2800', '\ue000', '\ufff9', '\ufffb', '\ufffe', '\u{13430}']) {
      expect(() => signMerchantProfile({ ...body, name: `Shop${ch}` }, KEY)).toThrow();
      // Reading accepts the name (issue-hygiene.test.ts), so a changed name fails on the signature.
      expect(verifyMerchantProfile(tampered({ name: `Shop${ch}` }), NOW)).toEqual({ ok: false, reason: 'signature' });
    }
  });
});
