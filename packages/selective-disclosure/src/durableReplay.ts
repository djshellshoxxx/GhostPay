/**
 * Durable single-use `ReplayStore` over an injected atomic record store (DESIGN.md section 7, R1-07).
 *
 * Same port and same safety style as `DurableReceiptIssuanceRegistry`: the package never touches browser storage; the
 * app supplies an `AtomicRecordStore` backed by its encrypted vault storage. Rules:
 *
 * - `consumed` is reported only after a compare-and-swap succeeded AND a read-back returned that record (or one another
 *   tab extended to a longer bound), so a store that acknowledges a write it did not keep fails closed (`unavailable`).
 * - A record is `v1:<expiresAtSec>` (canonical decimal). Any record this code did not write (corrupt, non-canonical,
 *   unknown version) yields `unavailable` and is never replaced, because replacing it could re-allow a replay.
 * - A key is held until its retention bound. Only an entry whose bound has passed (`bound <= clock()`) is replaced.
 *   A later consume that asks for a longer bound extends the record; a shorter ask never shortens it. If the
 *   extension cannot be made durable the result is `unavailable`, not `already-consumed`.
 * - An interrupted write or lost acknowledgement reports `unavailable` (state unknown). The record may exist, so a
 *   retry of the same proof reports `already-consumed`: fail closed, the prover must use a fresh challenge.
 * - `clock` MUST return unix SECONDS. A clock that throws or is not a safe non-negative integer, or an
 *   `expiresAtSec` that is not a safe integer after the clock, yields `unavailable` and touches no storage.
 *
 * Storage keys are domain-separated SHA-256 hashes of (namespace, replay key); they are NOT secret and values reveal
 * only an expiry second. The app MUST keep both in encrypted vault storage. `namespace` is the account/vault scope,
 * fixed at construction and stable across backup, restore and reload: a new namespace starts empty and silently
 * forgets consumed keys. Expired records are reclaimed only when the same key is consumed again (the port cannot
 * enumerate), so storage grows by one small record per accepted proof; the app owns any vault-level sweep of
 * `DURABLE_REPLAY_KEY_PREFIX` entries whose bound passed. A store call that never settles leaves the consume pending
 * (the verifier's `replayTimeoutMs` turns that into `REPLAY_STORE_UNAVAILABLE`). Nothing is logged.
 */
import { utf8ToBytes } from '@noble/hashes/utils.js';
import type { AtomicRecordStore } from './durableRegistry.js';
import { taggedSha256, toHex } from './encoding.js';
import { SelectiveDisclosureError, type HexString, type ReplayStore } from './types.js';

export const DURABLE_REPLAY_KEY_PREFIX = 'ghostpay/sd/replay-store/v1/';
const KEY_TAG = 'GhostPay/sd/replay-store-key/v1\0';
const RECORD_PREFIX = 'v1:';
const RECORD_RE = /^v1:(0|[1-9][0-9]{0,15})$/;
const REPLAY_KEY_RE = /^0x[0-9a-f]{64}$/;
const MAX_NAMESPACE_LENGTH = 256;
const MAX_ATTEMPTS = 4;
const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

type Outcome = 'consumed' | 'already-consumed' | 'unavailable';

/** The stored retention bound, or null for any record this code did not write. */
function parseRecord(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const m = RECORD_RE.exec(value);
  if (m === null) return null;
  const bound = Number(m[1]);
  return Number.isSafeInteger(bound) ? bound : null;
}

export class DurableReplayStore implements ReplayStore {
  private readonly namespaceBytes: Uint8Array;
  private readonly store: AtomicRecordStore;
  private readonly clock: () => number;

  public constructor(store: AtomicRecordStore, namespace: string, clock: () => number) {
    if (
      typeof store !== 'object' ||
      store === null ||
      typeof store.get !== 'function' ||
      typeof store.compareAndSwap !== 'function' ||
      typeof clock !== 'function' ||
      typeof namespace !== 'string' ||
      namespace.length === 0 ||
      namespace.length > MAX_NAMESPACE_LENGTH ||
      LONE_SURROGATE_RE.test(namespace)
    ) {
      throw new SelectiveDisclosureError('BAD_INPUT');
    }
    this.store = store;
    this.clock = clock;
    this.namespaceBytes = utf8ToBytes(namespace);
  }

  /** Storage key for a replay key in this namespace. Exposed for tests of key hygiene. */
  public storageKey(key: HexString): string {
    const len = new Uint8Array([this.namespaceBytes.length >> 8, this.namespaceBytes.length & 0xff]);
    return DURABLE_REPLAY_KEY_PREFIX + toHex(taggedSha256(KEY_TAG, len, this.namespaceBytes, utf8ToBytes(key))).slice(2);
  }

  public async consume(key: HexString, expiresAtSec: number): Promise<Outcome> {
    if (typeof key !== 'string' || !REPLAY_KEY_RE.test(key)) return 'unavailable';
    let now: number;
    try {
      now = this.clock();
    } catch {
      return 'unavailable';
    }
    if (!Number.isSafeInteger(now) || now < 0) return 'unavailable';
    if (!Number.isSafeInteger(expiresAtSec) || expiresAtSec <= now) return 'unavailable';
    const want = RECORD_PREFIX + String(expiresAtSec);
    const storageKey = this.storageKey(key);
    try {
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
        const current = await this.store.get(storageKey);
        if (current === null) {
          if (await this.write(storageKey, null, want)) return 'consumed';
          continue; // another tab or an earlier interrupted attempt wrote first: re-read and decide
        }
        const bound = parseRecord(current);
        if (bound === null) return 'unavailable'; // never replace a record this code did not write
        if (bound <= now) {
          if (await this.write(storageKey, current, want)) return 'consumed'; // retention passed: reclaim
          continue;
        }
        if (bound >= expiresAtSec) return 'already-consumed';
        if (await this.write(storageKey, current, want)) return 'already-consumed'; // longer ask: extend, still held
      }
    } catch {
      return 'unavailable';
    }
    return 'unavailable';
  }

  /** CAS then read back. True only when the store durably holds exactly `next`; false when another writer won. */
  private async write(storageKey: string, expected: string | null, next: string): Promise<boolean> {
    const won = await this.store.compareAndSwap(storageKey, expected, next);
    if (typeof won !== 'boolean') throw new SelectiveDisclosureError('REGISTRY_UNAVAILABLE');
    if (!won) return false;
    // Exact read-back, or a record another tab has since extended to a longer bound (still durably held).
    const back = parseRecord(await this.store.get(storageKey));
    const wanted = parseRecord(next);
    if (back === null || wanted === null || back < wanted) throw new SelectiveDisclosureError('REGISTRY_UNAVAILABLE');
    return true;
  }
}
