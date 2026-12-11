import { parseStrictJson } from '@ghostpay/invoice-schema';

const MAX_RESPONSE_BYTES = 64 * 1024;
const TRANSACTION_HASH = /^0x[0-9a-fA-F]{64}$/;

export type SubmissionResponse = Uint8Array | 'cancelled' | 'unavailable' | 'timeout';
export type SubmissionOutcome = 'acknowledged' | 'unknown';

/**
 * Inspect a response to one already-attempted submission. An acknowledgement is the
 * provider echoing the expected reference. Neither outcome authorizes retry or
 * establishes inclusion, finality, revocation or recovery.
 */
export function classifySubmissionOutcome(
  requestId: number,
  expectedTransactionHash: string,
  response: SubmissionResponse,
): SubmissionOutcome {
  if (!Number.isSafeInteger(requestId) || requestId < 0 || Object.is(requestId, -0)) return 'unknown';
  if (typeof expectedTransactionHash !== 'string' || !TRANSACTION_HASH.test(expectedTransactionHash)) return 'unknown';
  if (!ArrayBuffer.isView(response)) return 'unknown';

  try {
    const length = response.byteLength;
    if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_RESPONSE_BYTES) return 'unknown';
    // Freeze the byte range before decoding, including for a length-tracking view of a growable buffer.
    const bytes = new Uint8Array(response.buffer, response.byteOffset, length);
    // Preserve a leading BOM so the strict JSON parser can reject it as non-JSON whitespace.
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const reply = parseStrictJson(text);
    if (typeof reply !== 'object' || reply === null || Array.isArray(reply)) return 'unknown';
    if (Object.keys(reply).length !== 3 || reply['jsonrpc'] !== '2.0' || reply['id'] !== requestId) return 'unknown';
    const hash = reply['result'];
    if (typeof hash !== 'string' || !TRANSACTION_HASH.test(hash)) return 'unknown';
    return hash.toLowerCase() === expectedTransactionHash.toLowerCase() ? 'acknowledged' : 'unknown';
  } catch {
    return 'unknown';
  }
}
