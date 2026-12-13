import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { signReceipt, type SignedReceipt } from '@ghostpay/invoice-schema';
import { createReconciliationApi, type ReconciliationVaultStore, type ReconciliationScope } from './reconciliation-portable.js';

/** Synthetic test data only: no real keys, funds or network. */
export const scope: ReconciliationScope = { sellerKeyId: 'a'.repeat(64), chainId: 84532 };
export const VIEWING_KEY_FILL = 7;
export const signingKey = new Uint8Array(32).fill(9);
export const api = createReconciliationApi();
export type Vault = InstanceType<typeof api.ReconciliationVault>;

export type StoreFailure = 'quota' | 'abort' | 'conflict' | 'throw-after-commit';

/**
 * In-memory compare-and-swap store mirroring the IndexedDB adapter contract: a rejected or aborted write leaves the
 * stored value unchanged; `true` means the value committed. Failures can be queued per write.
 */
export class MemoryCasStore implements ReconciliationVaultStore {
  public readonly data = new Map<string, string>();
  public writes = 0;
  public commits = 0;
  public readonly failures: StoreFailure[] = [];
  /** Runs before the swap; lets a test interleave another writer or flip a session guard. */
  public beforeSwap: (() => Promise<void> | void) | undefined;
  public read(key: string): Promise<string | null> {
    return Promise.resolve(this.data.get(key) ?? null);
  }
  public async compareAndSwap(key: string, expected: string | null, next: string, guard: () => void): Promise<boolean> {
    this.writes++;
    const hook = this.beforeSwap;
    this.beforeSwap = undefined;
    if (hook !== undefined) await hook();
    guard();
    const failure = this.failures.shift();
    if (failure === 'quota') throw Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
    if (failure === 'abort') throw new Error('transaction aborted');
    if (failure === 'conflict') return false;
    if ((this.data.get(key) ?? null) !== expected) return false;
    guard();
    this.data.set(key, next);
    this.commits++;
    // Commit succeeded but the completion was lost (tab killed after commit): the caller sees a failure.
    if (failure === 'throw-after-commit') throw new Error('connection lost after commit');
    return true;
  }
}

export async function openVault(
  store: ReconciliationVaultStore,
  options: { readonly guard?: () => void; readonly now?: () => number; readonly vaultScope?: ReconciliationScope; readonly keyFill?: number } = {},
): Promise<Vault> {
  const vault = new api.ReconciliationVault(store, options.vaultScope ?? scope, options.guard ?? (() => undefined), options.now ?? (() => 1_700_000_000_000));
  await vault.unlock(new Uint8Array(32).fill(options.keyFill ?? VIEWING_KEY_FILL));
  return vault;
}

export function hex64(n: number): string {
  return `0x${n.toString(16).padStart(64, '0')}`;
}

/** One synthetic payment: `payment` selects tx/stealth address, `issuedAt` varies the receipt for the same payment. */
export function receiptFor(
  payment: number,
  issuedAt = 1_700_000_000,
  changes: { readonly invoice?: number; readonly asset?: string; readonly chainId?: number; readonly key?: Uint8Array } = {},
): SignedReceipt {
  return signReceipt(
    {
      invoiceDigest: hex64(changes.invoice ?? 0xb0000 + payment),
      chainId: changes.chainId ?? scope.chainId,
      txHash: hex64(0x10000 + payment),
      stealthAddress: `0x${(0xd000 + payment).toString(16).padStart(40, '0')}`,
      asset: changes.asset ?? 'native',
      amountMinorUnits: String(1_000 + payment),
      issuedAt,
    },
    changes.key ?? signingKey,
  );
}

/** A second synthetic signer, standing in for a key that is not this seller's. */
export const foreignSigningKey = new Uint8Array(32).fill(11);

/** secp256k1 group order (SEC 2). */
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/** The high-s twin of a valid low-s signature: same signer and digest, different bytes. */
export function malleated(receipt: SignedReceipt): SignedReceipt {
  const r = receipt.signature.slice(0, 64);
  const s = BigInt(`0x${receipt.signature.slice(64)}`);
  const highS = (SECP256K1_N - s).toString(16).padStart(64, '0');
  return { ...receipt, signature: `${r}${highS}` };
}

export function emptyDocument(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { version: 3, records: [], invalidatedFrom: null, invalidatedAt: null, tombstones: [], saturated: false, invoices: [], receipts: [], ...overrides };
}

/** Encrypts an arbitrary (possibly hostile) document under the test viewing key, as an attacker holding the key could. */
export function encryptDocument(body: unknown, options: { readonly vaultScope?: ReconciliationScope; readonly keyFill?: number } = {}): string {
  const target = options.vaultScope ?? scope;
  const header = {
    format: 'ghostpay-reconciliation',
    version: 1,
    sellerKeyId: target.sellerKeyId,
    chainId: target.chainId,
    salt: randomBytes(32).toString('hex'),
    iv: randomBytes(12).toString('hex'),
  };
  const key = hkdfSync('sha256', Buffer.alloc(32, options.keyFill ?? VIEWING_KEY_FILL), Buffer.from(header.salt, 'hex'), `GhostPay/reconciliation/v1/aes-gcm|${target.sellerKeyId}:${target.chainId}`, 32);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(header.iv, 'hex'));
  cipher.setAAD(Buffer.from(JSON.stringify(header)));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(body)), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify({ ...header, ciphertext: encrypted.toString('hex') });
}

export const storeKey = `${scope.sellerKeyId}:${scope.chainId}`;

export function paymentOf(receipt: SignedReceipt): string {
  return `${receipt.signerPublicKey}:${receipt.txHash}:${receipt.stealthAddress}:${receipt.asset}`;
}
