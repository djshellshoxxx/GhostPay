import type { FailureCode } from './types';

/**
 * Classification of a journal backup file, from text alone and from what the cipher reports. No key derivation is spent
 * on a file that cannot be a v1 backup. The authenticated cipher cannot tell a wrong passphrase from a modified or cut
 * file, so those share one code and one message by design (a distinction would be an oracle for a tampering party).
 */
const FAMILY = /^GhostPay\.wallet-attempts\.(v[0-9]+)\./;
/** Salt, IV and tag bytes around the ciphertext, in hex characters (2 per byte). */
const MIN_BODY_CHARS = 2 * (16 + 12 + 16) + 2;
/** Larger than any backup the journal's own limits can produce (prefix plus 2 * (200,003 + 44) hex characters). */
const MAX_TEXT_CHARS = 400_300;
const BYTE_ORDER_MARK = 0xfeff;
/** Size limit for a chosen file, in bytes: the text bound plus room for a byte order mark and surrounding whitespace. */
export const MAX_BACKUP_FILE_BYTES = MAX_TEXT_CHARS + 1024;

export type Preflight = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly code: FailureCode };

export function preflightBackupText(input: unknown): Preflight {
  if (typeof input !== 'string') return { ok: false, code: 'not-a-journal' };
  const text = (input.charCodeAt(0) === BYTE_ORDER_MARK ? input.slice(1) : input).trim();
  if (text.length > MAX_TEXT_CHARS) return { ok: false, code: 'too-large' };
  const family = FAMILY.exec(text);
  if (family === null) return { ok: false, code: 'not-a-journal' };
  if (family[1] !== 'v1') return { ok: false, code: 'unsupported-version' };
  const body = text.slice(text.lastIndexOf('.') + 1);
  if (body.length < MIN_BODY_CHARS || body.length % 2 !== 0 || /[^0-9a-f]/.test(body)) return { ok: false, code: 'incomplete-or-damaged' };
  return { ok: true, text };
}

/** Maps an error from the journal's open/decrypt path to a code. Never reads or returns the error's message. */
export function classifyOpenError(error: unknown): FailureCode {
  if (typeof error === 'object' && error !== null && (error as { readonly name?: unknown }).name === 'OperationError') return 'wrong-passphrase-or-modified';
  if (error instanceof TypeError) return 'invalid-contents';
  // The journal's own format check passed this preflight, so what remains is a v1 variant (other KDF cost or cipher).
  if (error instanceof Error && error.message === 'Invalid journal backup') return 'unsupported-version';
  return 'unknown';
}
