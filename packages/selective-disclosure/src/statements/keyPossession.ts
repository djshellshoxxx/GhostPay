/**
 * S3 `ghostpay.sd.key-possession` v1 (DESIGN.md section 3). Method: plain EIP-191 signature.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { withScope, type SecretBox } from '@ghostpay/secret-box';
import {
  addressOf,
  eip191Digest,
  hasExactKeys,
  isPlainObject,
  parseContext,
  parseHex,
  personalMessage,
  recoverEip191Address,
  signEip191,
} from '../encoding.js';
import { serializeEnvelope } from '../envelope.js';
import { assertNoSecrets, useSecret } from '../secrets.js';
import { SelectiveDisclosureError } from '../types.js';
import type {
  HexString,
  KeyPossessionExpectations,
  StatementCheck,
  StatementContext,
  StatementModule,
} from '../types.js';

const ID = 'ghostpay.sd.key-possession' as const;
const VERSION = 1;
const METHOD = 'signature' as const;

const fail = (reason: 'BODY_SCHEMA' | 'SIGNATURE_INVALID' | 'PIN_MISMATCH' | 'BAD_CONTEXT'): StatementCheck => ({
  ok: false,
  status: 'invalid',
  reason,
});

function payloadDigest(address: HexString, context: StatementContext): Uint8Array {
  return eip191Digest(personalMessage(ID, VERSION, { statement: ID, version: VERSION, address, context }));
}

/** Expectations: plain object, only optional `address` (canonical lowercase 20-byte hex). */
function validExpectations(e: unknown): e is KeyPossessionExpectations {
  if (!isPlainObject(e)) return false;
  const keys = Object.keys(e);
  if (keys.some((k) => k !== 'address')) return false;
  return e['address'] === undefined ? !keys.includes('address') : parseHex(e['address'], 20) !== undefined;
}

export const keyPossessionStatement: StatementModule<typeof ID> = {
  id: ID,
  version: VERSION,
  method: METHOD,
  maxEnvelopeChars: 8192,
  notEstablished: ['real-world-identity', 'exclusive-key-control', 'current-key-control', 'balance', 'payment-authority', 'verifier-origin-binding'],
  validateExpectations: validExpectations,
  check(body: unknown, expectations: KeyPossessionExpectations): StatementCheck {
    if (!validExpectations(expectations)) return fail('BAD_CONTEXT');
    if (!hasExactKeys(body, ['address', 'context', 'signature'])) return fail('BODY_SCHEMA');
    const addressBytes = parseHex(body['address'], 20);
    const sig = parseHex(body['signature'], 65);
    const context = parseContext(body['context']);
    if (addressBytes === undefined || sig === undefined || context === undefined) return fail('BODY_SCHEMA');
    const address = body['address'] as HexString;
    const recovered = recoverEip191Address(payloadDigest(address, context), sig);
    if (recovered !== address) return fail('SIGNATURE_INVALID');
    const pinned = expectations.address;
    if (pinned !== undefined && pinned !== address) return fail('PIN_MISMATCH');
    return {
      ok: true,
      context,
      established: ['key-possession-at-issuance', 'audience-challenge-binding'],
      disclosed: { statement: ID, address },
    };
  },
};

/**
 * Issuer side: signs audience/challenge with `secret` (a `SecretBox` holding a 32-byte secp256k1 key).
 * The box is only read inside `use()` and is not consumed. Returns envelope text.
 */
export function createKeyPossession(secret: SecretBox, context: StatementContext): string {
  return useSecret(secret, (bytes) => {
    if (bytes.length !== 32 || !secp256k1.utils.isValidSecretKey(bytes)) {
      throw new SelectiveDisclosureError('BAD_SECRET');
    }
    const ctx = parseContext(context);
    if (ctx === undefined) throw new SelectiveDisclosureError('BAD_INPUT');
    const address = addressOf(secp256k1.Point.fromBytes(secp256k1.getPublicKey(bytes, true)));
    return withScope((scope) => {
      const sig = scope.track(signEip191(payloadDigest(address, ctx), bytes));
      const body = { address, context: ctx, signature: `0x${bytesToHex(sig)}` };
      assertNoSecrets(body);
      return serializeEnvelope(ID, VERSION, METHOD, body);
    });
  });
}
