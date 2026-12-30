import {
  BACKUP_INVENTORY_LIMITS, DEFAULT_ALLOWED_RECOVERY_CHAIN_IDS, RECOVERY_BUNDLE_LIMITS, createReconciliationApi,
  type RecoveryDeploymentBinding, type VerifiedRecoveryBundle,
} from '@ghostpay/ux-vault/portable';
import { createPortableInventory, requireClearPaymentJournal } from './backupInventory';
import { MAX_KEYSTORE_BYTES } from './keystore';
import { loadBundledManifest } from './manifest';
import { deploymentBindingFromManifest, exportPortableRecoveryBundle, inspectRecoveryBundle } from './recoveryCoordinator';

const { maxBundleBytes } = RECOVERY_BUNDLE_LIMITS;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Never use endpoints, checkpoints or trust roots from a backup. Zero requests a full
 * history scan from genesis when no verified deployment receipt is available offline. */
export function recoveryDeployments(): RecoveryDeploymentBinding[] {
  return DEFAULT_ALLOWED_RECOVERY_CHAIN_IDS.flatMap(chainId => {
    const state = loadBundledManifest(chainId);
    return state.status === 'loaded' && state.trust === 'signed'
      ? [deploymentBindingFromManifest(state.manifest, 0)] : [];
  });
}

async function read(file: File, limit: number, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > limit) throw new Error('Invalid size');
  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    signal.throwIfAborted();
    if (bytes.length !== file.size) throw new Error('Incomplete file');
    return decoder.decode(bytes);
  } finally { bytes.fill(0); }
}

/** Structural preflight only. Never ask for a password for an unrelated or unsupported file. */
export async function readSellerBundle(file: File, signal: AbortSignal): Promise<string> {
  const json = await read(file, maxBundleBytes, signal);
  const { bundle } = await inspectRecoveryBundle(json);
  if (!bundle.artifacts.keystore || !bundle.artifacts.backupInventory) throw new Error('Missing key or inventory');
  return json;
}

/** "authenticated" alone can still mean missing inventory entries or extra, unbound files.
 * Missing history or journal outside the inventory is recoverable but must stay visible. */
export async function previewSellerBundle(json: string, inventoryPassphrase: string): Promise<VerifiedRecoveryBundle> {
  const verified = await inspectRecoveryBundle(json, { inventoryPassphrase, forceFullRescan: true });
  if (verified.inventoryStatus !== 'authenticated' || !verified.bundle.artifacts.keystore ||
      verified.missingArtifacts.some(reason => reason.startsWith('inventory-'))) {
    throw new Error('Incomplete inventory');
  }
  return verified;
}

/** Package only original, encrypted downloads. Reopen the sealed inventory against the
 * final bytes before offering a download, including when a File changed between reads. */
export async function packageSellerFiles(
  files: readonly File[], passphrase: string, temporary: boolean, signal: AbortSignal,
): Promise<string> {
  if (!files.length || files.length > BACKUP_INVENTORY_LIMITS.maxEntries ||
      files.reduce((total, file) => total + file.size, 0) > maxBundleBytes) throw new Error('Invalid selection');
  const deployments = recoveryDeployments();
  if (!deployments.length) throw new Error('No signed deployment');
  const { inspectReconciliationEnvelope } = createReconciliationApi();
  const reconciliationLedgers = [];
  const journalPayloads: string[] = [];
  let keystoreText: string | undefined;
  for (const file of files) {
    const filename = file.name;
    if (filename === 'ghostpay-keystore.json' && keystoreText === undefined) {
      keystoreText = await read(file, MAX_KEYSTORE_BYTES, signal);
    } else if (filename === 'ghostpay-reconciliation-encrypted.json') {
      const payload = await read(file, BACKUP_INVENTORY_LIMITS.maxArtifactBytes, signal);
      const { chainId } = inspectReconciliationEnvelope(payload);
      reconciliationLedgers.push({ chainId, filename, payload });
    } else if (filename === 'ghostpay-wallet-attempts.txt') {
      journalPayloads.push(await read(file, BACKUP_INVENTORY_LIMITS.maxArtifactBytes, signal));
    } else throw new Error('Unsupported file');
  }
  if (!keystoreText) throw new Error('Missing key');
  const { backupInventoryText, journalFilenames } = await createPortableInventory(
    files, temporary ? 'tor-ephemeral' : 'standard', passphrase, signal,
  );
  signal.throwIfAborted();
  if (journalFilenames.length !== journalPayloads.length) throw new Error('Incomplete inventory');
  const payerAttemptJournals = journalFilenames.map((filename, index) => ({ filename, payload: journalPayloads[index]! }));
  const { bundleJson } = exportPortableRecoveryBundle({
    deployments, keystoreText, backupInventoryText, reconciliationLedgers, payerAttemptJournals,
    // Avoid recording a potentially identifying origin (including a private mirror).
    recordedOrigin: 'offline',
  });
  await previewSellerBundle(bundleJson, passphrase);
  signal.throwIfAborted();
  if (temporary && !payerAttemptJournals.length) await requireClearPaymentJournal(signal);
  return bundleJson;
}
