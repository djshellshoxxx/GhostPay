/**
 * Durable `ReceiptIssuanceRegistry` over an injected atomic record store (DESIGN.md section 7, L2).
 *
 * The package never touches browser storage itself. The app supplies an `AtomicRecordStore` backed by its encrypted
 * vault storage (for example the IndexedDB compare-and-swap adapter). Safety rests on three rules:
 *
 * - A mark is reported `recorded` only after a compare-and-swap succeeded AND a read-back returned the exact record,
 *   so a store that acknowledges a write it did not keep fails closed.
 * - A lost acknowledgement or interrupted write is safe to retry: re-marking the same kind finds its own record and
 *   resolves `recorded`; the opposite kind finds it and is refused. Nothing is ever overwritten.
 * - Any record this code did not write (corrupt, wrong type, unknown schema version) is `REGISTRY_UNAVAILABLE`.
 *   It is never replaced, because replacing it could re-allow the opposite disclosure.
 *
 * Storage keys are domain-separated SHA-256 hashes of (namespace, stealth address). They are NOT secret: the tag is
 * public and a guessable namespace lets anyone who can read the key space test candidate addresses for membership, and
 * the value label reveals issued vs exported. The app MUST keep keys and values in encrypted vault storage. Nothing is
 * logged. `namespace` is the account/vault scope and is fixed at construction. It MUST be stable across backup, restore
 * and reload (derive it from the seed identity, not a random per-device id): marks are per namespace, so a new
 * namespace starts empty and silently resets the issued/exported exclusion. A store call that never settles leaves the
 * mark pending (fail closed for the caller); the app owns any timeout.
 */
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { taggedSha256, toHex } from './encoding.js';
import {
  normalizeStealthAddress,
  type ExportMark,
  type IssueMark,
  type ReceiptIssuanceRegistry,
} from './exportGuard.js';
import { SelectiveDisclosureError, type HexString } from './types.js';

/**
 * Minimal atomic, durable record store. `compareAndSwap` MUST be one atomic transaction and durable before it resolves.
 * `get` MUST resolve `null` (not `undefined`) for an absent key; anything else non-matching fails closed.
 */
export interface AtomicRecordStore {
  get(key: string): Promise<string | null>;
  /** Sets `key` to `next` only when its current value equals `expected` (`null` = absent). Resolves true when it wrote. */
  compareAndSwap(key: string, expected: string | null, next: string): Promise<boolean>;
}

export const DURABLE_REGISTRY_KEY_PREFIX = 'ghostpay/sd/receipt-registry/v1/';
const KEY_TAG = 'GhostPay/sd/registry-key/v1\0';
const RECORD_ISSUED = 'v1:issued';
const RECORD_EXPORTED = 'v1:exported';
const MAX_NAMESPACE_LENGTH = 256;
const MAX_ATTEMPTS = 4;
const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

type Kind = 'issued' | 'exported';
const RECORD: Record<Kind, string> = { issued: RECORD_ISSUED, exported: RECORD_EXPORTED };

function unavailable(): SelectiveDisclosureError {
  return new SelectiveDisclosureError('REGISTRY_UNAVAILABLE');
}

export class DurableReceiptIssuanceRegistry implements ReceiptIssuanceRegistry {
  private readonly namespaceBytes: Uint8Array;
  private readonly store: AtomicRecordStore;

  public constructor(store: AtomicRecordStore, namespace: string) {
    if (
      typeof store !== 'object' ||
      store === null ||
      typeof store.get !== 'function' ||
      typeof store.compareAndSwap !== 'function' ||
      typeof namespace !== 'string' ||
      namespace.length === 0 ||
      namespace.length > MAX_NAMESPACE_LENGTH ||
      LONE_SURROGATE_RE.test(namespace)
    ) {
      throw new SelectiveDisclosureError('BAD_INPUT');
    }
    this.store = store;
    this.namespaceBytes = utf8ToBytes(namespace);
  }

  public async markIssued(stealthAddress: HexString): Promise<IssueMark> {
    return (await this.mark(stealthAddress, 'issued')) ? 'recorded' : 'already-exported';
  }

  public async markExported(stealthAddress: HexString): Promise<ExportMark> {
    return (await this.mark(stealthAddress, 'exported')) ? 'recorded' : 'already-issued';
  }

  /** Storage key for an address in this namespace. Exposed for tests of key hygiene. */
  public storageKey(stealthAddress: HexString): string {
    const address = normalizeStealthAddress(stealthAddress);
    const len = new Uint8Array([this.namespaceBytes.length >> 8, this.namespaceBytes.length & 0xff]);
    return (
      DURABLE_REGISTRY_KEY_PREFIX +
      toHex(taggedSha256(KEY_TAG, len, this.namespaceBytes, utf8ToBytes(address))).slice(2)
    );
  }

  /** Resolves true when the address now durably carries `kind`; false when it durably carries the other kind. */
  private async mark(stealthAddress: HexString, kind: Kind): Promise<boolean> {
    const key = this.storageKey(stealthAddress);
    const want = RECORD[kind];
    const other = RECORD[kind === 'issued' ? 'exported' : 'issued'];
    try {
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
        const current = await this.store.get(key);
        if (current === want) return true;
        if (current === other) return false;
        if (current !== null) throw unavailable();
        const won = await this.store.compareAndSwap(key, null, want);
        if (typeof won !== 'boolean') throw unavailable();
        if (!won) continue; // another tab or an earlier interrupted attempt wrote first: re-read and decide
        if ((await this.store.get(key)) !== want) throw unavailable();
        return true;
      }
    } catch (e) {
      throw e instanceof SelectiveDisclosureError ? e : unavailable();
    }
    throw unavailable();
  }
}
