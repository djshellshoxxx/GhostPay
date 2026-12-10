/** Test fixtures for the activity layer (never bundled; excluded from coverage by the `.testutil.ts` pattern). */
import type { ReconciliationRecord } from '@ghostpay/ux-vault/portable';
import type { AttemptResolution } from '../attemptStatus';
import type { ActivityRow } from './types';
import type { WalletAttempt } from '../duplicateAttemptJournal';
import { createMapContext, type MapContext, type MapContextOptions } from './map';

export const SELLER = 'ab'.repeat(32);
export const ACCOUNT = `0x${'cd'.repeat(20)}`;
export const SEPOLIA = 11155111;
export const BASE_SEPOLIA = 84532;
export const SEPOLIA_USDC = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
export const TX = `0x${'11'.repeat(32)}`;
export const BLOCK_HASH = `0x${'22'.repeat(32)}`;
export const DIGEST = `0x${'33'.repeat(32)}`;
export const STEALTH = `0x${'44'.repeat(20)}`;
export const MAX_UINT256 = (1n << 256n) - 1n;

/** Deterministic PRNG (mulberry32). Not for cryptography; Math.random is banned by lint. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function recordId(r: Pick<ReconciliationRecord, 'sellerKeyId' | 'chainId' | 'transactionHash' | 'stealthAddress' | 'blockHash' | 'logIndex'>): string {
  return `${r.sellerKeyId}:${String(r.chainId)}:${r.transactionHash}:${r.stealthAddress}:${r.blockHash}:${String(r.logIndex)}`;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** A record that passes the ux-vault validator; `overrides` replaces fields and the id is recomputed. */
export function validRecord(overrides: Partial<Mutable<ReconciliationRecord>> = {}): ReconciliationRecord {
  const base: Mutable<ReconciliationRecord> = {
    version: 1, id: '', sellerKeyId: SELLER, chainId: SEPOLIA, transactionHash: TX, blockNumber: '1234', blockHash: BLOCK_HASH,
    blockTimestamp: '1700000000', logIndex: 3, stealthAddress: STEALTH, asset: SEPOLIA_USDC, amountMinorUnits: '2500000',
    viewTagMatched: true, recordedAt: 1_700_000_100_000, evidenceStatus: 'verified-at-scan', evidenceSource: 'verified-router-scan',
    ...overrides,
  };
  if (overrides.id === undefined) base.id = recordId(base);
  return base;
}

export function validAttempt(overrides: Partial<Mutable<WalletAttempt>> = {}): WalletAttempt {
  return {
    id: '123e4567-e89b-12d3-a456-426614174000', key: `0x${'55'.repeat(32)}`, chainId: SEPOLIA, account: ACCOUNT, kind: 'payment',
    createdAt: 1_700_000_200_000, status: 'submitted', hash: TX, ...overrides,
  };
}

export function resolution(state: AttemptResolution['state'], extra: Record<string, unknown> = {}): AttemptResolution {
  const hash = BLOCK_HASH;
  switch (state) {
    case 'no-hash': return { state };
    case 'not-found': return { state, reorged: false, ...extra };
    case 'pending': return { state, reorged: false, nonce: 1, ...extra };
    case 'confirmed':
    case 'reverted': return { state, blockNumber: 1n, blockHash: hash, confirmations: 1n, nonce: 1, ...extra } as AttemptResolution;
    case 'mismatch': return { state, field: 'hash', ...extra };
    case 'replaced': return { state, hash, kind: 'same-call', outcome: { state: 'pending' }, ...extra } as AttemptResolution;
    case 'nonce-consumed': return { state, nonce: 1, accountNonce: 2n, ...extra };
    case 'rpc-error': return { state };
  }
}

/** A copy of `value` without `key` (for building legacy-shaped records). */
export function without<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const copy = { ...value };
  delete copy[key];
  return copy;
}

export function context(options: Partial<MapContextOptions> = {}): MapContext {
  const made = createMapContext({ scope: { sellerKeyId: SELLER, account: ACCOUNT, chainIds: [SEPOLIA, BASE_SEPOLIA, 999_999] }, ...options });
  if (!made.ok) throw new Error(`test context: ${made.reason}`);
  return made.ctx;
}

/** A fully populated presentation row for query and scope tests; `overrides` replaces any field. */
export function makeRow(overrides: Partial<Mutable<ActivityRow>> = {}): ActivityRow {
  return {
    id: 'in:row-1', sourceId: 'row-1', direction: 'incoming', kind: 'payment', chainId: SEPOLIA, assetKey: 'native',
    amount: { kind: 'unknown' }, fee: { kind: 'not-applicable' }, status: 'observed',
    statusSource: { kind: 'reconciliation-evidence', evidenceStatus: 'verified-at-scan', provenance: undefined, finalityAsserted: false },
    time: { kind: 'block', seconds: 1_700_000_000 }, txRef: TX, invoiceRef: undefined, ordinal: 0, privacyMode: 'stealth',
    verification: 'verified-at-scan', provenance: undefined, scopeKey: 'scope', ...overrides,
  };
}
