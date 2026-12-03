/**
 * Export guard for S1 (shared-secret disclosure). Issuing a stealth receipt discloses S, which lets anyone
 * derive the per-payment stealth public key; exporting that stealth private key afterwards would then hand
 * the receipt holder spend authority over the same address. DESIGN.md section 8 (L2) is normative.
 */
import { parseHex } from './encoding.js';
import { SelectiveDisclosureError, type HexString } from './types.js';

export interface ReceiptIssuanceRegistry {
  /** Records that a receipt was issued for this stealth address. Must be durable before resolving. */
  recordIssued(stealthAddress: HexString, chainId: number): Promise<void>;
  hasIssued(stealthAddress: HexString, chainId: number): Promise<boolean>;
}

const DEFAULT_CAPACITY = 10_000;
const MAX_CAPACITY = 1_000_000;

function checkKey(stealthAddress: unknown, chainId: unknown): string {
  if (
    parseHex(stealthAddress, 20) === undefined ||
    typeof chainId !== 'number' ||
    !Number.isSafeInteger(chainId) ||
    chainId < 1
  ) {
    throw new SelectiveDisclosureError('BAD_INPUT');
  }
  return `${chainId}:${stealthAddress as string}`;
}

/**
 * Bounded in-memory registry for tests and single-session use only; it is lost on reload. At capacity a new
 * address is refused with `REGISTRY_UNAVAILABLE` (fail closed: never evict, never forget).
 */
export class MemoryReceiptIssuanceRegistry implements ReceiptIssuanceRegistry {
  private readonly keys = new Set<string>();
  private readonly capacity: number;

  public constructor(capacity: number = DEFAULT_CAPACITY) {
    if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > MAX_CAPACITY) {
      throw new SelectiveDisclosureError('BAD_INPUT');
    }
    this.capacity = capacity;
  }

  public recordIssued(stealthAddress: HexString, chainId: number): Promise<void> {
    try {
      const k = checkKey(stealthAddress, chainId);
      if (!this.keys.has(k) && this.keys.size >= this.capacity) {
        throw new SelectiveDisclosureError('REGISTRY_UNAVAILABLE');
      }
      this.keys.add(k);
      return Promise.resolve();
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new SelectiveDisclosureError('REGISTRY_UNAVAILABLE'));
    }
  }

  public hasIssued(stealthAddress: HexString, chainId: number): Promise<boolean> {
    try {
      return Promise.resolve(this.keys.has(checkKey(stealthAddress, chainId)));
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new SelectiveDisclosureError('REGISTRY_UNAVAILABLE'));
    }
  }
}

/**
 * MUST be called by any export UX before exporting a per-payment stealth private key.
 *
 * @throws SelectiveDisclosureError EXPORT_BLOCKED if a receipt was issued for the address;
 *   REGISTRY_UNAVAILABLE if the registry throws or answers anything but a boolean (fail closed);
 *   BAD_INPUT for a malformed address or chain id.
 */
export async function assertStealthKeyExportAllowed(
  registry: ReceiptIssuanceRegistry,
  target: { readonly stealthAddress: HexString; readonly chainId: number },
): Promise<void> {
  checkKey(target?.stealthAddress, target?.chainId);
  let issued: unknown;
  try {
    issued = await registry.hasIssued(target.stealthAddress, target.chainId);
  } catch {
    throw new SelectiveDisclosureError('REGISTRY_UNAVAILABLE');
  }
  if (issued === true) throw new SelectiveDisclosureError('EXPORT_BLOCKED');
  if (issued !== false) throw new SelectiveDisclosureError('REGISTRY_UNAVAILABLE');
}
