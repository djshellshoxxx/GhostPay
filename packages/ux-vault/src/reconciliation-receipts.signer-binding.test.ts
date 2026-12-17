import { describe, expect, it } from 'vitest';
import { signerPublicKeyHex, verifyReceipt } from '@ghostpay/invoice-schema';
import {
  VIEWING_KEY_FILL,
  MemoryCasStore,
  api,
  emptyDocument,
  encryptDocument,
  foreignSigningKey,
  receiptFor,
  scope,
  signingKey,
} from './reconciliation-receipts.testutil.js';
import type { ReconciliationVaultHandle } from './reconciliation-portable.js';

const sellerSigner = signerPublicKeyHex(signingKey);
const foreignSigner = signerPublicKeyHex(foreignSigningKey);

async function openBoundVault(store: MemoryCasStore, signerPublicKey?: string): Promise<ReconciliationVaultHandle> {
  const vault = new api.ReconciliationVault(
    store,
    scope,
    () => undefined,
    () => 1_700_000_000_000,
    signerPublicKey,
  );
  await vault.unlock(new Uint8Array(32).fill(VIEWING_KEY_FILL));
  return vault;
}

describe('reconciliation receipt archive signer binding', () => {
  it('archives receipts signed by the bound seller key and keeps encrypted envelope format intact', async () => {
    const store = new MemoryCasStore();
    const vault = await openBoundVault(store, sellerSigner);
    const receipt = receiptFor(1);

    await vault.archiveReceipt(receipt, 10);

    const state = await vault.readState();
    expect(state.receipts).toEqual([{ receipt, archivedAt: 10 }]);
    const envelope = JSON.parse(await vault.exportEncrypted()) as Record<string, unknown>;
    expect(Object.keys(envelope).sort()).toEqual([
      'chainId',
      'ciphertext',
      'format',
      'iv',
      'salt',
      'sellerKeyId',
      'version',
    ]);
  });

  it('refuses archiving a valid receipt signed by a foreign key when vault is signer-bound', async () => {
    const store = new MemoryCasStore();
    const vault = await openBoundVault(store, sellerSigner);
    const foreignReceipt = receiptFor(1, 1_700_000_000, { key: foreignSigningKey });
    expect(verifyReceipt(foreignReceipt)).toBe(true);

    await expect(vault.archiveReceipt(foreignReceipt, 10)).rejects.toThrow(/archivedReceiptHasAnotherScope/);
    expect(store.writes).toBe(0);
    expect((await vault.readState()).receipts).toEqual([]);
  });

  it('enforces per-call expectedSignerPublicKey and validates consistency with constructor binding', async () => {
    const unbound = await openBoundVault(new MemoryCasStore());
    const foreignReceipt = receiptFor(1, 1_700_000_000, { key: foreignSigningKey });
    const sellerReceipt = receiptFor(2);

    await expect(unbound.archiveReceipt(foreignReceipt, 10, sellerSigner)).rejects.toThrow(/archivedReceiptHasAnotherScope/);
    await expect(unbound.archiveReceipt(sellerReceipt, 10, sellerSigner)).resolves.toBeUndefined();

    const boundStore = new MemoryCasStore();
    const bound = await openBoundVault(boundStore, sellerSigner);
    await expect(bound.archiveReceipt(foreignReceipt, 10, foreignSigner)).rejects.toThrow(/archivedReceiptHasAnotherScope/);
    expect(boundStore.writes).toBe(0);
    await expect(bound.archiveReceipt(sellerReceipt, 10, sellerSigner)).resolves.toBeUndefined();
    expect(boundStore.writes).toBe(1);
  });

  it('fails closed on malformed or off-curve signer public keys in constructor or archiveReceipt', async () => {
    const store = new MemoryCasStore();
    const offCurve = `02${'f'.repeat(64)}`;
    for (const bad of ['', `0x${sellerSigner}`, sellerSigner.toUpperCase(), `04${sellerSigner.slice(2)}`, '02abcd', offCurve]) {
      await expect(openBoundVault(store, bad)).rejects.toThrow(/invalidReconciliationScope/);
      const unbound = await openBoundVault(store);
      await expect(unbound.archiveReceipt(receiptFor(1), 10, bad)).rejects.toThrow(/invalidReconciliationScope/);
    }
    expect(store.writes).toBe(0);
  });

  it('keeps imported backups containing foreign receipts recoverable while still blocking new foreign archives', async () => {
    const store = new MemoryCasStore();
    const vault = await openBoundVault(store, sellerSigner);
    const foreign = receiptFor(1, 1_700_000_000, { key: foreignSigningKey });
    const seller = receiptFor(1, 1_700_000_000);

    const backup = encryptDocument(emptyDocument({ receipts: [{ receipt: foreign, archivedAt: 1 }] }));
    await vault.activateImport(await vault.previewImport(backup));

    await expect(vault.archiveReceipt(foreign, 2)).rejects.toThrow(/archivedReceiptHasAnotherScope/);
    await expect(vault.archiveReceipt(seller, 2)).resolves.toBeUndefined();
    expect((await vault.readState()).receipts).toEqual([
      { receipt: foreign, archivedAt: 1 },
      { receipt: seller, archivedAt: 2 },
    ]);
  });
});
