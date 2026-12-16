// TEST ORACLE ONLY. This is not a reader and is never shipped: it re-implements the published v1 container
// (apps/web/src/lib/attemptJournalPortable.ts) from its description using nothing but node:crypto, so the scenario
// suite can differentially check the real library and the built reader, and can state what the file format
// itself does and does not authenticate. It returns the decrypted JSON text to the test, never to a terminal.
import { createDecipheriv, scryptSync } from 'node:crypto';

export const JOURNAL_DOMAIN = 'GhostPay.wallet-attempts.v1.scrypt-131072-8-1.aes-256-gcm.';
const OVERHEAD = 16 + 12 + 16;

/** Resolves to the plaintext or rejects with Error('prefix' | 'shape' | 'authentication'). */
export async function oracleOpen(file, passphrase) {
  if (typeof file !== 'string' || !file.startsWith(JOURNAL_DOMAIN)) throw new Error('prefix');
  const body = file.slice(JOURNAL_DOMAIN.length);
  if (body.length <= 2 * OVERHEAD || body.length % 2 !== 0 || /[^0-9a-f]/.test(body)) throw new Error('shape');
  const bytes = Buffer.from(body, 'hex');
  const salt = bytes.subarray(0, 16);
  const iv = bytes.subarray(16, 28);
  const sealed = bytes.subarray(28);
  const key = scryptSync(Buffer.from(passphrase.normalize('NFKC'), 'utf8'), salt, 32, { N: 131072, r: 8, p: 1, maxmem: 2 ** 29 });
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(JOURNAL_DOMAIN, 'utf8'));
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    const plain = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
    return new TextDecoder('utf-8', { fatal: true }).decode(plain);
  } catch {
    throw new Error('authentication');
  } finally {
    key.fill(0);
  }
}
