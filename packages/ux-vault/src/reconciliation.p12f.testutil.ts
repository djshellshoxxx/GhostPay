import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { signReceipt, type SignedReceipt } from '@ghostpay/invoice-schema';
import {
  createReconciliationApi,
  type ReconciliationRecord,
  type ReconciliationScope,
  type ReconciliationVaultStore,
} from './reconciliation-portable.js';

/** Synthetic test data only: no real keys, funds or network. */
export const scope: ReconciliationScope = { sellerKeyId: 'a'.repeat(64), chainId: 84532 };
export const otherScope: ReconciliationScope = { sellerKeyId: 'a'.repeat(64), chainId: 84531 };
export const KEY_FILL = 7;
export const signingKey = new Uint8Array(32).fill(9);
export const api = createReconciliationApi();
export type Vault = InstanceType<typeof api.ReconciliationVault>;
export const storeKey = `${scope.sellerKeyId}:${scope.chainId}`;
export const NOW = 1_800_000_000_000;

export type StoreFailure = 'quota' | 'abort' | 'throw-after-commit';

/** In-memory CAS store: a thrown or refused write leaves the value unchanged, except `throw-after-commit` (lost ack). */
export class CasStore implements ReconciliationVaultStore {
  public readonly data = new Map<string, string>();
  public writes = 0;
  public commits = 0;
  public readonly failures: StoreFailure[] = [];
  /** Runs once before the next swap: lets a test interleave another writer or flip a guard. */
  public beforeSwap: (() => Promise<void> | void) | undefined;
  /** When true every swap yields to the event loop first, so concurrent writers interleave. */
  public yieldBeforeSwap = false;
  public read(key: string): Promise<string | null> {
    return Promise.resolve(this.data.get(key) ?? null);
  }
  public async compareAndSwap(key: string, expected: string | null, next: string, guard: () => void): Promise<boolean> {
    this.writes++;
    if (this.yieldBeforeSwap) await new Promise((resolve) => setImmediate(resolve));
    const hook = this.beforeSwap;
    this.beforeSwap = undefined;
    if (hook !== undefined) await hook();
    guard();
    const failure = this.failures.shift();
    if (failure === 'quota') throw Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
    if (failure === 'abort') throw new Error('transaction aborted');
    if ((this.data.get(key) ?? null) !== expected) return false;
    this.data.set(key, next);
    this.commits++;
    if (failure === 'throw-after-commit') throw new Error('connection lost after commit');
    return true;
  }
  public snapshot(): string {
    return JSON.stringify([...this.data.entries()]);
  }
}

export async function openVault(
  store: ReconciliationVaultStore,
  options: { readonly guard?: () => void; readonly vaultScope?: ReconciliationScope; readonly keyFill?: number } = {},
): Promise<Vault> {
  const vault = new api.ReconciliationVault(store, options.vaultScope ?? scope, options.guard ?? (() => undefined), () => NOW);
  await vault.unlock(new Uint8Array(32).fill(options.keyFill ?? KEY_FILL));
  return vault;
}

export function hex64(n: number): string {
  return `0x${n.toString(16).padStart(64, '0')}`;
}

/** A verified-at-scan observation; `n` varies tx, block and id; `amount` varies content for the same id. */
export function recordAt(n: number, amount = '42'): ReconciliationRecord {
  const transactionHash = hex64(0x1000 + n);
  const blockHash = hex64(0x2000 + n);
  const stealthAddress = `0x${(0xd000 + n).toString(16).padStart(40, '0')}`;
  return {
    version: 1,
    sellerKeyId: scope.sellerKeyId,
    chainId: scope.chainId,
    transactionHash,
    blockHash,
    blockNumber: String(100 + n),
    stealthAddress,
    logIndex: 4,
    asset: 'native',
    amountMinorUnits: amount,
    viewTagMatched: true,
    recordedAt: NOW - 1_000_000 + n,
    evidenceStatus: 'verified-at-scan',
    evidenceSource: 'verified-router-scan',
    id: `${scope.sellerKeyId}:${scope.chainId}:${transactionHash}:${stealthAddress}:${blockHash}:4`,
  };
}

