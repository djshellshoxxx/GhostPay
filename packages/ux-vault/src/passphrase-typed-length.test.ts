// R2-3: require the minimum both before and after NFKC. Older backups still open with either spelling.
import { secretScalarFromBytes, zeroize } from '@ghostpay/core-crypto';
import { hexToBytes } from '@noble/hashes/utils.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { normalizeNewPassword, normalizePasswordForUnlock } from './envelope.js';
import { KEYSTORE_V1, SCHEME1_001 } from './keystore-portable.vectors.testutil.js';
import { createKeystoreApi, createStealthExportApi, type KeystoreSecrets } from './portable.js';

// U+FDFA (one typed code point) expands to 18 code points under NFKC.
const ONE_CHAR = '\uFDFA';
const SEED = 20261203;
const keystore = createKeystoreApi();
const stealth = createStealthExportApi();

const short = { key: 'error.keystore.passphraseShort', values: { minimum: '14' } };
const meta = keystore.validateKeystoreEnvelope(KEYSTORE_V1).meta;

const scalar = (byte: number): ReturnType<typeof secretScalarFromBytes> => {
  const b = new Uint8Array(32);
  b[31] = byte;
  return secretScalarFromBytes(b);
};

describe('R2-3: NFKC expansion must not satisfy the passphrase minimum', () => {
  it('precondition: U+FDFA is one typed code point that NFKC expands past the 14-character minimum', () => {
    expect(Array.from(ONE_CHAR)).toHaveLength(1);
    expect(Array.from(ONE_CHAR.normalize('NFKC')).length).toBeGreaterThanOrEqual(14);
  });

  it('passphraseProblemMessage rejects a one-character typed passphrase and the ligature plus one ASCII character', () => {
    expect(keystore.passphraseProblemMessage(ONE_CHAR)).toEqual(short);
    expect(keystore.passphraseProblemMessage(`${ONE_CHAR}!`)?.key).toBe('error.keystore.passphraseShort');
  });

  it('passphraseStrength does not rate a one-character typed passphrase as acceptable', () => {
    expect(keystore.passphraseStrength(ONE_CHAR)).toEqual({ score: 0, label: 'too short', bits: 0 });
  });

  it('expanding characters typed 4 or 5 times do not pass the 14-character minimum', () => {
    expect(keystore.passphraseProblemMessage('㌀㌁㌂㌃')).toEqual(short);
    expect(keystore.passphraseProblemMessage('⑴⑵⑶⑷⑸')).toEqual(short);
  });

  it('encryptKeystore refuses a one-character typed passphrase', async () => {
    const secrets = { spendingKey: new Uint8Array(32).fill(1), viewingKey: new Uint8Array(32).fill(2), signingKey: new Uint8Array(32).fill(3) };
    await expect(keystore.encryptKeystore(secrets, meta, ONE_CHAR, { N: 1 << 14 }))
      .rejects.toMatchObject({ code: short.key, translation: short });
  });

  it('encryptMasterBackup (master spending + viewing keys) refuses a one-character typed passphrase', async () => {
    const keys = { spendingSecret: scalar(1), viewingSecret: scalar(2) };
    try {
      await expect(stealth.encryptMasterBackup(keys, { passphrase: ONE_CHAR, exportedAt: new Date('2026-01-01T00:00:00Z'), N: 1 << 14 }))
        .rejects.toMatchObject({ code: short.key, translation: short });
    } finally {
      zeroize(keys.spendingSecret, keys.viewingSecret);
    }
  });

  it('normalizeNewPassword refuses a one-character typed password', () => {
    expect(() => normalizeNewPassword(ONE_CHAR)).toThrow(expect.objectContaining({ code: 'WEAK_PASSWORD' }));
    expect(normalizePasswordForUnlock(ONE_CHAR)).toBe(ONE_CHAR.normalize('NFKC'));
  });

  it('counts supplementary code points once and checks both sides of the 10 and 14 character boundaries', () => {
    const entered = (count: number): string => ONE_CHAR + '🌱'.repeat(count - 1);
    expect(() => normalizeNewPassword(entered(9))).toThrow(expect.objectContaining({ code: 'WEAK_PASSWORD' }));
    expect(normalizeNewPassword(entered(10))).toBe(entered(10).normalize('NFKC'));
    expect(() => normalizeNewPassword('a\u0301'.repeat(5))).toThrow(expect.objectContaining({ code: 'WEAK_PASSWORD' }));
    expect(keystore.passphraseProblemMessage(entered(13))).toEqual(short);
    expect(keystore.passphraseStrength(entered(14)).label).toBe('weak');
    expect(keystore.passphraseProblemMessage(entered(14))?.key).toBe('error.keystore.passphraseWeak');
  });

  it('restores a v1 keystore using a short original spelling that expands to the saved form', async () => {
    const keys = {
      spendingKey: hexToBytes(SCHEME1_001.spending),
      viewingKey: hexToBytes(SCHEME1_001.viewing),
      signingKey: hexToBytes(SCHEME1_001.signing),
    };
    let restored: KeystoreSecrets | undefined;
    try {
      // Reproduce the legacy file with the equivalent, already normalized passphrase.
      const text = await keystore.encryptKeystore(keys, meta, ONE_CHAR.normalize('NFKC'), { N: 1 << 14 });
      restored = await keystore.decryptKeystore(text, ONE_CHAR);
      expect(restored).toEqual(keys);
    } finally {
      zeroize(keys.spendingKey, keys.viewingKey, keys.signingKey);
      if (restored !== undefined) zeroize(restored.spendingKey, restored.viewingKey, restored.signingKey);
    }
  });

  it('does not credit NFKC expansion as strength, and counts composition down to the NFKC length', () => {
    // 14 typed ligatures: long enough, but the strength credit must scale to what was typed.
    expect(keystore.passphraseProblemMessage('\uFDFA'.repeat(14))?.key).toBe('error.keystore.passphraseWeak');
    expect(keystore.passphraseStrength('\u2474\u2475\u2476\u2477\u2478\u2479\u247A\u247B\u247C\u247D\u247E\u247F\u2480\u2481').score).toBeLessThan(2);
    // 14 raw code points (a + combining acute) compose to 7 under NFKC: too short.
    expect(Array.from('a\u0301'.repeat(7))).toHaveLength(14);
    expect(keystore.passphraseProblemMessage('a\u0301'.repeat(7))?.key).toBe('error.keystore.passphraseShort');
  });

  it('accepts a long passphrase built from expanding characters and keeps NFKC derivation form', () => {
    const typed = ONE_CHAR + ' correct horse battery staple';
    expect(keystore.passphraseProblemMessage(typed)).toBeUndefined();
    expect(normalizeNewPassword('fullwidthＡＢＣ pass')).toBe('fullwidthABC pass');
  });

  it('never lets fewer typed code points than the minimum pass, for any mix of expanding and plain characters', () => {
    const expanding = fc.constantFrom(ONE_CHAR, '㌀', '㌁', '⑴', '⑵', 'ﬁ', '㎡');
    const plain = fc.constantFrom('a', 'Z', '7', '!', ' ', 'q', 'x');
    fc.assert(fc.property(fc.array(fc.oneof(expanding, plain), { minLength: 1, maxLength: 13 }), (parts) => {
      const typed = parts.join('');
      expect(Array.from(typed).length).toBeLessThan(14);
      expect(keystore.passphraseProblemMessage(typed)?.key).toBe('error.keystore.passphraseShort');
      expect(keystore.passphraseStrength(typed).score).toBe(0);
      if (Array.from(typed).length < 10) expect(() => normalizeNewPassword(typed)).toThrow();
    }), { numRuns: 400, seed: SEED });
  });
});
