import { createCipheriv, randomBytes, scryptSync } from 'node:crypto';

/**
 * Test helper: seals any keys and metadata into a v1 seller keystore that authenticates under `passphrase`.
 *
 * `encryptKeystore` refuses invalid keys and metadata that does not match them, so it cannot make the bad files that the
 * import tests need. This writes the file format with node:crypto instead, so the refusal under test is the reader's own.
 */
export function sealKeystore(
  keys: { readonly spendingKey: Uint8Array; readonly viewingKey: Uint8Array; readonly signingKey: Uint8Array },
  meta: { readonly metaAddress: string; readonly signer: string },
  passphrase: string,
): string {
  const [N, r, p] = [1 << 14, 8, 1];
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
  const cipher = createCipheriv('aes-256-gcm', scryptSync(passphrase.normalize('NFKC'), salt, 32, { N, r, p, maxmem: 2 ** 29 }), iv);
  cipher.setAAD(Buffer.from(['GhostPay.keystore.v1', meta.metaAddress, meta.signer, N, r, p].join('|'), 'utf8'));
  const body = JSON.stringify({ spendingKey: hex(keys.spendingKey), viewingKey: hex(keys.viewingKey), signingKey: hex(keys.signingKey) });
  const ciphertext = Buffer.concat([cipher.update(body, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify({
    v: 1,
    kdf: 'scrypt',
    kdfParams: { N, r, p, salt: hex(salt) },
    cipher: 'AES-256-GCM',
    iv: hex(iv),
    meta: { metaAddress: meta.metaAddress, signer: meta.signer },
    ciphertext: hex(ciphertext),
  }, null, 2);
}
