import { hexToBytes } from '@noble/hashes/utils.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { addressOf } from '../encoding.js';
import { SecretBox } from '@ghostpay/secret-box';
import { MemoryReplayStore } from '../replay.js';
import type { HexString, ReplayPolicy, StatementContext, VerificationContext } from '../types.js';

export const PK = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318' as const;
export const SECRET = hexToBytes(PK.slice(2));
export const SECRET_BOX: SecretBox = SecretBox.copyOf(SECRET, { label: 'test-key', wipeSource: false });
export const ADDRESS: HexString = addressOf(secp256k1.Point.fromBytes(secp256k1.getPublicKey(SECRET, true)));
export const CHALLENGE: HexString = `0x${'ab'.repeat(32)}`;
export const AUDIENCE = 'verifier.example';
export const NOW = 1_800_000_000;

export function context(over: Partial<StatementContext> = {}): StatementContext {
  return { audience: AUDIENCE, challenge: CHALLENGE, issuedAt: NOW - 10, expiresAt: NOW + 600, ...over };
}

export function newStore(now: number = NOW, max?: number): MemoryReplayStore {
  return new MemoryReplayStore(() => now, max);
}

export function verifyCtx(over: Record<string, unknown> = {}, replay?: ReplayPolicy): VerificationContext {
  return {
    statement: 'ghostpay.sd.key-possession',
    audience: AUDIENCE,
    challenge: CHALLENGE,
    challengeIssuedAtSec: NOW - 60,
    nowSec: NOW,
    maxAgeSec: 3600,
    replay: replay ?? { policy: 'reusable-evidence' },
    expectations: {},
    ...over,
  };
}
