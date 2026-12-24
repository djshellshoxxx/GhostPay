import type { Address, Hex } from '@ghostpay/chain-adapters';
import { keccak256, toBytes } from 'viem/utils';
import { subscribeAppLock } from './appLock';
import { subscribeSession } from './session';

/** Bounded in-memory capacity to prevent unbounded growth across long sessions. */
export const MAX_GENERATIONS = 64;

const WORD_HEX_RE = /^0x[0-9a-fA-F]{64}$/;
const DIGEST_HEX_RE = /^(?:0x)?[0-9a-fA-F]{64}$/;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

const generations = new Map<string, Hex>();
let listenersAttached = false;

function ensureListeners(): void {
  if (listenersAttached) return;
  listenersAttached = true;
  subscribeAppLock(() => {
    generations.clear();
  });
  subscribeSession(() => {
    generations.clear();
  });
}

ensureListeners();

export function normalizeHexWord(value: string, label = 'hex word'): Hex {
  if (!WORD_HEX_RE.test(value)) {
    throw new TypeError(`Invalid ${label}: expected 32-byte hex.`);
  }
  return value.toLowerCase() as Hex;
}

export function approvalGenerationKey(
  chainId: number,
  account: Address,
  invoiceDigestHex: string,
  token: Address,
  spender: Address,
): string {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new TypeError('Invalid chainId for approval generation key.');
  }
  if (!ADDRESS_RE.test(account) || !ADDRESS_RE.test(token) || !ADDRESS_RE.test(spender)) {
    throw new TypeError('Invalid address for approval generation key.');
  }
  if (!DIGEST_HEX_RE.test(invoiceDigestHex)) {
    throw new TypeError('Invalid invoice digest: expected 32-byte hex.');
  }
  const digest = invoiceDigestHex.replace(/^0x/i, '').toLowerCase();
  const canonical = `${chainId}:${account.toLowerCase()}:0x${digest}:${token.toLowerCase()}:${spender.toLowerCase()}`;
  return keccak256(toBytes(canonical));
}

/**
 * Records a verified 32-byte revoke transaction hash for the current checkout scope.
 * Never persisted to Web Storage; cleared automatically on app lock or session changes.
 */
export function recordApprovalGeneration(key: string, revokeHash: Hex): Hex {
  ensureListeners();
  const normalizedHash = normalizeHexWord(revokeHash, 'revoke hash');
  if (generations.has(key)) {
    generations.delete(key);
  } else if (generations.size >= MAX_GENERATIONS) {
    const oldest = generations.keys().next().value;
    if (oldest !== undefined) generations.delete(oldest);
  }
  generations.set(key, normalizedHash);
  return normalizedHash;
}

export function readApprovalGeneration(key: string): Hex | undefined {
  ensureListeners();
  const hit = generations.get(key);
  if (hit === undefined) return undefined;
  generations.delete(key);
  generations.set(key, hit);
  return hit;
}

export function clearApprovalGeneration(key: string): void {
  generations.delete(key);
}

export function clearAllApprovalGenerations(): void {
  generations.clear();
}

export function approvalGenerationCount(): number {
  return generations.size;
}
