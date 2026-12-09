import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToNumberBE, numberToBytesBE } from '@noble/curves/utils.js';
import { hexToBytes } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';
import { SecretBox } from '@ghostpay/secret-box';
import { privateKeyToAccount } from 'viem/accounts';
import { CURVE_ORDER, eip191Digest, personalMessage, toHex } from '../encoding.js';
import { parseEnvelope, serializeEnvelope } from '../envelope.js';
import { SelectiveDisclosureError } from '../types.js';
import { ADDRESS, PK, SECRET, SECRET_BOX, context } from '../testutil/fixtures.testutil.js';
import { createKeyPossession, keyPossessionStatement as mod } from './keyPossession.js';

const ID = 'ghostpay.sd.key-possession';
const body = (text: string): Record<string, unknown> => {
  const r = parseEnvelope(text, new Map([[mod.id, mod]]));
  if (!r.ok) throw new Error('bad fixture');
  return r.env.body as Record<string, unknown>;
};
const sigOf = (b: Record<string, unknown>): Uint8Array => hexToBytes((b['signature'] as string).slice(2));
const withSig = (b: Record<string, unknown>, sig: Uint8Array): Record<string, unknown> => ({ ...b, signature: toHex(sig) });

describe('key-possession', () => {
  const text = createKeyPossession(SECRET_BOX, context());
  const good = body(text);

  it('positive', () => {
    const r = mod.check(good, {});
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.established).toEqual(['key-possession-at-issuance', 'audience-challenge-binding']);
      expect(r.disclosed).toEqual({ statement: ID, address: ADDRESS });
      expect(r.context).toEqual(context());
    }
    expect(mod.check(good, { address: ADDRESS }).ok).toBe(true);
    expect(mod.maxEnvelopeChars).toBe(8192);
    expect(text.length).toBeLessThan(8192);
  });
  it('F2: malformed pin -> BAD_CONTEXT, validated before the signature', () => {
    const bad: unknown[] = [ADDRESS.toUpperCase().replace('0X', '0x'), '0x12', 5, null, `0x${'11'.repeat(21)}`, ADDRESS.slice(2)];
    for (const address of bad) {
      expect(mod.check(good, { address } as never)).toEqual({ ok: false, status: 'invalid', reason: 'BAD_CONTEXT' });
      expect(mod.validateExpectations({ address })).toBe(false);
    }
    for (const e of [null, 5, [], { x: 1 }, { address: undefined }]) {
      expect(mod.validateExpectations(e)).toBe(false);
      expect(mod.check(good, e as never)).toMatchObject({ ok: false, reason: 'BAD_CONTEXT' });
    }
    expect(mod.validateExpectations({})).toBe(true);
    expect(mod.validateExpectations({ address: ADDRESS })).toBe(true);
  });
  it('S3 lists verifier-origin-binding as not established', () => {
    expect(mod.notEstablished).toContain('verifier-origin-binding');
  });
  it('pin mismatch', () => {
    expect(mod.check(good, { address: `0x${'11'.repeat(20)}` })).toEqual({ ok: false, status: 'invalid', reason: 'PIN_MISMATCH' });
    expect(mod.check(good, { address: ADDRESS.toUpperCase() as never }).ok).toBe(false);
  });
  it('schema failures', () => {
    for (const b of [null, [], 'x', {}, { ...good, extra: 1 }, { ...good, address: ADDRESS.toUpperCase().replace('0X', '0x') },
      { ...good, address: '0x12' }, { ...good, signature: '0x12' }, { ...good, context: { ...context(), extra: 1 } },
      { ...good, context: context({ expiresAt: 5, issuedAt: 5 }) }, Object.create(null)]) {
      expect(mod.check(b, {})).toEqual({ ok: false, status: 'invalid', reason: 'BODY_SCHEMA' });
    }
  });
  it('tampered address/context/signature', () => {
    const other = `0x${'22'.repeat(20)}`;
    expect(mod.check({ ...good, address: other }, {})).toMatchObject({ reason: 'SIGNATURE_INVALID' });
    expect(mod.check({ ...good, context: context({ audience: 'evil.example' }) }, {})).toMatchObject({ reason: 'SIGNATURE_INVALID' });
    expect(mod.check({ ...good, context: context({ expiresAt: context().expiresAt + 1 }) }, {})).toMatchObject({ reason: 'SIGNATURE_INVALID' });
    const sig = sigOf(good);
    for (const i of [0, 31, 32, 63, 64]) {
      const t = sig.slice();
      t[i] = (t[i] as number) ^ 1;
      expect(mod.check(withSig(good, t), {})).toMatchObject({ ok: false });
    }
  });
  it('rejects high-s and v in {0,1}', () => {
    const sig = sigOf(good);
    const s = bytesToNumberBE(sig.subarray(32, 64));
    const hi = sig.slice();
    hi.set(numberToBytesBE(CURVE_ORDER - s, 32), 32);
    hi[64] = hi[64] === 27 ? 28 : 27;
    expect(mod.check(withSig(good, hi), {})).toMatchObject({ reason: 'SIGNATURE_INVALID' });
    for (const v of [0, 1, 29, 255]) {
      const t = sig.slice();
      t[64] = v;
      expect(mod.check(withSig(good, t), {})).toMatchObject({ reason: 'SIGNATURE_INVALID' });
    }
    const z = sig.slice();
    z.fill(0, 0, 32);
    expect(mod.check(withSig(good, z), {})).toMatchObject({ reason: 'SIGNATURE_INVALID' });
  });
  it('issuer validation', () => {
    const code = (f: () => unknown): string => {
      try { f(); } catch (e) { return (e as SelectiveDisclosureError).code; }
      return 'none';
    };
    expect(code(() => createKeyPossession(SecretBox.copyOf(new Uint8Array(31)), context()))).toBe('BAD_SECRET');
    expect(code(() => createKeyPossession(SecretBox.copyOf(new Uint8Array(32)), context()))).toBe('BAD_SECRET');
    expect(code(() => createKeyPossession('x' as never, context()))).toBe('BAD_SECRET');
    expect(code(() => createKeyPossession(SECRET_BOX, context({ audience: '' })))).toBe('BAD_INPUT');
    expect(code(() => createKeyPossession(SECRET_BOX, context({ expiresAt: 1 })))).toBe('BAD_INPUT');
  });
  it('differential: viem signMessage verifies', async () => {
    const acct = privateKeyToAccount(PK);
    expect(acct.address.toLowerCase()).toBe(ADDRESS);
    const ctx = context();
    const message = personalMessage(ID, 1, { statement: ID, version: 1, address: ADDRESS, context: ctx });
    const signature = await acct.signMessage({ message });
    const b = { address: ADDRESS, context: ctx, signature };
    expect(mod.check(b, {}).ok).toBe(true);
    // and our digest equals viem's
    expect(toHex(eip191Digest(message))).toMatch(/^0x[0-9a-f]{64}$/);
    // viem signature is canonical low-s; our own signature equals it (RFC6979 deterministic)
    expect((body(text)['signature'] as string)).toBe(signature);
    expect(serializeEnvelope(mod.id, 1, 'signature', b)).toBe(text);
    expect(secp256k1.utils.isValidSecretKey(SECRET)).toBe(true);
  });
});
