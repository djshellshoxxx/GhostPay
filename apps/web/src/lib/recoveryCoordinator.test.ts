import { manifestDigest, type DeploymentManifest } from '@ghostpay/chain-adapters';
import { encodeMetaAddress, generateKeySet, unsafeRevealSecret } from '@ghostpay/core-crypto';
import { signerPublicKeyHex } from '@ghostpay/invoice-schema';
import {
  ATTEMPT_JOURNAL_V1_DOMAIN,
  CANONICAL_RECOVERY_ANNOUNCER,
  buildInventoryEntry,
  checkpointKeyId,
  createBackupInventory,
  createKeystoreApi,
  createReconciliationApi,
  sealBackupInventory,
  type ReconciliationVaultStore,
  type StagedRestoreValidator,
} from '@ghostpay/ux-vault/portable';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { IdbReconciliationVaultStore } from './reconciliationVault';
import {
  RECOVERY_SNAPSHOT_STORAGE_KEY,
  RECOVERY_STAGING_STORAGE_KEY,
  createRecoveryCoordinator,
  createStorageAtomicRestoreAdapter,
  deploymentBindingFromManifest,
  discardInterruptedStaging,
  exportPortableRecoveryBundle,
  inspectRecoveryBundle,
  inspectRecoveryStorageState,
  planHistoricalRescanFromStorage,
  resolveCurrentOrigin,
  restoreFromRecoveryBundle,
  type RecoveryWebStorage,
} from './recoveryCoordinator';

const FAST_N = 1 << 14;
const KEYSTORE_PASS = 'cobalt-lantern-cedar-harbor-river-stone';
const INVENTORY_PASS = 'velvet-orchard-quartz-meadow-breeze-flint';
const CREATED_AT = '2026-12-25T03:00:00Z';
const SEPOLIA_CHAIN_ID = 11155111;
const BASE_SEPOLIA_CHAIN_ID = 84532;
const ORIGIN_PRIMARY = 'https://primary.ghostpay.test';
const ORIGIN_MIRROR = 'https://mirror.ghostpay.test';

const keystoreApi = createKeystoreApi();
const reconciliationApi = createReconciliationApi();

function deterministicRng(seedByte: number) {
  let ctr = seedByte;
  return {
    getRandomValues: <T extends ArrayBufferView | null>(out: T): T => {
      if (out !== null) {
        const view = new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
        for (let i = 0; i < view.length; i++) view[i] = (ctr++ * 41 + 13) & 0xff;
      }
      return out;
    },
  };
}

function makeFakeWebStorage(initial?: Record<string, string>): RecoveryWebStorage & { readonly entries: Map<string, string> } {
  const entries = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    entries,
    getItem(key: string) {
      return entries.has(key) ? entries.get(key)! : null;
    },
    setItem(key: string, value: string) {
      entries.set(key, value);
    },
    removeItem(key: string) {
      entries.delete(key);
    },
  };
}

function makeSampleManifest(chainId: number, router: `0x${string}`): DeploymentManifest {
  return {
    chainId,
    announcer: '0x55649E01B5Df198D18D95b5cc5051630cfD45564',
    router,
    sweepRelayer: '0x3333333333333333333333333333333333333333',
    feeRecipient: '0x4444444444444444444444444444444444444444',
    feeBps: 25,
    deployTx: {
      router: `0x${'11'.repeat(32)}`,
      sweepRelayer: `0x${'22'.repeat(32)}`,
    },
    solcVersion: '0.8.28',
    commit: 'a'.repeat(40),
    bytecodeHashes: {
      router: `0x${'33'.repeat(32)}`,
      sweepRelayer: `0x${'44'.repeat(32)}`,
    },
    date: CREATED_AT,
  };
}

interface SellerArtifactsFixture {
  readonly sellerKeyId: string;
  readonly metaAddress: string;
  readonly spendHex: string;
  readonly viewHex: string;
  readonly signHex: string;
  readonly keystoreText: string;
  readonly sepoliaLedgerText: string;
  readonly attemptJournalText: string;
  readonly backupInventoryText: string;
}

