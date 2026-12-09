/**
 * Browser-only harness for e2e/receipt-archive-durability.spec.ts. It drives the shipped IndexedDB store adapter and the
 * shared receipt-archive engine with synthetic keys only; it is bundled by the spec and never part of the site build.
 */
import { signReceipt } from '@ghostpay/invoice-schema';
import { createReconciliationApi } from '@ghostpay/ux-vault/portable';
import { IdbReconciliationVaultStore } from '../../src/lib/reconciliationVault';

const scope = { sellerKeyId: 'a'.repeat(64), chainId: 84532 } as const;
const signingKey = new Uint8Array(32).fill(9);
const { ReconciliationVault } = createReconciliationApi();
const store = new IdbReconciliationVaultStore();

function hex64(n: number): string {
  return `0x${n.toString(16).padStart(64, '0')}`;
}

function receipt(payment: number, issuedAt = 1_700_000_000): ReturnType<typeof signReceipt> {
  return signReceipt({
    invoiceDigest: hex64(0xb0000 + payment), chainId: scope.chainId, txHash: hex64(0x10000 + payment),
    stealthAddress: `0x${(0xd000 + payment).toString(16).padStart(40, '0')}`, asset: 'native',
    amountMinorUnits: String(1_000 + payment), issuedAt,
  }, signingKey);
}

async function vault(): Promise<InstanceType<typeof ReconciliationVault>> {
  const opened = new ReconciliationVault(store, scope, () => undefined);
  await opened.unlock(new Uint8Array(32).fill(7));
  return opened;
}

async function outcome(run: () => Promise<unknown>): Promise<string> {
  try { await run(); return 'ok'; } catch (error) { return error instanceof Error ? error.message : 'error'; }
}

const harness = {
  archive: (payment: number, issuedAt?: number) => outcome(async () => (await vault()).archiveReceipt(receipt(payment, issuedAt), payment)),
  signatures: async (): Promise<string[]> => (await (await vault()).readState()).receipts.map((r) => r.receipt.signature),
  issuedAt: async (): Promise<number[]> => (await (await vault()).readState()).receipts.map((r) => r.receipt.issuedAt),
  exportEncrypted: async (): Promise<string> => (await vault()).exportEncrypted(),
  importEncrypted: (text: string) => outcome(async () => { const v = await vault(); await v.activateImport(await v.previewImport(text)); }),
  expectedSignature: (payment: number, issuedAt?: number): string => receipt(payment, issuedAt).signature,
  paymentFields: (payment: number, issuedAt?: number): string[] => {
    const r = receipt(payment, issuedAt);
    return [r.signature, r.txHash.slice(2), r.stealthAddress.slice(2), r.invoiceDigest.slice(2)];
  },
  archiveWithQuotaFailure: async (payment: number, issuedAt?: number): Promise<string> => {
    const proto = IDBObjectStore.prototype;
    const originalPut = Object.getOwnPropertyDescriptor(proto, 'put')?.value as (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) => IDBRequest<IDBValidKey>;
    let injected = false;
    proto.put = function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      if (!injected) {
        injected = true;
        proto.put = originalPut;
        const req = originalPut.call(this, value, key);
        const tx = this.transaction;
        Object.defineProperty(tx, 'error', {
          value: new DOMException('Quota exceeded', 'QuotaExceededError'),
          configurable: true,
        });
        tx.abort();
        return req;
      }
      return originalPut.call(this, value, key);
    };
    try {
      return await outcome(async () => (await vault()).archiveReceipt(receipt(payment, issuedAt), payment));
    } finally {
      proto.put = originalPut;
    }
  },
  rawStored: (): Promise<string> => new Promise((resolve, reject) => {
    const open = indexedDB.open('ghostpay-reconciliation-encrypted');
    open.onerror = () => reject(new Error('open failed'));
    open.onsuccess = () => {
      const request = open.result.transaction('vaults', 'readonly').objectStore('vaults').get(`${scope.sellerKeyId}:${scope.chainId}`);
      request.onsuccess = () => { resolve(String(request.result ?? '')); open.result.close(); };
      request.onerror = () => reject(new Error('read failed'));
    };
  }),
};

(window as unknown as { receiptHarness: typeof harness }).receiptHarness = harness;
document.body.dataset['ready'] = 'true';
