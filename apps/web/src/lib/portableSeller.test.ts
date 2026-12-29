// @vitest-environment jsdom
import { createReconciliationApi, openBackupInventory } from '@ghostpay/ux-vault/portable';
import { hexToBytes } from '@noble/hashes/utils.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import journals from '../../../../test-vectors/attempt-journal-v1.json';
import keys from '../../../../test-vectors/seller-keystore-v1.json';
import { fakeManifest } from '../test/fakeManifest';
import { memoryIndexedDb } from '../test/memoryIndexedDb';
import { createSavedInventory } from './backupInventory';
import { beginAttempt, exportAttemptJournal, importAttemptJournal, readAttempts, withAttemptJournal } from './duplicateAttemptJournal';
import * as manifests from './manifest';
import { packageSellerFiles, previewSellerBundle, readSellerBundle, recoveryDeployments } from './portableSeller';
import { IdbReconciliationVaultStore } from './reconciliationVault';
import { exportPortableRecoveryBundle, RECOVERY_SNAPSHOT_STORAGE_KEY, restoreFromRecoveryBundle } from './recoveryCoordinator';

// Multiple full-cost seals and opens under V8 coverage can exceed one minute
// even in a single worker. Match the multi-step BackupInventory tests.
const multiFileTimeout = 180_000;
const passphrase = 'cobalt harbor maple velvet grove';
const keystoreText = keys.files.valid.text;
const seller = new File([keystoreText], 'ghostpay-keystore.json');
const journalName = 'ghostpay-wallet-attempts.txt';
const journal = (text: string) => new File([text], journalName);
const ledgerName = 'ghostpay-reconciliation-encrypted.json';
const signal = new AbortController().signal;
const manifest = fakeManifest(84532);
const a = journals.valid[0]!.file;
const b = journals.valid[1]!.file;

beforeEach(() => {
  vi.spyOn(manifests, 'loadBundledManifest').mockImplementation(id =>
    id === manifest.chainId ? { status: 'loaded', trust: 'signed', manifest } : { status: 'absent' });
});
afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function encryptedLedger(chainId = manifest.chainId): Promise<string> {
  const { sellerIdentity } = exportPortableRecoveryBundle({ keystoreText, deployments: recoveryDeployments() });
  const { ReconciliationVault } = createReconciliationApi();
  const scope = { sellerKeyId: sellerIdentity.sellerKeyId, chainId };
  const vault = new ReconciliationVault(new IdbReconciliationVaultStore(), scope, () => undefined);
  await vault.unlock(hexToBytes(keys.seller.viewingPrivateKey.slice(2)));
  try { return await vault.exportEncrypted(); } finally { vault.lock(); }
}

function recordPayment(digit: string) {
  return withAttemptJournal(store => beginAttempt({
    key: `0x${digit.repeat(64)}`, account: `0x${digit.repeat(40)}`, chainId: manifest.chainId, kind: 'payment',
  }, store));
}

it('binds two same-named owner exports before staging and appends both to existing payment evidence', async () => {
  const first = await recordPayment('1');
  const second = await recordPayment('2');
  const firstExport = await exportAttemptJournal(passphrase, first);
  const secondExport = await exportAttemptJournal(passphrase, second);
  const ledger = await encryptedLedger();
  const files = [journal(firstExport), seller, new File([ledger], ledgerName), journal(secondExport)];
  const json = await packageSellerFiles(files, passphrase, true, signal);
  expect(files.map(file => file.name)).toEqual([journalName, seller.name, ledgerName, journalName]);
  const read = await readSellerBundle(new File([json], 'bundle.json'), signal);
  const { bundle, inventoryStatus, missingArtifacts } = await previewSellerBundle(read, passphrase);
  expect(inventoryStatus).toBe('authenticated');
  expect(missingArtifacts).toEqual([]);
  const { backupInventory, payerAttemptJournals, reconciliationLedgers } = bundle.artifacts;
  expect(payerAttemptJournals).toMatchObject([
    { filename: 'ghostpay-wallet-attempts-1.txt', payload: firstExport },
    { filename: 'ghostpay-wallet-attempts-2.txt', payload: secondExport },
  ]);
  expect(reconciliationLedgers).toMatchObject([{ filename: ledgerName, chainId: manifest.chainId, payload: ledger }]);
  const { document } = await openBackupInventory(backupInventory!.payload, passphrase);
  expect(document.entries.map(entry => entry.filename)).toEqual([
    'ghostpay-wallet-attempts-1.txt', seller.name, ledgerName, 'ghostpay-wallet-attempts-2.txt',
  ]);

  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal('indexedDB', memoryIndexedDb());
  const existing = await recordPayment('3');
  const { receipt } = await restoreFromRecoveryBundle(read, {
    storage: localStorage, inventoryPassphrase: passphrase,
    validateRestored: view => view.attemptJournalCount === 2 && view.inventoryStatus === 'authenticated' &&
      view.reconciliationChainIds.length === 1 && view.reconciliationChainIds[0] === manifest.chainId,
  });
  expect(receipt).toMatchObject({ status: 'published', requiresChainReconciliation: true, canSpendWithoutVerification: false });
  expect(localStorage.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY)).toBe(json);

  // A header-only merge must preserve the names in the snapshot just published, even with identical bytes.
  const renamed = JSON.stringify({
    ...bundle,
    artifacts: {
      ...bundle.artifacts,
      payerAttemptJournals: payerAttemptJournals!.map((item, i) => i === 1 ? { ...item, filename: journalName } : item),
    },
  });
  const merge = await restoreFromRecoveryBundle(renamed, { storage: localStorage, mergeStrategy: () => renamed });
  expect(merge.receipt).toMatchObject({ reason: 'merge-validation-failed', publishedAtTarget: 'unchanged' });
  expect(localStorage.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY)).toBe(json);
  expect(await withAttemptJournal(readAttempts)).toEqual([existing]);
  for (const item of payerAttemptJournals!) await importAttemptJournal(item.payload, passphrase);
  const restored = await withAttemptJournal(readAttempts);
  expect(restored).toHaveLength(3);
  expect(restored).toEqual(expect.arrayContaining([existing, first, second]));
}, multiFileTimeout);

