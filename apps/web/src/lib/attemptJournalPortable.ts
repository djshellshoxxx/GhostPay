import { scryptAsync } from '@noble/hashes/scrypt.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { UserFacingError } from './errors';
import { passphraseProblemMessage } from './keystore';

// Fixed v1 format. The authenticated domain fixes scrypt cost and cipher, never file-controlled.
// Lowercase hex encodes 16 salt bytes, 12 IV bytes, then ciphertext with its 16-byte tag.
const DOMAIN = 'GhostPay.wallet-attempts.v1.scrypt-131072-8-1.aes-256-gcm.';
// The sweep record file uses the same envelope under its own domain, so neither file opens as the other.
export const SWEEP_JOURNAL_DOMAIN = 'GhostPay.sweep-attempts.v1.scrypt-131072-8-1.aes-256-gcm.';
type JournalDomain = typeof DOMAIN | typeof SWEEP_JOURNAL_DOMAIN;
const OVERHEAD = 16 + 12 + 16;
export const journalFileSizeLimit = (plainBytes: number, domain: JournalDomain = DOMAIN): number =>
  domain.length + 2 * (plainBytes + OVERHEAD);

async function journalKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const bytes = utf8ToBytes(passphrase.normalize('NFKC'));
  let raw: Uint8Array | undefined;
  try {
    raw = await scryptAsync(bytes, salt, { N: 131072, r: 8, p: 1, dkLen: 32, maxmem: 2 ** 29 });
    return await crypto.subtle.importKey('raw', raw as Uint8Array<ArrayBuffer>, 'AES-GCM', false, ['encrypt', 'decrypt']);
  } finally {
    bytes.fill(0);
    raw?.fill(0);
  }
}

/** Derive before taking the snapshot so no journal lock is held during the KDF. */
export async function sealJournal(passphrase: string, snapshot: () => Promise<string>, domain: JournalDomain = DOMAIN): Promise<string> {
  const problem = passphraseProblemMessage(passphrase);
  if (problem !== undefined) throw new UserFacingError(problem);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await journalKey(passphrase, salt);
  const plain = utf8ToBytes(await snapshot());
  try {
    const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8ToBytes(domain) }, key, plain);
    return domain + bytesToHex(salt) + bytesToHex(iv) + bytesToHex(new Uint8Array(encrypted));
  } finally { plain.fill(0); }
}

/** Structural inspection only. Authentication and record validation still require the actual restore. */
export function inspectJournalBackup(file: string, maxBytes: number, domain: JournalDomain = DOMAIN): void {
  if (typeof file !== 'string' || file.length > journalFileSizeLimit(maxBytes, domain) || !file.startsWith(domain)) {
    throw new Error('Invalid journal backup');
  }
  const body = file.slice(domain.length);
  if (body.length <= 2 * OVERHEAD || body.length % 2 !== 0 || /[^0-9a-f]/.test(body)) throw new Error('Invalid journal backup');
}

export async function openJournalBackup(file: string, passphrase: string, maxBytes: number, domain: JournalDomain = DOMAIN): Promise<string> {
  inspectJournalBackup(file, maxBytes, domain);
  const bytes = new Uint8Array(hexToBytes(file.slice(domain.length)));
  const key = await journalKey(passphrase, bytes.subarray(0, 16));
  const plain = new Uint8Array(await crypto.subtle.decrypt({
    name: 'AES-GCM', iv: bytes.subarray(16, 28), additionalData: utf8ToBytes(domain),
  }, key, bytes.subarray(28)));
  try { return new TextDecoder('utf-8', { fatal: true }).decode(plain); }
  finally { plain.fill(0); }
}
