// Regression for bug-hunt R2-3: the backup-passphrase gate must count what the user typed, not the NFKC expansion.
// NFKC stays the derivation form so the same passphrase derives the same key on every platform.
import { secretScalarFromBytes } from '@ghostpay/core-crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { normalizeNewPassword } from './envelope.js';
import { createKeystoreApi, createStealthExportApi } from './portable.js';

// U+FDFA (one typed code point) expands to 18 code points under NFKC.
const ONE_CHAR = 'ﷺ';
const SEED = 20261203;
const keystore = createKeystoreApi();
const stealth = createStealthExportApi();

async function errorKey(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run();
    return undefined;
  } catch (e) {
    return (e as { key?: string; message?: string }).key ?? (e as Error).message;
  }
}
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
    expect(keystore.passphraseProblemMessage(ONE_CHAR)?.key).toBe('error.keystore.passphraseShort');
    expect(keystore.passphraseProblemMessage(`${ONE_CHAR}!`)?.key).toBe('error.keystore.passphraseShort');
  });

  it('passphraseStrength does not rate a one-character typed passphrase as acceptable', () => {
    expect(keystore.passphraseStrength(ONE_CHAR).score).toBeLessThan(2);
  });

  it('expanding characters typed 4 or 5 times do not pass the 14-character minimum', () => {
    expect(keystore.passphraseProblemMessage('㌀㌁㌂㌃')).toBeDefined();
    expect(keystore.passphraseProblemMessage('⑴⑵⑶⑷⑸')).toBeDefined();
  });

  it('encryptKeystore refuses a one-character typed passphrase', async () => {
    const secrets = { spendingKey: new Uint8Array(32).fill(1), viewingKey: new Uint8Array(32).fill(2), signingKey: new Uint8Array(32).fill(3) };
    const meta = { metaAddress: 'st:eth:0x00', signer: '0x0000000000000000000000000000000000000001' };
    expect(await errorKey(() => keystore.encryptKeystore(secrets, meta, ONE_CHAR, { N: 1 << 14 }))).toBe('error.keystore.passphraseShort');
  });

  it('encryptMasterBackup (master spending + viewing keys) refuses a one-character typed passphrase', async () => {
    const keys = { spendingSecret: scalar(1), viewingSecret: scalar(2) };
    expect(await errorKey(() => stealth.encryptMasterBackup(keys, { passphrase: ONE_CHAR, exportedAt: new Date('2026-01-01T00:00:00Z'), N: 1 << 14 })))
      .toBe('error.keystore.passphraseShort');
  });

  it('normalizeNewPassword refuses a one-character typed password', () => {
    expect(() => normalizeNewPassword(ONE_CHAR)).toThrow();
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
    const typed = 'ﷺ'.repeat(1) + ' correct horse battery staple';
    expect(keystore.passphraseProblemMessage(typed)).toBeUndefined();
    expect(normalizeNewPassword('fullwidthＡＢＣ pass')).toBe('fullwidthABC pass');
  });

  it('never lets fewer typed code points than the minimum pass, for any mix of expanding and plain characters', () => {
    const expanding = fc.constantFrom('ﷺ', '㌀', '㌁', '⑴', '⑵', 'ﬁ', '㎡');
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