it('keeps a single journal unnumbered and same-named ledgers bound to their respective chains', async () => {
  const sepolia = fakeManifest(11155111);
  vi.mocked(manifests.loadBundledManifest).mockImplementation(id =>
    id === manifest.chainId || id === sepolia.chainId
      ? { status: 'loaded', trust: 'signed', manifest: id === manifest.chainId ? manifest : sepolia }
      : { status: 'absent' });
  const baseLedger = await encryptedLedger();
  const sepoliaLedger = await encryptedLedger(sepolia.chainId);
  const files = [seller, new File([sepoliaLedger], ledgerName), journal(a), new File([baseLedger], ledgerName)];
  const json = await packageSellerFiles(files, passphrase, false, signal);
  const { bundle, missingArtifacts } = await previewSellerBundle(json, passphrase);
  expect(missingArtifacts).toEqual([]);
  expect(bundle.artifacts.payerAttemptJournals).toMatchObject([{ filename: journalName, payload: a }]);
  expect(bundle.artifacts.reconciliationLedgers).toMatchObject([
    { chainId: manifest.chainId, filename: ledgerName, payload: baseLedger },
    { chainId: sepolia.chainId, filename: ledgerName, payload: sepoliaLedger },
  ]);
}, multiFileTimeout);

it('preserves the original duplicate download names in a standalone inventory', async () => {
  const sealed = await createSavedInventory([seller, journal(a), journal(b)], 'standard', passphrase, signal);
  const { document } = await openBackupInventory(sealed, passphrase);
  expect(document.entries.map(entry => entry.filename)).toEqual([seller.name, journalName, journalName]);
});

it('refuses repeated encrypted bytes, pre-numbered inputs and duplicate ledger chains', async () => {
  const pack = (...files: File[]) => packageSellerFiles([seller, ...files], passphrase, false, signal);
  await expect(pack(journal(a), journal(b), journal(a))).rejects.toThrow();
  await expect(pack(journal(a), new File([b], 'ghostpay-wallet-attempts-2.txt'))).rejects.toThrow('Unsupported file');
  const first = await encryptedLedger();
  const second = await encryptedLedger();
  expect(first).not.toBe(second);
  await expect(pack(new File([first], ledgerName), journal(a), new File([second], ledgerName)))
    .rejects.toMatchObject({ code: 'BUNDLE_ARTIFACT_INVALID' });
});

it('detects a same-size journal change between reading the payload and binding its bytes', async () => {
  const changing = journal(b);
  const altered = b.slice(0, -1) + (b.endsWith('0') ? '1' : '0');
  vi.spyOn(changing, 'arrayBuffer').mockResolvedValueOnce(await journal(altered).arrayBuffer());
  await expect(packageSellerFiles([seller, journal(a), changing], passphrase, false, signal))
    .rejects.toMatchObject({ code: 'BUNDLE_DIGEST_MISMATCH' });
});

it('refuses missing, renamed or replaced journals even with freshly computed outer digests', async () => {
  const json = await packageSellerFiles([seller, journal(a), journal(b)], passphrase, false, signal);
  const { bundle } = await previewSellerBundle(json, passphrase);
  const backupInventoryText = bundle.artifacts.backupInventory!.payload;
  const first = { filename: 'ghostpay-wallet-attempts-1.txt', payload: a };
  const second = { filename: 'ghostpay-wallet-attempts-2.txt', payload: b };
  const repack = (...payerAttemptJournals: typeof first[]) => exportPortableRecoveryBundle({
    keystoreText, deployments: recoveryDeployments(), backupInventoryText, payerAttemptJournals,
  }).bundleJson;
  const renamed = repack(first, { ...second, filename: journalName });
  await expect(previewSellerBundle(repack(first), passphrase)).rejects.toThrow('Incomplete inventory');
  await expect(previewSellerBundle(renamed, passphrase)).rejects.toThrow('Incomplete inventory');
  await expect(previewSellerBundle(repack(first, { ...second, payload: journals.valid[2]!.file }), passphrase))
    .rejects.toMatchObject({ code: 'BUNDLE_DIGEST_MISMATCH' });
  await expect(previewSellerBundle(repack(second, first), passphrase)).resolves.toMatchObject({ inventoryStatus: 'authenticated' });
}, multiFileTimeout);