describe('web recovery coordinator', () => {
  let shared: SellerArtifactsFixture;

  beforeAll(async () => {
    const keys = generateKeySet(deterministicRng(1));
    const signerKeys = generateKeySet(deterministicRng(54));
    const spendBytes = new Uint8Array(unsafeRevealSecret(keys.spendingSecret));
    const viewBytes = new Uint8Array(unsafeRevealSecret(keys.viewingSecret));
    const signBytes = new Uint8Array(unsafeRevealSecret(signerKeys.spendingSecret));

    const metaAddress = encodeMetaAddress({
      spendingPublicKey: keys.spendingPublicKey,
      viewingPublicKey: keys.viewingPublicKey,
    });
    const signerPubHex = signerPublicKeyHex(signerKeys.spendingSecret);
    const sellerKeyId = checkpointKeyId(bytesToHex(keys.spendingPublicKey), bytesToHex(keys.viewingPublicKey));

    const keystoreText = await keystoreApi.encryptKeystore(
      { spendingKey: spendBytes, viewingKey: viewBytes, signingKey: signBytes },
      { metaAddress, signer: signerPubHex },
      KEYSTORE_PASS,
      { N: FAST_N },
    );

    const data = new Map<string, string>();
    const store: ReconciliationVaultStore = {
      read: (k) => Promise.resolve(data.get(k) ?? null),
      compareAndSwap: (k, e, n, g) => {
        g();
        if ((data.get(k) ?? null) !== e) return Promise.resolve(false);
        data.set(k, n);
        return Promise.resolve(true);
      },
    };
    const vault = new reconciliationApi.ReconciliationVault(store, { sellerKeyId, chainId: SEPOLIA_CHAIN_ID }, () => undefined);
    await vault.unlock(viewBytes);
    await vault.clearRecords();
    const sepoliaLedgerText = await vault.exportEncrypted();
    vault.lock();

    const attemptJournalText = `${ATTEMPT_JOURNAL_V1_DOMAIN}${'d2'.repeat(60)}`;
    const invDoc = createBackupInventory({
      sessionProfile: 'standard',
      createdAt: CREATED_AT,
      entries: [
        buildInventoryEntry({
          id: '001-keystore',
          kind: 'seller-keystore-v1',
          filename: 'ghostpay-keystore.json',
          bytes: utf8ToBytes(keystoreText),
          metaAddress,
        }),
        buildInventoryEntry({
          id: '002-ledger-sepolia',
          kind: 'reconciliation-vault-v1',
          filename: 'ghostpay-reconciliation-11155111.json',
          bytes: utf8ToBytes(sepoliaLedgerText),
          chainId: SEPOLIA_CHAIN_ID,
        }),
        buildInventoryEntry({
          id: '003-attempts',
          kind: 'payment-journal-v1',
          filename: 'ghostpay-wallet-attempts.txt',
          bytes: utf8ToBytes(attemptJournalText),
        }),
      ],
    });
    const backupInventoryText = await sealBackupInventory(invDoc, { passphrase: INVENTORY_PASS, N: FAST_N });

    shared = {
      sellerKeyId,
      metaAddress,
      spendHex: bytesToHex(spendBytes),
      viewHex: bytesToHex(viewBytes),
      signHex: bytesToHex(signBytes),
      keystoreText,
      sepoliaLedgerText,
      attemptJournalText,
      backupInventoryText,
    };
  }, 60_000);

  it('resolves browser, file://, and offline origins safely without hardcoded hosts', () => {
    expect(resolveCurrentOrigin(ORIGIN_PRIMARY)).toBe(ORIGIN_PRIMARY);
    expect(resolveCurrentOrigin()).toBe('offline');

    const prevLocation = (globalThis as { location?: unknown }).location;
    try {
      Object.defineProperty(globalThis, 'location', {
        configurable: true,
        value: { protocol: 'file:', origin: 'null' },
      });
      expect(resolveCurrentOrigin()).toBe('file://');

      Object.defineProperty(globalThis, 'location', {
        configurable: true,
        value: { protocol: 'https:', origin: ORIGIN_MIRROR },
      });
      expect(resolveCurrentOrigin()).toBe(ORIGIN_MIRROR);

      Object.defineProperty(globalThis, 'location', {
        configurable: true,
        value: { protocol: 'about:', origin: 'null' },
      });
      expect(resolveCurrentOrigin()).toBe('offline');
    } finally {
      if (prevLocation === undefined) delete (globalThis as { location?: unknown }).location;
      else Object.defineProperty(globalThis, 'location', { configurable: true, value: prevLocation });
    }
  });

  it('converts a validated DeploymentManifest into a canonical lowercase RecoveryDeploymentBinding and rejects invalid blocks', () => {
    const manifest = makeSampleManifest(SEPOLIA_CHAIN_ID, '0xAbCdEf1111111111111111111111111111111111');
    const binding = deploymentBindingFromManifest(manifest, 7_000_000);

    expect(binding).toEqual({
      chainId: SEPOLIA_CHAIN_ID,
      announcer: CANONICAL_RECOVERY_ANNOUNCER,
      router: '0xabcdef1111111111111111111111111111111111',
      deploymentBlock: 7_000_000,
      manifestDigest: manifestDigest(manifest).toLowerCase(),
    });
    expect(Object.isFrozen(binding)).toBe(true);
    expect(() => deploymentBindingFromManifest(manifest, -1)).toThrow(RangeError);
    expect(() => deploymentBindingFromManifest(manifest, -0)).toThrow(RangeError);
    expect(() => deploymentBindingFromManifest(manifest, 1.5)).toThrow(RangeError);
  });

  it('allows callers to narrow but never expand approved browser recovery chains', async () => {
    const binding = deploymentBindingFromManifest(
      makeSampleManifest(SEPOLIA_CHAIN_ID, '0x1111111111111111111111111111111111111111'),
      5_000_000,
    );
    const { bundleJson } = exportPortableRecoveryBundle({ keystoreText: shared.keystoreText, deployments: [binding] });
    const storage = makeFakeWebStorage();
    const coord = createRecoveryCoordinator({ storage, allowedChainIds: [BASE_SEPOLIA_CHAIN_ID] });
    const requested = { allowedChainIds: [SEPOLIA_CHAIN_ID] };
    await expect(coord.inspectBundle(bundleJson, requested)).rejects.toMatchObject({ code: 'BUNDLE_INVALID_DEPLOYMENT' });
    expect((await coord.restoreBundle(bundleJson, requested)).receipt.status).toBe('refused-invalid');
    expect(storage.entries.size).toBe(0);

    const disabled = { ...binding, chainId: 1 };
    const legacy = JSON.stringify({ ...JSON.parse(bundleJson) as object, deployments: [disabled] });
    const allowedChainIds = [1];
    expect(() => exportPortableRecoveryBundle({
      keystoreText: shared.keystoreText,
      deployments: [disabled],
      allowedChainIds,
    })).toThrow();
    await expect(inspectRecoveryBundle(legacy, { allowedChainIds })).rejects.toMatchObject({
      code: 'BUNDLE_INVALID_DEPLOYMENT',
    });
    expect((await restoreFromRecoveryBundle(legacy, { storage, allowedChainIds })).receipt.status).toBe('refused-invalid');
    expect(storage.entries.size).toBe(0);
    storage.setItem(RECOVERY_SNAPSHOT_STORAGE_KEY, legacy);
    expect((await inspectRecoveryStorageState(storage, { allowedChainIds })).state).toBe('unsupported-deployment');
    expect(await planHistoricalRescanFromStorage(storage, { allowedChainIds })).toBeUndefined();
    expect(storage.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY)).toBe(legacy);
  });

  it('simulates end-to-end browser data-loss & cross-origin restoration with original wallet/deployment binding and zero plaintext secret persistence', async () => {
    const sepoliaBinding = deploymentBindingFromManifest(
      makeSampleManifest(SEPOLIA_CHAIN_ID, '0x1111111111111111111111111111111111111111'),
      5_000_000,
    );
    const baseBinding = deploymentBindingFromManifest(
      makeSampleManifest(BASE_SEPOLIA_CHAIN_ID, '0x2222222222222222222222222222222222222222'),
      12_000_000,
    );

    const originACoord = createRecoveryCoordinator({
      storage: makeFakeWebStorage(),
      currentOrigin: ORIGIN_PRIMARY,
    });
    const exported = originACoord.exportBundle({
      createdAt: CREATED_AT,
      keystoreText: shared.keystoreText,
      backupInventoryText: shared.backupInventoryText,
      deployments: [sepoliaBinding, baseBinding],
      reconciliationLedgers: [
        {
          filename: 'ghostpay-reconciliation-11155111.json',
          chainId: SEPOLIA_CHAIN_ID,
          payload: shared.sepoliaLedgerText,
          checkpointBlock: 5_002_500,
        },
      ],
      payerAttemptJournals: [{ filename: 'ghostpay-wallet-attempts.txt', payload: shared.attemptJournalText }],
    });

    // Brand-new browser origin (simulating complete browser data loss + mirror/offline host migration)
    const freshStorage = makeFakeWebStorage();
    const coordinator = createRecoveryCoordinator({
      storage: freshStorage,
      currentOrigin: ORIGIN_MIRROR,
    });

    expect(await coordinator.inspectStorage()).toEqual({
      state: 'empty-needs-recovery',
      hasPublishedSnapshot: false,
      hasInterruptedStaging: false,
    });
    expect(await coordinator.planHistoricalRescan()).toBeUndefined();

    // Read-only preflight inspection must not write to storage
    const preview = await coordinator.inspectBundle(exported.bundleJson);
    expect(preview.originMigration.migrated).toBe(true);
    expect(freshStorage.entries.size).toBe(0);

    // Restore on the new origin with passphrase verification and deployment pinning
    const outcome = await coordinator.restoreBundle(exported.bundleJson, {
      inventoryPassphrase: INVENTORY_PASS,
      keystorePassphrase: KEYSTORE_PASS,
      expectedSellerIdentity: {
        sellerKeyId: shared.sellerKeyId,
        metaAddress: shared.metaAddress,
      },
      expectedDeployments: [sepoliaBinding, baseBinding],
    });

    expect(outcome.receipt.status).toBe('published');
    expect(outcome.receipt.requiresChainReconciliation).toBe(true);
    expect(outcome.receipt.canSpendWithoutVerification).toBe(false);
    expect(outcome.receipt.publishedAtTarget).toBe('confirmed');
    expect(outcome.receipt.stagingCleaned).toBe(true);
    expect(outcome.keystorePassphraseVerified).toBe(true);
    expect(outcome.originMigration).toEqual({
      recordedOrigin: ORIGIN_PRIMARY,
      targetOrigin: ORIGIN_MIRROR,
      migrated: true,
      offlineTarget: false,
    });
    expect(outcome.completeness).toBe('partial-recoverable');
    expect(outcome.reconstructableFromChain).toBe(true);
    expect(outcome.missingArtifacts).toContain(`reconciliation-ledger:${BASE_SEPOLIA_CHAIN_ID}`);

    const unverifiedPlans = await coordinator.planHistoricalRescan();
    expect(unverifiedPlans?.find((p) => p.chainId === SEPOLIA_CHAIN_ID)).toMatchObject({
      requiresFullChainRescan: true,
      startBlock: 5_000_000,
      reason: 'missing-checkpoint',
    });

    const rescanPlans = await coordinator.planHistoricalRescan({
      verifiedCheckpoints: { [SEPOLIA_CHAIN_ID]: 5_002_500 },
    });
    expect(rescanPlans).toEqual([
      {
        chainId: BASE_SEPOLIA_CHAIN_ID,
        announcer: CANONICAL_RECOVERY_ANNOUNCER,
        router: baseBinding.router,
        deploymentBlock: 12_000_000,
        startBlock: 12_000_000,
        checkpointBlock: null,
        finalityMargin: 10_000,
        hasReconciliationLedger: false,
        requiresFullChainRescan: true,
        reason: 'missing-reconciliation-ledger',
        manifestDigest: baseBinding.manifestDigest,
      },
      {
        chainId: SEPOLIA_CHAIN_ID,
        announcer: CANONICAL_RECOVERY_ANNOUNCER,
        router: sepoliaBinding.router,
        deploymentBlock: 5_000_000,
        startBlock: 5_002_372,
        checkpointBlock: 5_002_500,
        finalityMargin: 128,
        hasReconciliationLedger: true,
        requiresFullChainRescan: false,
        reason: 'checkpoint-floor-with-finality-margin',
        manifestDigest: sepoliaBinding.manifestDigest,
      },
    ]);

    const forcedPlans = await coordinator.planHistoricalRescan({ forceFullRescan: true });
    expect(forcedPlans?.every((p) => p.requiresFullChainRescan && p.startBlock === p.deploymentBlock)).toBe(true);

    const after = await coordinator.inspectStorage();
    expect(after.state).toBe('restored');
    if (after.state === 'restored') {
      expect(after.sellerKeyId).toBe(shared.sellerKeyId);
      expect(after.recordedOrigin).toBe(ORIGIN_PRIMARY);
      expect(after.currentOrigin).toBe(ORIGIN_MIRROR);
      expect(after.originChanged).toBe(true);
    }

    // CRITICAL SECURITY INVARIANT: ZERO plaintext secrets or passphrases persisted in Storage or outcome!
    const allStoredText = [...freshStorage.entries.entries()].map(([k, v]) => `${k}=${v}`).join('\n');
    const serializedOutcome = JSON.stringify(outcome);
    for (const secret of [KEYSTORE_PASS, INVENTORY_PASS, shared.spendHex, shared.viewHex, shared.signHex]) {
      expect(allStoredText).not.toContain(secret);
      expect(serializedOutcome).not.toContain(secret);
    }
    expect(freshStorage.getItem(RECOVERY_STAGING_STORAGE_KEY)).toBeNull();
    expect(freshStorage.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY)).toBe(exported.bundleJson);
  });

  it('proves the selected keystore passphrase without changing a leading BOM in the published file', async () => {
    const binding = deploymentBindingFromManifest(
      makeSampleManifest(SEPOLIA_CHAIN_ID, '0x1111111111111111111111111111111111111111'),
      5_000_000,
    );
    const keystoreText = '\uFEFF' + shared.keystoreText;
    const { bundleJson } = exportPortableRecoveryBundle({ keystoreText, deployments: [binding] });
    const storage = makeFakeWebStorage();
    const refused = await restoreFromRecoveryBundle(bundleJson, { storage, keystorePassphrase: 'incorrect' });
    expect(refused.receipt.status).toBe('refused-invalid');
    expect(refused.keystorePassphraseVerified).toBe(false);
    expect(storage.entries.size).toBe(0);

    const restored = await restoreFromRecoveryBundle(bundleJson, { storage, keystorePassphrase: KEYSTORE_PASS });
    expect(restored.receipt.status).toBe('published');
    expect(restored.keystorePassphraseVerified).toBe(true);
    expect(storage.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY)).toBe(bundleJson);
    expect((await inspectRecoveryBundle(bundleJson)).bundle.artifacts.keystore?.payload).toBe(keystoreText);
  });

  it('refuses restoration before touching storage on wrong keystore passphrase, bad bundle, or rejecting/non-boolean custom validator', async () => {
    const binding = deploymentBindingFromManifest(
      makeSampleManifest(SEPOLIA_CHAIN_ID, '0x1111111111111111111111111111111111111111'),
      5_000_000,
    );
    const exported = exportPortableRecoveryBundle({
      createdAt: CREATED_AT,
      recordedOrigin: ORIGIN_PRIMARY,
      keystoreText: shared.keystoreText,
      deployments: [binding],
    });

    const storage = makeFakeWebStorage();
    const wrongPass = 'wrong-passphrase-canary-do-not-leak-0001';
    const outcome = await restoreFromRecoveryBundle(exported.bundleJson, {
      storage,
      targetOrigin: 'file://',
      keystorePassphrase: wrongPass,
    });
    expect(outcome.receipt.status).toBe('refused-invalid');
    expect(outcome.receipt.reason).toBe('validator-rejected');
    expect(outcome.keystorePassphraseVerified).toBe(false);
    expect(storage.entries.size).toBe(0);
    expect(JSON.stringify(outcome)).not.toContain(wrongPass);

    // Custom validator returning non-boolean is refused with validator-invalid-return
    const nonBool = await restoreFromRecoveryBundle(exported.bundleJson, {
      storage,
      validateRestored: (() => 'yes') as unknown as StagedRestoreValidator,
    });
    expect(nonBool.receipt.status).toBe('refused-invalid');
    expect(nonBool.receipt.reason).toBe('validator-invalid-return');
    expect(storage.entries.size).toBe(0);

    // Malformed bundle JSON fails safely with empty summary arrays
    const badJson = await restoreFromRecoveryBundle('{invalid', { storage });
    expect(badJson.receipt.status).toBe('refused-invalid');
    expect(badJson.missingArtifacts).toEqual([]);
    expect(badJson.reconstructableFromChain).toBe(false);
    expect(badJson.reconstructionPlans).toEqual([]);
  });

  it('detects interrupted restore staging markers, supports explicit discard (and handles failing removeItem), and flags corrupt snapshots without overwriting', async () => {
    const storage = makeFakeWebStorage({
      [RECOVERY_STAGING_STORAGE_KEY]: JSON.stringify({ stagingId: 'restore:interrupted', digest: `0x${'aa'.repeat(32)}` }),
    });
    const coord = createRecoveryCoordinator({ storage, currentOrigin: ORIGIN_MIRROR });

    expect(await coord.inspectStorage()).toEqual({
      state: 'interrupted-restore-detected',
      hasPublishedSnapshot: false,
      hasInterruptedStaging: true,
      requiresCleanupOrDiscard: true,
    });

    expect(await coord.discardInterruptedStaging()).toEqual({ cleared: true });
    expect((await inspectRecoveryStorageState(storage)).state).toBe('empty-needs-recovery');

    // Failing removeItem reports cleared: false safely
    const throwingStorage: RecoveryWebStorage = {
      getItem: () => 'stuck',
      setItem: () => undefined,
      removeItem: () => {
        throw new Error('storage locked');
      },
    };
    expect(await discardInterruptedStaging(throwingStorage)).toEqual({ cleared: false });

    // Corrupt snapshot must be reported cleanly and never overwritten on restore
    const corruptStorage = makeFakeWebStorage({
      [RECOVERY_SNAPSHOT_STORAGE_KEY]: '{not-valid-recovery-bundle',
    });
    expect(await inspectRecoveryStorageState(corruptStorage)).toEqual({
      state: 'corrupt-snapshot',
      hasPublishedSnapshot: true,
      hasInterruptedStaging: false,
      requiresExplicitDiscard: true,
    });
    expect(await planHistoricalRescanFromStorage(corruptStorage)).toBeUndefined();

    const binding = deploymentBindingFromManifest(
      makeSampleManifest(SEPOLIA_CHAIN_ID, '0x1111111111111111111111111111111111111111'),
      5_000_000,
    );
    const exported = exportPortableRecoveryBundle({
      keystoreText: shared.keystoreText,
      deployments: [binding],
    });
    const inspected = await inspectRecoveryBundle(exported.bundleJson);
    expect(inspected.originMigration.offlineTarget).toBe(true);

    const refused = await restoreFromRecoveryBundle(exported.bundleJson, { storage: corruptStorage });
    expect(refused.receipt.status).toBe('refused-occupied');
    expect(corruptStorage.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY)).toBe('{not-valid-recovery-bundle');
  });

  it('keeps unreadable or unsupported snapshots out of the discard path', async () => {
    const binding = deploymentBindingFromManifest(
      makeSampleManifest(SEPOLIA_CHAIN_ID, '0x1111111111111111111111111111111111111111'),
      5_000_000,
    );
    const { bundleJson } = exportPortableRecoveryBundle({ keystoreText: shared.keystoreText, deployments: [binding] });
    const storage = makeFakeWebStorage({ [RECOVERY_SNAPSHOT_STORAGE_KEY]: bundleJson });
    expect(await inspectRecoveryStorageState(storage, { allowedChainIds: [BASE_SEPOLIA_CHAIN_ID] })).toEqual({
      state: 'unsupported-deployment',
      hasPublishedSnapshot: true,
      hasInterruptedStaging: false,
      requiresExplicitDiscard: false,
    });
    expect(await inspectRecoveryStorageState(storage, { verifiedCheckpoints: { [SEPOLIA_CHAIN_ID]: -1 } })).toEqual({
      state: 'inspection-unavailable',
      hasPublishedSnapshot: true,
      hasInterruptedStaging: false,
      requiresExplicitDiscard: false,
    });
    const blocked = {
      ...storage,
      getItem(key: string) {
        if (key === RECOVERY_SNAPSHOT_STORAGE_KEY) throw new Error('read denied');
        return storage.getItem(key);
      },
    };
    expect(await inspectRecoveryStorageState(blocked)).toEqual({
      state: 'storage-unavailable',
      hasPublishedSnapshot: null,
      hasInterruptedStaging: false,
      requiresExplicitDiscard: false,
    });
    expect(storage.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY)).toBe(bundleJson);
    expect((await inspectRecoveryStorageState(storage)).state).toBe('restored');
  });

  it.each(['staging', 'empty-target', 'merge', 'write-then-throw', 'readback'])(
    'reports quota refusal only for confirmed unchanged storage (%s)',
    async (failure) => {
      const binding = deploymentBindingFromManifest(
        makeSampleManifest(SEPOLIA_CHAIN_ID, '0x1111111111111111111111111111111111111111'),
        5_000_000,
      );
      const input = { keystoreText: shared.keystoreText, deployments: [binding] };
      const { bundleJson } = exportPortableRecoveryBundle({ ...input, recordedOrigin: ORIGIN_MIRROR });
      const original = exportPortableRecoveryBundle({ ...input, recordedOrigin: ORIGIN_PRIMARY }).bundleJson;
      const initial = failure === 'merge' ? original : null;
      const store = makeFakeWebStorage(initial === null ? {} : { [RECOVERY_SNAPSHOT_STORAGE_KEY]: initial });
      let blocked = false;
      const storage: RecoveryWebStorage = {
        ...store,
        getItem(key) {
          if (key === RECOVERY_SNAPSHOT_STORAGE_KEY && blocked) throw new Error('storage unavailable');
          return store.getItem(key);
        },
        setItem(key, value) {
          if (failure !== 'staging' && key === RECOVERY_STAGING_STORAGE_KEY) return store.setItem(key, value);
          if (failure === 'write-then-throw') store.setItem(key, value);
          if (failure === 'readback') blocked = true;
          throw new DOMException('quota canary', 'QuotaExceededError');
        },
      };
      const { receipt } = await restoreFromRecoveryBundle(bundleJson, { storage, mergeStrategy: () => bundleJson });
      if (failure === 'write-then-throw' || failure === 'readback') {
        expect(receipt).toMatchObject({ status: 'ambiguous-outcome', reason: 'cas-error', publishedAtTarget: 'unknown' });
      } else {
        expect(receipt).toMatchObject({
          status: 'refused-invalid',
          reason: 'storage-quota-exceeded',
          publishedAtTarget: 'unchanged',
          requiresExplicitDiscard: false,
        });
      }
      expect(JSON.stringify(receipt)).not.toContain('quota canary');
      expect(store.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY)).toBe(failure === 'write-then-throw' ? bundleJson : initial);
      expect(store.getItem(RECOVERY_STAGING_STORAGE_KEY)).toBeNull();
    },
  );

  it.each(['missing', 'blocked', 'denied'])('refuses shared browser mutations with %s Web Locks', async (mode) => {
    const binding = deploymentBindingFromManifest(
      makeSampleManifest(SEPOLIA_CHAIN_ID, '0x1111111111111111111111111111111111111111'),
      5_000_000,
    );
    const { bundleJson } = exportPortableRecoveryBundle({ keystoreText: shared.keystoreText, deployments: [binding] });
    const storage = makeFakeWebStorage();
    const guardRead = vi.spyOn(IdbReconciliationVaultStore.prototype, 'read').mockResolvedValue(null);
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('navigator', {
      get locks() {
        if (mode === 'blocked') throw new DOMException('blocked', 'SecurityError');
        if (mode === 'missing') return undefined;
        return { request: () => Promise.reject(new DOMException('denied', 'SecurityError')) };
      },
    });
    try {
      const coordinator = createRecoveryCoordinator({ storage });
      const { receipt } = await coordinator.restoreBundle(bundleJson);
      expect(receipt).toMatchObject({
        status: 'refused-invalid',
        reason: 'storage-lock-unavailable',
        publishedAtTarget: 'unchanged',
        requiresExplicitDiscard: false,
        canSpendWithoutVerification: false,
      });
      expect(storage.entries.size).toBe(0);

      const adapter = createStorageAtomicRestoreAdapter(storage);
      await expect(adapter.writeStaging('test', bundleJson)).rejects.toThrow();
      await expect(adapter.compareAndSwapEmpty(bundleJson)).rejects.toThrow();
      storage.setItem(RECOVERY_STAGING_STORAGE_KEY, 'interrupted');
      storage.setItem(RECOVERY_SNAPSHOT_STORAGE_KEY, bundleJson);
      await expect(adapter.compareAndSwap!(bundleJson, 'changed')).rejects.toThrow();
      await expect(adapter.clearStaging()).rejects.toThrow();
      expect(await coordinator.discardInterruptedStaging()).toEqual({ cleared: false });
      expect((await coordinator.inspectStorage()).state).toBe('interrupted-restore-detected');
      guardRead.mockRejectedValue(new Error('IndexedDB denied'));
      expect(await coordinator.inspectStorage()).toEqual({
        state: 'storage-unavailable',
        hasPublishedSnapshot: null,
        hasInterruptedStaging: true,
        requiresExplicitDiscard: false,
      });
      expect(storage.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY)).toBe(bundleJson);
      expect(storage.getItem(RECOVERY_STAGING_STORAGE_KEY)).toBe('interrupted');

      if (mode === 'missing') {
        const memory = makeFakeWebStorage();
        expect((await restoreFromRecoveryBundle(bundleJson, { storage: memory })).receipt.status).toBe('published');
      }
    } finally {
      guardRead.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('does not discard unreadable staging even when stale marker cleanup is allowed', async () => {
    const binding = deploymentBindingFromManifest(
      makeSampleManifest(SEPOLIA_CHAIN_ID, '0x1111111111111111111111111111111111111111'),
      5_000_000,
    );
    const { bundleJson } = exportPortableRecoveryBundle({ keystoreText: shared.keystoreText, deployments: [binding] });
    const storage = makeFakeWebStorage({ [RECOVERY_STAGING_STORAGE_KEY]: 'unreadable' });
    storage.getItem = () => { throw new Error('blocked'); };
    const { receipt } = await restoreFromRecoveryBundle(bundleJson, { storage, allowStaleStagingCleanup: true });
    expect(receipt).toMatchObject({
      status: 'ambiguous-outcome',
      reason: 'target-read-failed',
      requiresExplicitDiscard: false,
      stagingCleaned: false,
    });
    expect(storage.entries.get(RECOVERY_STAGING_STORAGE_KEY)).toBe('unreadable');
    expect(storage.entries.has(RECOVERY_SNAPSHOT_STORAGE_KEY)).toBe(false);
  });

  const snapshotGuard = 'ghostpay.recovery.bundle.v1.digest';

  function guardedStorageFixture() {
    const binding = deploymentBindingFromManifest(
      makeSampleManifest(SEPOLIA_CHAIN_ID, '0x1111111111111111111111111111111111111111'),
      5_000_000,
    );
    const input = { keystoreText: shared.keystoreText, deployments: [binding] };
    const first = exportPortableRecoveryBundle({ ...input, recordedOrigin: ORIGIN_PRIMARY }).bundleJson;
    const second = exportPortableRecoveryBundle({ ...input, recordedOrigin: ORIGIN_MIRROR }).bundleJson;
    const lockManager = { request: <T>(_name: string, work: () => Promise<T>) => work() };
    const guards = new Map<string, string>();
    vi.spyOn(IdbReconciliationVaultStore.prototype, 'read').mockImplementation((key) => Promise.resolve(guards.get(key) ?? null));
    vi.spyOn(IdbReconciliationVaultStore.prototype, 'compareAndSwap').mockImplementation((key, expected, next, guard) => {
      guard();
      if ((guards.get(key) ?? null) !== expected) return Promise.resolve(false);
      guards.set(key, next);
      return Promise.resolve(true);
    });
    return { first, second, input, lockManager, guards };
  }

  describe('missing localStorage bytes with a committed snapshot guard', () => {
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    async function losePublishedSnapshot() {
      const { first, second, input, lockManager, guards } = guardedStorageFixture();
      const storage = makeFakeWebStorage();
      vi.stubGlobal('localStorage', storage);
      const options = {
        storage, lockManager, expectedDeployments: input.deployments,
        expectedSellerIdentity: { sellerKeyId: shared.sellerKeyId },
      };
      expect((await restoreFromRecoveryBundle(first, options)).receipt.status).toBe('published');
      const committed = guards.get(snapshotGuard);
      expect(committed).toMatch(/^0x[0-9a-f]{64}$/);
      storage.entries.clear();
      const writes = vi.spyOn(guards, 'set');
      return { first, second, storage, options, committed, guards, writes };
    }

    it('allows only explicit validated replay of the exact serialized bytes', async () => {
      const { first, second, storage, options, committed, guards, writes } = await losePublishedSnapshot();
      expect(await inspectRecoveryStorageState(storage)).toMatchObject({
        state: 'storage-unavailable', hasPublishedSnapshot: null, requiresExplicitDiscard: false,
      });
      expect(await planHistoricalRescanFromStorage(storage)).toBeUndefined();
      expect(await createStorageAtomicRestoreAdapter(storage, options.lockManager).compareAndSwapEmpty(first)).toBe(false);
      const reformatted = first + '\n';
      expect((await inspectRecoveryBundle(reformatted)).bundleDigest).toBe((await inspectRecoveryBundle(first)).bundleDigest);
      for (const payload of [second, reformatted]) {
        expect((await restoreFromRecoveryBundle(payload, options)).receipt).toMatchObject({
          status: 'refused-occupied', reason: 'cas-conflict',
        });
      }
      expect((await restoreFromRecoveryBundle(first, {
        ...options, expectedSellerIdentity: { sellerKeyId: 'different' },
      })).receipt.errorCode).toBe('BUNDLE_IDENTITY_MISMATCH');
      expect((await restoreFromRecoveryBundle(first, {
        ...options, expectedDeployments: [{ ...options.expectedDeployments[0]!, deploymentBlock: 5_000_001 }],
      })).receipt.errorCode).toBe('BUNDLE_DEPLOYMENT_MISMATCH');
      expect((await restoreFromRecoveryBundle(first, {
        ...options, validateRestored: () => false,
      })).receipt.reason).toBe('validator-rejected');
      expect(storage.entries.size).toBe(0);
      expect(writes).not.toHaveBeenCalled();

      expect((await restoreFromRecoveryBundle(first, options)).receipt).toMatchObject({
        status: 'published', publishedAtTarget: 'confirmed', stagingCleaned: true, mergedWithExisting: false,
        requiresChainReconciliation: true, canSpendWithoutVerification: false,
      });
      expect(storage.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY)).toBe(first);
      expect(storage.getItem(RECOVERY_STAGING_STORAGE_KEY)).toBeNull();
      expect(guards.get(snapshotGuard)).toBe(committed);
      expect(writes).not.toHaveBeenCalledWith(snapshotGuard, expect.anything());
      expect((await restoreFromRecoveryBundle(first, options)).receipt.status).toBe('refused-occupied');
    });

    it.each(['quota error', 'dropped write'])('keeps the digest across a %s and allows an exact retry', async (failure) => {
      const { first, second, storage, options, committed, guards, writes } = await losePublishedSnapshot();
      const write = storage.setItem.bind(storage);
      const observed: (string | undefined)[] = [];
      storage.setItem = (key, value) => {
        if (key !== RECOVERY_SNAPSHOT_STORAGE_KEY) return write(key, value);
        observed.push(guards.get(snapshotGuard));
        if (failure === 'quota error') throw new DOMException('full', 'QuotaExceededError');
      };
      const failed = await restoreFromRecoveryBundle(first, options);
      expect(observed).toEqual([committed]);
      expect(failed.receipt).toMatchObject({
        status: 'ambiguous-outcome', publishedAtTarget: 'unknown', stagingCleaned: true,
        reason: failure === 'quota error' ? 'cas-error' : 'readback-failed',
      });
      expect(storage.entries.size).toBe(0);
      expect(guards.get(snapshotGuard)).toBe(committed);
      storage.setItem = write;
      expect((await restoreFromRecoveryBundle(second, options)).receipt.status).toBe('refused-occupied');
      expect((await restoreFromRecoveryBundle(first, options)).receipt.status).toBe('published');
      expect(storage.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY)).toBe(first);
      expect(writes).not.toHaveBeenCalledWith(snapshotGuard, expect.anything());
    });

    it.each(['guard removed', 'target occupied'])('rechecks before replay when staging sees %s', async (change) => {
      const { first, second, storage, options, guards, writes } = await losePublishedSnapshot();
      const write = storage.setItem.bind(storage);
      storage.setItem = (key, value) => {
        write(key, value);
        if (key !== RECOVERY_STAGING_STORAGE_KEY) return;
        if (change === 'guard removed') guards.delete(snapshotGuard);
        else write(RECOVERY_SNAPSHOT_STORAGE_KEY, second);
      };
      expect((await restoreFromRecoveryBundle(first, options)).receipt).toMatchObject({
        status: 'refused-occupied', reason: 'cas-conflict', stagingCleaned: true,
      });
      expect(writes).toHaveBeenCalled();
      expect(writes).not.toHaveBeenCalledWith(snapshotGuard, expect.anything());
      expect(storage.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY)).toBe(change === 'guard removed' ? null : second);
    });
  });

  it('uses a digest guard across stale localStorage views and rolls back a refused write', async () => {
    const { first, second, lockManager, guards } = guardedStorageFixture();
    try {
      const holder = makeFakeWebStorage();
      vi.stubGlobal('localStorage', holder);
      expect((await restoreFromRecoveryBundle(first, { storage: holder, lockManager })).receipt.status).toBe('published');
      expect(guards.size).toBe(2);
      expect(guards.get('ghostpay.recovery.staging.v1.digest')).toMatch(/^cleared:0x[0-9a-f]{64}$/);
      const committed = guards.get(snapshotGuard);
      expect(committed).toMatch(/^0x[0-9a-f]{64}$/);

      // A refused merge must restore the exact committed digest.
      const write = holder.setItem.bind(holder);
      holder.setItem = (key, value) => {
        if (key === RECOVERY_SNAPSHOT_STORAGE_KEY) throw new DOMException('full', 'QuotaExceededError');
        write(key, value);
      };
      const failedMerge = await restoreFromRecoveryBundle(second, { storage: holder, lockManager, mergeStrategy: () => second });
      expect(failedMerge.receipt.reason).toBe('storage-quota-exceeded');
      expect(holder.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY)).toBe(first);
      expect(holder.getItem(RECOVERY_STAGING_STORAGE_KEY)).toBeNull();
      expect(guards.get(snapshotGuard)).toBe(committed);
      holder.setItem = write;

      const stale = makeFakeWebStorage();
      vi.stubGlobal('localStorage', stale);
      expect((await inspectRecoveryStorageState(stale)).state).toBe('storage-unavailable');
      const loser = await restoreFromRecoveryBundle(second, { storage: stale, lockManager });
      expect(loser.receipt.status).toBe('refused-occupied');
      expect(stale.entries.size).toBe(0);
      expect(await createStorageAtomicRestoreAdapter(stale, lockManager).compareAndSwapEmpty(second)).toBe(false);
      expect(holder.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY)).toBe(first);

      // A legacy occupied copy with no digest can be merged, preserving a guard for subsequent merges.
      guards.clear();
      stale.setItem(RECOVERY_SNAPSHOT_STORAGE_KEY, first);
      const merge = { storage: stale, lockManager, mergeStrategy: () => second };
      expect((await restoreFromRecoveryBundle(second, merge)).receipt.status).toBe('published');
      vi.stubGlobal('localStorage', holder);
      expect(await planHistoricalRescanFromStorage(holder)).toBeUndefined();
      expect((await restoreFromRecoveryBundle(first, { ...merge, storage: holder })).receipt.status).toBe('refused-occupied');
      expect(holder.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY)).toBe(first);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it('distinguishes a stale cleared marker from an interrupted restore in a different renderer', async () => {
    const { first, second, lockManager } = guardedStorageFixture();
    const owner = makeFakeWebStorage();
    const stale = makeFakeWebStorage();
    const write = owner.setItem.bind(owner);
    owner.setItem = (key, value) => {
      write(key, value);
      stale.setItem(key, value);
    };
    vi.stubGlobal('localStorage', owner);
    try {
      expect((await restoreFromRecoveryBundle(first, { storage: owner, lockManager })).receipt.status).toBe('published');
      expect(owner.getItem(RECOVERY_STAGING_STORAGE_KEY)).toBeNull();
      expect(stale.getItem(RECOVERY_STAGING_STORAGE_KEY)).not.toBeNull();
      vi.stubGlobal('localStorage', stale);
      expect((await inspectRecoveryStorageState(stale)).state).toBe('restored');
      const refused = await restoreFromRecoveryBundle(second, { storage: stale, lockManager });
      expect(refused.receipt.status).toBe('refused-occupied');

      // Conversely, the losing renderer may not yet see a real interrupted marker.
      vi.stubGlobal('localStorage', owner);
      owner.setItem = write;
      await createStorageAtomicRestoreAdapter(owner, lockManager).writeStaging('interrupted', second);
      stale.removeItem(RECOVERY_STAGING_STORAGE_KEY);
      vi.stubGlobal('localStorage', stale);
      expect((await inspectRecoveryStorageState(stale)).state).toBe('interrupted-restore-detected');
      const interrupted = await restoreFromRecoveryBundle(second, { storage: stale, lockManager, mergeStrategy: () => second });
      expect(interrupted.receipt.reason).toBe('interrupted-staging-cleanup-failed');
      expect(stale.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY)).toBe(first);
      expect(owner.getItem(RECOVERY_STAGING_STORAGE_KEY)).toContain('interrupted');
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it.each(['empty', 'merge'])('retries only the exact reserved payload after interrupted publication (%s)', async (mode) => {
    const { first, second, input, lockManager, guards } = guardedStorageFixture();
    const initial = mode === 'merge' ? exportPortableRecoveryBundle({ ...input, recordedOrigin: 'offline' }).bundleJson : null;
    const interrupted = makeFakeWebStorage(initial === null ? {} : { [RECOVERY_SNAPSHOT_STORAGE_KEY]: initial });
    vi.stubGlobal('localStorage', interrupted);
    try {
      const getItem = interrupted.getItem.bind(interrupted);
      const setItem = interrupted.setItem.bind(interrupted);
      let powerLoss = false;
      interrupted.setItem = (key, value) => {
        if (key !== RECOVERY_SNAPSHOT_STORAGE_KEY) return setItem(key, value);
        if (powerLoss) interrupted.getItem = () => { throw new Error('offline'); };
        throw new DOMException('refused', 'QuotaExceededError');
      };
      // A merge may produce bytes different from both the existing and incoming snapshot.
      const publish = (payload: string) => restoreFromRecoveryBundle(initial === null ? payload : second, {
        storage: interrupted,
        lockManager,
        mergeStrategy: () => payload,
      });
      expect((await publish(second)).receipt.reason).toBe('storage-quota-exceeded');
      powerLoss = true;
      expect((await publish(first)).receipt.status).toBe('ambiguous-outcome');
      interrupted.getItem = getItem;
      powerLoss = false;
      await discardInterruptedStaging(interrupted, lockManager);
      expect((await inspectRecoveryStorageState(interrupted)).state).toBe('storage-unavailable');
      expect((await publish(second)).receipt.status).toBe('refused-occupied');
      expect(interrupted.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY)).toBe(initial);

      // A second quota refusal cannot prove whether the interrupted operation wrote in another renderer.
      const reserved = guards.get(snapshotGuard);
      expect((await publish(first)).receipt).toMatchObject({
        status: 'ambiguous-outcome',
        publishedAtTarget: 'unknown',
      });
      expect(guards.get(snapshotGuard)).toBe(reserved);
      interrupted.setItem = setItem;
      expect((await publish(first)).receipt.status).toBe('published');
      expect(interrupted.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY)).toBe(first);
      expect(guards.get(snapshotGuard)).toMatch(/^0x[0-9a-f]{64}$/);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it('serializes CAS mutations through injected Web Lock manager and handles CAS pre-image mismatch', async () => {
    const storage = makeFakeWebStorage();
    const lockCalls: string[] = [];
    const lockManager = {
      request: async <T>(name: string, cb: () => Promise<T>): Promise<T> => {
        lockCalls.push(name);
        return cb();
      },
    };
    const adapter = createStorageAtomicRestoreAdapter(storage, lockManager);
    expect(await adapter.readSnapshot()).toBeUndefined();
    expect(await adapter.readStaging?.()).toBeUndefined();
    expect(await adapter.verifyEmpty()).toBe(true);
    await adapter.writeStaging('restore:1', '{"test":1}');
    expect(await adapter.readStaging?.()).toContain('restore:1');
    expect(await adapter.verifyEmpty()).toBe(false);
    expect(await adapter.compareAndSwapEmpty('snapshot-1')).toBe(true);
    expect(await adapter.compareAndSwapEmpty('snapshot-2')).toBe(false);
    expect(await adapter.compareAndSwap?.('wrong-preimage', 'snapshot-3')).toBe(false);
    expect(await adapter.compareAndSwap?.('snapshot-1', 'snapshot-3')).toBe(true);
    expect(await adapter.readSnapshot()).toBe('snapshot-3');
    await adapter.clearStaging('restore:1');
    expect(await adapter.verifyEmpty()).toBe(true);
    // All 13 operations (7 reads/checks + 6 writes/deletes) acquire the lock for consistent cross-tab isolation.
    expect(lockCalls.length).toBe(13);

    // Non-reentrant Web Lock manager (matching browser navigator.locks): restoreFromRecoveryBundle must
    // hold the lock once across the entire staged-restore lifecycle, serialize concurrent restores, and
    // never deadlock via nested lock acquisition.
    const serializedStorage = makeFakeWebStorage();
    let maxConcurrent = 0;
    let active = 0;
    let acquisitions = 0;
    let queue: Promise<void> = Promise.resolve();
    const nonReentrantLockManager = {
      request: <T>(_name: string, cb: () => Promise<T>): Promise<T> => {
        const run = queue.then(async () => {
          acquisitions++;
          active++;
          if (active > maxConcurrent) maxConcurrent = active;
          try {
            return await cb();
          } finally {
            active--;
          }
        });
        queue = run.then(
          () => undefined,
          () => undefined,
        );
        return run;
      },
    };
    const binding = deploymentBindingFromManifest(
      makeSampleManifest(SEPOLIA_CHAIN_ID, '0x1111111111111111111111111111111111111111'),
      5_000_000,
    );
    const exported = exportPortableRecoveryBundle({
      createdAt: CREATED_AT,
      recordedOrigin: ORIGIN_PRIMARY,
      keystoreText: shared.keystoreText,
      deployments: [binding],
    });
    const [first, second] = await Promise.all([
      restoreFromRecoveryBundle(exported.bundleJson, {
        storage: serializedStorage,
        lockManager: nonReentrantLockManager,
      }),
      restoreFromRecoveryBundle(exported.bundleJson, {
        storage: serializedStorage,
        lockManager: nonReentrantLockManager,
      }),
    ]);
    expect(maxConcurrent).toBe(1);
    expect(acquisitions).toBe(2);
    expect(first.receipt.status).toBe('published');
    expect(second.receipt.status).toBe('refused-occupied');

    // Explicitly assert non-reentrancy: a lockManager that throws on nested re-entry succeeds on full restore & discard
    let locked = false;
    let strictAcquisitions = 0;
    const strictNonReentrantLock = {
      request: async <T>(_name: string, cb: () => Promise<T>): Promise<T> => {
        if (locked) throw new Error('non-reentrant lock deadlock');
        locked = true;
        strictAcquisitions++;
        try {
          return await cb();
        } finally {
          locked = false;
        }
      },
    };
    const strictStorage = makeFakeWebStorage({ [RECOVERY_STAGING_STORAGE_KEY]: '{"stagingId":"stale"}' });
    const strictCoord = createRecoveryCoordinator({
      storage: strictStorage,
      lockManager: strictNonReentrantLock,
      currentOrigin: ORIGIN_MIRROR,
    });
    expect(await strictCoord.discardInterruptedStaging()).toEqual({ cleared: true });
    const strictOutcome = await strictCoord.restoreBundle(exported.bundleJson);
    expect(strictOutcome.receipt.status).toBe('published');
    expect(strictAcquisitions).toBe(2);

    // A denied read cannot establish the presence or integrity of a stored snapshot.
    const brokenReadStorage: RecoveryWebStorage = {
      getItem: () => {
        throw new Error('storage read denied');
      },
      setItem: () => undefined,
      removeItem: () => undefined,
    };
    expect(await inspectRecoveryStorageState(brokenReadStorage)).toEqual({
      state: 'storage-unavailable',
      hasPublishedSnapshot: null,
      hasInterruptedStaging: null,
      requiresExplicitDiscard: false,
    });
    expect(await planHistoricalRescanFromStorage(brokenReadStorage)).toBeUndefined();

    // Future-version recovery bundle reports unsupported-version without asking the user to discard it
    const futureBundle = JSON.parse(exported.bundleJson) as { version: number };
    futureBundle.version = 2;
    const futureStorage = makeFakeWebStorage({ [RECOVERY_SNAPSHOT_STORAGE_KEY]: JSON.stringify(futureBundle) });
    expect(await inspectRecoveryStorageState(futureStorage)).toEqual({
      state: 'unsupported-version',
      hasPublishedSnapshot: true,
      hasInterruptedStaging: false,
      requiresExplicitDiscard: false,
    });

    // If validateRestored rejects after keystorePassphrase verified, outcome reports neither verified nor uncommitted plans
    const rejectedAfterPass = await restoreFromRecoveryBundle(exported.bundleJson, {
      storage: makeFakeWebStorage(),
      targetOrigin: ORIGIN_MIRROR,
      keystorePassphrase: KEYSTORE_PASS,
      validateRestored: () => false,
    });
    expect(rejectedAfterPass.receipt.status).toBe('refused-invalid');
    expect(rejectedAfterPass.keystorePassphraseVerified).toBe(false);
    expect(rejectedAfterPass.reconstructionPlans).toEqual([]);
  });
});