/** One synthetic signed receipt; `issuedAt` varies the receipt for the same payment. */
export function receiptFor(payment: number, issuedAt = 1_700_000_000): SignedReceipt {
  return signReceipt(
    {
      invoiceDigest: hex64(0xb0000 + payment),
      chainId: scope.chainId,
      txHash: hex64(0x10000 + payment),
      stealthAddress: `0x${(0xd000 + payment).toString(16).padStart(40, '0')}`,
      asset: 'native',
      amountMinorUnits: String(1_000 + payment),
      issuedAt,
    },
    signingKey,
  );
}

/** Content a vault holds, order-independent, for state comparisons that must ignore ciphertext nonces. */
export async function stateKey(vault: Vault): Promise<string> {
  const s = await vault.readState();
  return JSON.stringify({
    records: s.records.map((r) => `${r.id}|${r.amountMinorUnits}|${r.evidenceStatus}|${r.provenance}`).sort(),
    receipts: s.receipts.map((r) => r.receipt.signature).sort(),
    readOnly: s.readOnly,
  });
}

/** Builds an encrypted backup from a fresh store holding exactly the given records and receipts. */
export async function backupOf(
  records: readonly ReconciliationRecord[],
  receipts: readonly SignedReceipt[] = [],
  options: { readonly vaultScope?: ReconciliationScope; readonly keyFill?: number } = {},
): Promise<string> {
  const source = await openVault(new CasStore(), options);
  for (const record of records) await source.save(record);
  for (const receipt of receipts) await source.archiveReceipt(receipt, NOW);
  return source.exportEncrypted();
}

/** The record `recordAt(n)` observed in another scope (seller and chain fields and the derived id follow `target`). */
export function recordInScope(n: number, target: ReconciliationScope, amount = '42'): ReconciliationRecord {
  const base = recordAt(n, amount);
  return {
    ...base,
    sellerKeyId: target.sellerKeyId,
    chainId: target.chainId,
    id: `${target.sellerKeyId}:${target.chainId}:${base.transactionHash}:${base.stealthAddress}:${base.blockHash}:4`,
  };
}

/**
 * Seals `body` under the test key. By default header, key derivation and AAD all use one scope. Each can be set apart:
 * `headerScope` is what the envelope header claims, `keyScope` feeds the HKDF info (the vault derives it from its own
 * scope), `aadScope` is the header copy bound as AES-GCM additional data.
 */
export function sealBody(
  body: unknown,
  scopes: { readonly headerScope?: ReconciliationScope; readonly keyScope?: ReconciliationScope; readonly aadScope?: ReconciliationScope } = {},
): string {
  const headerScope = scopes.headerScope ?? scope;
  const keyScope = scopes.keyScope ?? headerScope;
  const aadScope = scopes.aadScope ?? headerScope;
  const salt = randomBytes(32).toString('hex');
  const iv = randomBytes(12).toString('hex');
  const headerFor = (target: ReconciliationScope) => ({
    format: 'ghostpay-reconciliation',
    version: 1,
    sellerKeyId: target.sellerKeyId,
    chainId: target.chainId,
    salt,
    iv,
  });
  const key = hkdfSync('sha256', Buffer.alloc(32, KEY_FILL), Buffer.from(salt, 'hex'), `GhostPay/reconciliation/v1/aes-gcm|${keyScope.sellerKeyId}:${keyScope.chainId}`, 32);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(iv, 'hex'));
  cipher.setAAD(Buffer.from(JSON.stringify(headerFor(aadScope))));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(body)), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify({ ...headerFor(headerScope), ciphertext: encrypted.toString('hex') });
}

/** Reseals a (possibly altered) document under the test key and `target` scope, for structurally hostile inputs. */
export function encryptBody(body: unknown, target: ReconciliationScope = scope): string {
  return sealBody(body, { headerScope: target });
}
