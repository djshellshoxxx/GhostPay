/**
 * Export guard for S1 (shared-secret disclosure), DESIGN.md section 7 (L2), normative.
 *
 * A stealth receipt discloses S, so its holder knows h = H(S). Whoever also learns that payment's stealth key
 * q = p_spend + h recovers p_spend. q controls the same address on every EVM chain, so the guard is keyed on the
 * stealth address alone, never per chain. Receipt issuance and key export are mutually exclusive per address and the
 * registry decides that atomically: whichever is marked first wins and the other is refused, in either order.
 *
 * Scope: this only stops a receipt-derived h from meeting an exported q. The payer (who chose the ephemeral key) and
 * any holder of the viewing key already know h, so exporting a per-payment key remains a spend-key exposure toward
 * them whether or not a receipt exists.
 */
import { SelectiveDisclosureError, type HexString } from './types.js';

export type IssueMark = 'recorded' | 'already-exported';
export type ExportMark = 'recorded' | 'already-issued';

/**
 * App-supplied durable registry. For one address, `markIssued` and `markExported` MUST be atomic with respect to each
 * other (for example one IndexedDB readwrite transaction per call) and durable before resolving. Each is idempotent
 * for its own kind. Addresses arrive lowercase.
 */
export interface ReceiptIssuanceRegistry {
  /** Marks that a receipt is issued, unless the key was already exported. */
  markIssued(stealthAddress: HexString): Promise<IssueMark>;
  /** Marks that the stealth key is exported, unless a receipt was already issued. */
  markExported(stealthAddress: HexString): Promise<ExportMark>;
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const DEFAULT_CAPACITY = 10_000;
const MAX_CAPACITY = 1_000_000;

/** Accepts lowercase or checksummed hex and returns the lowercase form; anything else is BAD_INPUT. */
export function normalizeStealthAddress(stealthAddress: unknown): HexString {
  if (typeof stealthAddress !== 'string' || !ADDRESS_RE.test(stealthAddress)) {
    throw new SelectiveDisclosureError('BAD_INPUT');
  }
  return stealthAddress.toLowerCase() as HexString;
}

type Kind = 'issued' | 'exported';

/**
 * NOT DURABLE: bounded in-memory registry for tests and benchmarks only. Its marks are lost on reload, so it does not
 * meet the durability requirement of a real export path; app code must supply its own registry. Single-threaded JS makes each call atomic. At capacity a new address
 * is refused with REGISTRY_UNAVAILABLE (fail closed: never evict, never forget).
 */
export class EphemeralTestReceiptIssuanceRegistry implements ReceiptIssuanceRegistry {
  private readonly marks = new Map<string, Kind>();
  private readonly capacity: number;

  public constructor(capacity: number = DEFAULT_CAPACITY) {
    if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > MAX_CAPACITY) {
      throw new SelectiveDisclosureError('BAD_INPUT');
    }
    this.capacity = capacity;
  }

  public markIssued(stealthAddress: HexString): Promise<IssueMark> {
    return this.mark(stealthAddress, 'issued').then((ok) => (ok ? 'recorded' : 'already-exported'));
  }

  public markExported(stealthAddress: HexString): Promise<ExportMark> {
    return this.mark(stealthAddress, 'exported').then((ok) => (ok ? 'recorded' : 'already-issued'));
  }

  /** Resolves true when the address now carries `kind`, false when it already carries the other kind. */
  private mark(stealthAddress: HexString, kind: Kind): Promise<boolean> {
    try {
      const key = normalizeStealthAddress(stealthAddress);
      const current = this.marks.get(key);
      if (current !== undefined) return Promise.resolve(current === kind);
      if (this.marks.size >= this.capacity) throw new SelectiveDisclosureError('REGISTRY_UNAVAILABLE');
      this.marks.set(key, kind);
      return Promise.resolve(true);
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new SelectiveDisclosureError('REGISTRY_UNAVAILABLE'));
    }
  }
}

/**
 * MUST be called by any export UX before exporting, revealing or sweeping-by-key a per-payment stealth private key.
 * It atomically reserves the export, after which `createStealthReceipt` refuses that address on every chain.
 *
 * @throws SelectiveDisclosureError EXPORT_BLOCKED if a receipt was already issued for the address;
 *   REGISTRY_UNAVAILABLE if the registry throws or answers anything else (fail closed);
 *   BAD_INPUT for a malformed target (checked before the registry is consulted).
 */
export async function reserveStealthKeyExport(
  registry: ReceiptIssuanceRegistry,
  target: { readonly stealthAddress: HexString },
): Promise<void> {
  let address: HexString;
  try {
    address = normalizeStealthAddress((target as { stealthAddress?: unknown } | null | undefined)?.stealthAddress);
  } catch {
    throw new SelectiveDisclosureError('BAD_INPUT');
  }
  let mark: unknown;
  try {
    mark = await registry.markExported(address);
  } catch {
    throw new SelectiveDisclosureError('REGISTRY_UNAVAILABLE');
  }
  if (mark === 'already-issued') throw new SelectiveDisclosureError('EXPORT_BLOCKED');
  if (mark !== 'recorded') throw new SelectiveDisclosureError('REGISTRY_UNAVAILABLE');
}
