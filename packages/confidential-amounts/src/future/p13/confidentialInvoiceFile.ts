/** Internal encrypted request transport for parties with a separately established transport key. */
import { canonicalize, MAX_DECODED_BYTES, parseStrictJson } from '@ghostpay/invoice-schema';
import { createAesGcmSealer } from './cipher.js';
import { check, fail } from './errors.js';
import { copyUint8 } from './settlement/bytes.js';
import { verifyConfidentialRequest, type ConfidentialRequest } from './terms.js';

const encoder = new TextEncoder();
const header = encoder.encode('GhostPay/confidential-request/v1\n');
// The existing sealer prepends a 12-byte IV and appends a 16-byte AES-GCM tag.
const overhead = header.byteLength + 12 + 16;
export const MAX_CONFIDENTIAL_REQUEST_FILE_BYTES = MAX_DECODED_BYTES;
const maxPlaintext = MAX_CONFIDENTIAL_REQUEST_FILE_BYTES - overhead;

export interface ConfidentialRequestFileCodec {
  seal(request: ConfidentialRequest): Promise<Uint8Array>;
  open(bytes: Uint8Array): Promise<ConfidentialRequest>;
}

/**
 * Seals the complete signed request. The fixed public version header is also the AES-GCM associated data.
 * Both endpoints need the same dedicated non-extractable AES-256-GCM key. Key exchange is external to this codec.
 */
export function createConfidentialRequestFileCodec(key: CryptoKey): ConfidentialRequestFileCodec {
  const sealer = createAesGcmSealer(key);
  return {
    async seal(request) {
      const text = canonicalize(verifyConfidentialRequest(request));
      check(text.length <= maxPlaintext, 'P13_RECORD_LIMIT', 'confidential request too large');
      const bytes = encoder.encode(text);
      try {
        check(bytes.byteLength <= maxPlaintext, 'P13_RECORD_LIMIT', 'confidential request too large');
        const sealed = await sealer.seal(header, bytes);
        const file = new Uint8Array(header.byteLength + sealed.byteLength);
        file.set(header);
        file.set(sealed, header.byteLength);
        return file;
      } finally {
        bytes.fill(0);
      }
    },
    async open(bytes) {
      const file = copyUint8(bytes, overhead + 1, MAX_CONFIDENTIAL_REQUEST_FILE_BYTES, 'P13_RECORD_LIMIT');
      check(header.every((b, i) => file[i] === b), 'P13_INVOICE_INCOMPATIBLE', 'unknown confidential request format');
      const plaintext = await sealer.open(header, file.subarray(header.byteLength));
      try {
        let parsed: unknown;
        try {
          const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(plaintext);
          parsed = parseStrictJson(text);
        } catch {
          return fail('P13_INVOICE_INCOMPATIBLE', 'invalid confidential request data');
        }
        return verifyConfidentialRequest(parsed);
      } finally {
        plaintext.fill(0);
      }
    },
  };
}
