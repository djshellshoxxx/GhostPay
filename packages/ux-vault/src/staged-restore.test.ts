import { encodeMetaAddress, generateKeySet } from '@ghostpay/core-crypto';
import { canonicalize, signerPublicKeyHex } from '@ghostpay/invoice-schema';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  BACKUP_INVENTORY_DOMAIN,
  BACKUP_INVENTORY_FORMAT,
  buildInventoryEntry,
  createBackupInventory,
  type BackupInventoryDocument,
  type BackupInventoryHeader,
} from './backup-inventory.js';
import { createKeystoreApi } from './keystore-portable.js';
import { createReconciliationApi, type ReconciliationVaultStore } from './reconciliation-portable.js';
import { checkpointKeyId } from './seller-scope.js';
import {
  ATTEMPT_JOURNAL_V1_DOMAIN,
  buildRecoveryArtifactRecord,
  CANONICAL_RECOVERY_ANNOUNCER,
  createRecoveryBundle,
  deriveSellerIdentityFromKeystore,
  verifyRecoveryBundle,
} from './recovery-bundle.js';
import {
  DEFAULT_STAGED_RESTORE_LIMITS,
  stageAndPublishRestore,
  type AtomicRestoreStorage,
  type StagedRestoreValidator,
  type StagedRestoreView,
} from './staged-restore.js';

const FAST_N = 1 << 14;
const PASS = 'cobalt-lantern-cedar-harbor-river-stone';
const INV_PASS = 'velvet-orchard-quartz-meadow-breeze-flint';
const CREATED_AT = '2026-12-25T03:00:00Z';
const SEPOLIA_CHAIN_ID = 11155111;
const BASE_SEPOLIA_CHAIN_ID = 84532;
const ROUTER_SEPOLIA = '0x1111111111111111111111111111111111111111';
const ROUTER_BASE = '0x2222222222222222222222222222222222222222';
const ORIGIN_A = 'https://origin-a.ghostpay.test';
const ORIGIN_B = 'https://origin-b.ghostpay.test';

const keystoreApi = createKeystoreApi();
const reconciliationApi = createReconciliationApi();

async function sealFastInventory(doc: BackupInventoryDocument, passphrase = INV_PASS): Promise<string> {
  const header: BackupInventoryHeader = {
    format: BACKUP_INVENTORY_FORMAT,
    version: 1,
    sessionProfile: doc.sessionProfile,
    createdAt: doc.createdAt,
    count: doc.entries.length,
    kdf: { name: 'scrypt', N: FAST_N, r: 1, p: 1, dkLen: 32, salt: `0x${'11'.repeat(16)}` },
    cipher: { name: 'AES-256-GCM', iv: `0x${'22'.repeat(12)}`, tagLength: 128 },
  };
  const rawKey = await scryptAsync(utf8ToBytes(passphrase.normalize('NFKC')), hexToBytes(header.kdf.salt.slice(2)), {
    N: header.kdf.N,
    r: header.kdf.r,
    p: header.kdf.p,
    dkLen: 32,
    maxmem: 2 ** 29,
  });
  const key = await crypto.subtle.importKey('raw', rawKey as Uint8Array<ArrayBuffer>, { name: 'AES-GCM' }, false, ['encrypt']);
  const aad = utf8ToBytes(`${BACKUP_INVENTORY_DOMAIN}\n${canonicalize(header)}`);
  const plain = utf8ToBytes(canonicalize({ entries: doc.entries }));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: hexToBytes(header.cipher.iv.slice(2)) as Uint8Array<ArrayBuffer>, additionalData: aad, tagLength: 128 },
      key,
      plain,
    ),
  );
  return JSON.stringify({ ...header, ciphertext: `0x${bytesToHex(ct)}` }, null, 2);
}

function deterministicRng(seedByte: number) {
  let ctr = seedByte;
  return {
    getRandomValues: <T extends ArrayBufferView | null>(out: T): T => {
      if (out !== null) {
        const view = new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
        for (let i = 0; i < view.length; i++) view[i] = (ctr++ * 43 + 19) & 0xff;
      }
      return out;
    },
  };
}

async function makeEncryptedLedger(sellerKeyId: string, chainId: number): Promise<string> {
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
  const vault = new reconciliationApi.ReconciliationVault(store, { sellerKeyId, chainId }, () => undefined);
  await vault.unlock(new Uint8Array(32).fill(0x55));
  await vault.clearRecords();
  const text = await vault.exportEncrypted();
  vault.lock();
  return text;
}

interface InstrumentedStorage extends AtomicRestoreStorage {
  snapshot: string | undefined;
  staging: Map<string, string>;
  readCalls: number;
  casEmptyCalls: number;
  casMergeCalls: number;
  writeStagingCalls: number;
  clearStagingCalls: number;
  verifyEmptyCalls: number;
}

function createMemoryRestoreStorage(initialSnapshot?: string, initialStaging?: Record<string, string>): InstrumentedStorage {
  const staging = new Map<string, string>(Object.entries(initialStaging ?? {}));
  const store: InstrumentedStorage = {
    snapshot: initialSnapshot,
    staging,
    readCalls: 0,
    casEmptyCalls: 0,
    casMergeCalls: 0,
    writeStagingCalls: 0,
    clearStagingCalls: 0,
    verifyEmptyCalls: 0,
    readSnapshot() {
      store.readCalls++;
      return Promise.resolve(store.snapshot);
    },
    compareAndSwapEmpty(payload: string) {
      store.casEmptyCalls++;
      if (store.snapshot !== undefined) return Promise.resolve(false);
      store.snapshot = payload;
      return Promise.resolve(true);
    },
    compareAndSwap(expected: string, next: string) {
      store.casMergeCalls++;
      if (store.snapshot !== expected) return Promise.resolve(false);
      store.snapshot = next;
      return Promise.resolve(true);
    },
    readStaging() {
      const first = store.staging.values().next();
      return Promise.resolve(first.done ? undefined : first.value);
    },
    writeStaging(stagingId: string, payload: string) {
      store.writeStagingCalls++;
      store.staging.set(stagingId, payload);
      return Promise.resolve();
    },
    clearStaging(stagingId?: string) {
      store.clearStagingCalls++;
      if (stagingId === undefined) store.staging.clear();
      else store.staging.delete(stagingId);
      return Promise.resolve();
    },
    verifyEmpty() {
      store.verifyEmptyCalls++;
      return Promise.resolve(store.staging.size === 0);
    },
  };
  return store;
}

interface StagedRestoreFixtures {
  readonly sellerKeyId: string;
  readonly keystorePayload: string;
  readonly singleChainBundle: ReturnType<typeof createRecoveryBundle>;
  readonly twoChainBundle: ReturnType<typeof createRecoveryBundle>;
  readonly otherSellerBundle: ReturnType<typeof createRecoveryBundle>;
  readonly unrecoverableBundle: ReturnType<typeof createRecoveryBundle>;
}

describe('atomic staged restore engine', () => {
  let fx: StagedRestoreFixtures;

  beforeAll(async () => {
    const keys = generateKeySet(deterministicRng(1));
    const signerKeys = generateKeySet(deterministicRng(32));
    const metaAddress = encodeMetaAddress({
      spendingPublicKey: keys.spendingPublicKey,
      viewingPublicKey: keys.viewingPublicKey,
    });
    const signerPubHex = signerPublicKeyHex(signerKeys.spendingSecret);
    const sellerKeyId = checkpointKeyId(bytesToHex(keys.spendingPublicKey), bytesToHex(keys.viewingPublicKey));

    const keystorePayload = await keystoreApi.encryptKeystore(
      {
        spendingKey: new Uint8Array(32).fill(0x11),
        viewingKey: new Uint8Array(32).fill(0x22),
        signingKey: new Uint8Array(32).fill(0x33),
      },
      { metaAddress, signer: signerPubHex },
      PASS,
      { N: FAST_N },
    );

    const otherKeys = generateKeySet(deterministicRng(99));
    const otherSigner = generateKeySet(deterministicRng(130));
    const otherMeta = encodeMetaAddress({
      spendingPublicKey: otherKeys.spendingPublicKey,
      viewingPublicKey: otherKeys.viewingPublicKey,
    });
    const otherKeystorePayload = JSON.stringify(
      {
        v: 1,
        kdf: 'scrypt',
        kdfParams: { N: FAST_N, r: 1, p: 1, salt: '11'.repeat(16) },
        cipher: 'AES-256-GCM',
        iv: '22'.repeat(12),
        meta: { metaAddress: otherMeta, signer: signerPublicKeyHex(otherSigner.spendingSecret) },
        ciphertext: '33'.repeat(64),
      },
      null,
      2,
    );

    const sepoliaLedger = await makeEncryptedLedger(sellerKeyId, SEPOLIA_CHAIN_ID);
    const baseLedger = await makeEncryptedLedger(sellerKeyId, BASE_SEPOLIA_CHAIN_ID);
    const attemptJournal = `${ATTEMPT_JOURNAL_V1_DOMAIN}${'c4'.repeat(60)}`;

    const singleEntries = [
      buildInventoryEntry({
        id: '001-keystore',
        kind: 'seller-keystore-v1',
        filename: 'ghostpay-keystore.json',
        bytes: utf8ToBytes(keystorePayload),
        metaAddress,
      }),
      buildInventoryEntry({
        id: '002-ledger-sepolia',
        kind: 'reconciliation-vault-v1',
        filename: 'ghostpay-reconciliation-11155111.json',
        bytes: utf8ToBytes(sepoliaLedger),
        chainId: SEPOLIA_CHAIN_ID,
      }),
      buildInventoryEntry({
        id: '003-attempts',
        kind: 'payment-journal-v1',
        filename: 'ghostpay-wallet-attempts.txt',
        bytes: utf8ToBytes(attemptJournal),
      }),
    ];
    const singleInv = await sealFastInventory(
      createBackupInventory({ sessionProfile: 'standard', createdAt: CREATED_AT, entries: singleEntries }),
    );

    const singleChainBundle = createRecoveryBundle({
      createdAt: CREATED_AT,
      recordedOrigin: ORIGIN_A,
      deployments: [
        {
          chainId: SEPOLIA_CHAIN_ID,
          announcer: CANONICAL_RECOVERY_ANNOUNCER,
          router: ROUTER_SEPOLIA,
          deploymentBlock: 5_000_000,
        },
      ],
      keystore: { filename: 'ghostpay-keystore.json', payload: keystorePayload },
      backupInventory: { filename: 'ghostpay-backup-inventory.json', payload: singleInv },
      reconciliationLedgers: [
        {
          filename: 'ghostpay-reconciliation-11155111.json',
          chainId: SEPOLIA_CHAIN_ID,
          payload: sepoliaLedger,
          checkpointBlock: 5_001_000,
        },
      ],
      payerAttemptJournals: [{ filename: 'ghostpay-wallet-attempts.txt', payload: attemptJournal }],
    });

    const twoChainBundle = createRecoveryBundle({
      createdAt: CREATED_AT,
      recordedOrigin: ORIGIN_A,
      deployments: [
        {
          chainId: SEPOLIA_CHAIN_ID,
          announcer: CANONICAL_RECOVERY_ANNOUNCER,
          router: ROUTER_SEPOLIA,
          deploymentBlock: 5_000_000,
        },
        {
          chainId: BASE_SEPOLIA_CHAIN_ID,
          announcer: CANONICAL_RECOVERY_ANNOUNCER,
          router: ROUTER_BASE,
          deploymentBlock: 10_000_000,
        },
      ],
      keystore: { filename: 'ghostpay-keystore.json', payload: keystorePayload },
      reconciliationLedgers: [
        {
          filename: 'ghostpay-reconciliation-11155111.json',
          chainId: SEPOLIA_CHAIN_ID,
          payload: sepoliaLedger,
          checkpointBlock: 5_001_000,
        },
        {
          filename: 'ghostpay-reconciliation-84532.json',
          chainId: BASE_SEPOLIA_CHAIN_ID,
          payload: baseLedger,
          checkpointBlock: 10_001_000,
        },
      ],
      payerAttemptJournals: [{ filename: 'ghostpay-wallet-attempts.txt', payload: attemptJournal }],
    });

    const otherSellerBundle = createRecoveryBundle({
      createdAt: CREATED_AT,
      recordedOrigin: ORIGIN_A,
      deployments: [
        {
          chainId: SEPOLIA_CHAIN_ID,
          announcer: CANONICAL_RECOVERY_ANNOUNCER,
          router: ROUTER_SEPOLIA,
          deploymentBlock: 5_000_000,
        },
      ],
      keystore: { filename: 'ghostpay-keystore.json', payload: otherKeystorePayload },
    });

    const unrecoverableBundle = createRecoveryBundle({
      createdAt: CREATED_AT,
      recordedOrigin: ORIGIN_A,
      sellerIdentity: deriveSellerIdentityFromKeystore(keystorePayload),
      deployments: singleChainBundle.document.deployments,
    });

    fx = {
      sellerKeyId,
      keystorePayload,
      singleChainBundle,
      twoChainBundle,
      otherSellerBundle,
      unrecoverableBundle,
    };
  }, 60_000);

  it('publishes exact validated encrypted bundle bytes via CAS and enforces post-restore reconciliation flags', async () => {
    const storage = createMemoryRestoreStorage();
    let seenView: StagedRestoreView | undefined;

    const receipt = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage,
      verifyOptions: { targetOrigin: ORIGIN_B, inventoryPassphrase: INV_PASS },
      validateRestored: (view) => {
        seenView = view;
        expect(Object.isFrozen(view)).toBe(true);
        expect(storage.readCalls).toBe(0);
        expect(storage.writeStagingCalls).toBe(0);
        expect(storage.casEmptyCalls).toBe(0);
        return view.sellerIdentity.sellerKeyId === fx.sellerKeyId && view.completeness === 'complete';
      },
    });

    expect(seenView?.originMigration.migrated).toBe(true);
    expect(Object.isFrozen(receipt)).toBe(true);
    expect(receipt.version).toBe(1);
    expect(receipt.status).toBe('published');
    expect(receipt.reason).toBe('ok');
    expect(receipt.bundleDigest).toBe(fx.singleChainBundle.bundleDigest);
    expect(receipt.completeness).toBe('complete');
    expect(receipt.stagingCleaned).toBe(true);
    expect(receipt.requiresExplicitDiscard).toBe(false);
    expect(receipt.requiresChainReconciliation).toBe(true);
    expect(receipt.canSpendWithoutVerification).toBe(false);
    expect(receipt.publishedAtTarget).toBe('confirmed');
    expect(receipt.mergedWithExisting).toBe(false);
    expect(storage.snapshot).toBe(fx.singleChainBundle.json);
    expect(storage.staging.size).toBe(0);
    expect(storage.casEmptyCalls).toBe(1);
  });

  it('leaves durable storage completely untouched when bundle or predicate validation fails', async () => {
    const storage = createMemoryRestoreStorage();

    const rejected = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage,
      validateRestored: () => false,
    });
    expect(rejected.status).toBe('refused-invalid');
    expect(rejected.reason).toBe('validator-rejected');
    expect(rejected.publishedAtTarget).toBe('unchanged');
    expect(rejected.requiresChainReconciliation).toBe(true);
    expect(rejected.canSpendWithoutVerification).toBe(false);
    expect(storage.readCalls).toBe(0);
    expect(storage.writeStagingCalls).toBe(0);
    expect(storage.casEmptyCalls).toBe(0);

    const canary = 'SECRET-CANARY-VALIDATOR-ERR';
    const thrown = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage,
      validateRestored: () => {
        throw new Error(canary);
      },
    });
    expect(thrown.status).toBe('refused-invalid');
    expect(thrown.reason).toBe('validator-rejected');
    expect(JSON.stringify(thrown)).not.toContain(canary);
    expect(storage.readCalls).toBe(0);

    const unrec = await stageAndPublishRestore(fx.unrecoverableBundle.json, {
      storage,
      validateRestored: () => true,
    });
    expect(unrec.status).toBe('refused-invalid');
    expect(unrec.reason).toBe('bundle-unrecoverable');
    expect(storage.readCalls).toBe(0);

    // Malformed bundle string
    const badJson = await stageAndPublishRestore('{bad-json', {
      storage,
      validateRestored: () => true,
    });
    expect(badJson.status).toBe('refused-invalid');
    expect(badJson.reason).toBe('bundle-verification-failed');
    expect(badJson.errorCode).toBe('BUNDLE_MALFORMED');
    expect(storage.readCalls).toBe(0);

    // Non-string / empty bundle
    const emptyBundle = await stageAndPublishRestore('', {
      storage,
      validateRestored: () => true,
    });
    expect(emptyBundle.status).toBe('refused-invalid');
    expect(emptyBundle.reason).toBe('bundle-verification-failed');
    expect(storage.readCalls).toBe(0);
  });

  it.each([undefined, null, 1, 0, 'true', { ok: true }, []])(
    'refuses non-boolean or unexpected validator return value %j before touching storage',
    async (badResult) => {
      const storage = createMemoryRestoreStorage();
      const badValidator = (() => Promise.resolve(badResult)) as unknown as StagedRestoreValidator;

      const receipt = await stageAndPublishRestore(fx.singleChainBundle.json, {
        storage,
        validateRestored: badValidator,
      });

      expect(receipt.status).toBe('refused-invalid');
      expect(receipt.reason).toBe('validator-invalid-return');
      expect(receipt.publishedAtTarget).toBe('unchanged');
      expect(receipt.requiresChainReconciliation).toBe(true);
      expect(receipt.canSpendWithoutVerification).toBe(false);
      expect(storage.readCalls).toBe(0);
      expect(storage.writeStagingCalls).toBe(0);
      expect(storage.casEmptyCalls).toBe(0);
    },
  );

  it('refuses overwriting an occupied target (including empty string), handles concurrent CAS races, and handles target read failures', async () => {
    const occupied = createMemoryRestoreStorage('existing-encrypted-snapshot');
    const r1 = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: occupied,
      validateRestored: () => true,
    });
    expect(r1.status).toBe('refused-occupied');
    expect(r1.reason).toBe('target-occupied');
    expect(r1.publishedAtTarget).toBe('unchanged');
    expect(occupied.snapshot).toBe('existing-encrypted-snapshot');
    expect(occupied.casEmptyCalls).toBe(0);

    const occupiedEmptyStr = createMemoryRestoreStorage('');
    const r2 = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: occupiedEmptyStr,
      validateRestored: () => true,
    });
    expect(r2.status).toBe('refused-occupied');
    expect(occupiedEmptyStr.snapshot).toBe('');

    const raced = createMemoryRestoreStorage();
    const origCas = raced.compareAndSwapEmpty.bind(raced);
    raced.compareAndSwapEmpty = (payload: string) => {
      raced.snapshot = 'concurrent-winner';
      return origCas(payload);
    };
    const r3 = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: raced,
      validateRestored: () => true,
    });
    expect(r3.status).toBe('refused-occupied');
    expect(r3.reason).toBe('cas-conflict');
    expect(r3.publishedAtTarget).toBe('unchanged');
    expect(r3.stagingCleaned).toBe(true);
    expect(raced.snapshot).toBe('concurrent-winner');

    // readSnapshot throws or returns invalid non-string type
    const throwingRead = createMemoryRestoreStorage();
    throwingRead.readSnapshot = () => Promise.reject(new Error('storage offline'));
    const rReadErr = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: throwingRead,
      validateRestored: () => true,
    });
    expect(rReadErr.status).toBe('ambiguous-outcome');
    expect(rReadErr.reason).toBe('target-read-failed');
    expect(rReadErr.publishedAtTarget).toBe('unknown');

    const badRead = createMemoryRestoreStorage();
    badRead.readSnapshot = (() => Promise.resolve(12345)) as unknown as AtomicRestoreStorage['readSnapshot'];
    const rBadRead = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: badRead,
      validateRestored: () => true,
    });
    expect(rBadRead.status).toBe('ambiguous-outcome');
    expect(rBadRead.reason).toBe('target-read-failed');
  });

  it('refuses dirty staging by default, cleans up only when allowStaleStagingCleanup is true, and fails closed if cleanup cannot be verified', async () => {
    const protectedStaging = createMemoryRestoreStorage(undefined, { 'active-1': 'in-flight-marker' });
    const refusedDirty = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: protectedStaging,
      validateRestored: () => true,
    });
    expect(refusedDirty.status).toBe('ambiguous-outcome');
    expect(refusedDirty.reason).toBe('interrupted-staging-cleanup-failed');
    expect(refusedDirty.stagingCleaned).toBe(false);
    expect(refusedDirty.requiresExplicitDiscard).toBe(true);
    expect(protectedStaging.clearStagingCalls).toBe(0);
    expect(protectedStaging.staging.get('active-1')).toBe('in-flight-marker');

    const recoverableStaging = createMemoryRestoreStorage(undefined, { 'stale-1': 'interrupted-marker' });
    const okReceipt = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: recoverableStaging,
      validateRestored: () => true,
      allowStaleStagingCleanup: true,
    });
    expect(okReceipt.status).toBe('published');
    expect(okReceipt.stagingCleaned).toBe(true);
    expect(okReceipt.requiresExplicitDiscard).toBe(false);
    expect(recoverableStaging.clearStagingCalls).toBeGreaterThanOrEqual(2);
    expect(recoverableStaging.staging.size).toBe(0);

    const stuckStaging = createMemoryRestoreStorage(undefined, { 'stale-2': 'interrupted-marker' });
    stuckStaging.clearStaging = () => Promise.resolve();
    const stuckReceipt = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: stuckStaging,
      validateRestored: () => true,
      allowStaleStagingCleanup: true,
    });
    expect(stuckReceipt.status).toBe('ambiguous-outcome');
    expect(stuckReceipt.reason).toBe('interrupted-staging-cleanup-failed');
    expect(stuckReceipt.stagingCleaned).toBe(false);
    expect(stuckReceipt.requiresExplicitDiscard).toBe(true);
    expect(stuckReceipt.publishedAtTarget).toBe('unchanged');
    expect(stuckStaging.casEmptyCalls).toBe(0);

    // writeStaging fails AND clearStaging throws -> ambiguous-outcome + requiresExplicitDiscard
    const brokenRollback = createMemoryRestoreStorage();
    brokenRollback.writeStaging = () => {
      brokenRollback.staging.set('partial', 'corrupt');
      return Promise.reject(new Error('quota exceeded'));
    };
    brokenRollback.clearStaging = () => Promise.reject(new Error('cannot delete'));
    const brokenReceipt = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: brokenRollback,
      validateRestored: () => true,
    });
    expect(brokenReceipt.status).toBe('ambiguous-outcome');
    expect(brokenReceipt.reason).toBe('interrupted-staging-cleanup-failed');
    expect(brokenReceipt.stagingCleaned).toBe(false);
    expect(brokenReceipt.requiresExplicitDiscard).toBe(true);
    expect(brokenRollback.casEmptyCalls).toBe(0);

    // Post-publish staging cleanup fails -> ambiguous-outcome with publishedAtTarget confirmed & requiresExplicitDiscard
    const dirtyPostPublish = createMemoryRestoreStorage();
    dirtyPostPublish.clearStaging = () => Promise.resolve();
    const dirtyPost = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: dirtyPostPublish,
      validateRestored: () => true,
    });
    expect(dirtyPost.status).toBe('ambiguous-outcome');
    expect(dirtyPost.reason).toBe('post-publish-cleanup-unverified');
    expect(dirtyPost.publishedAtTarget).toBe('confirmed');
    expect(dirtyPost.stagingCleaned).toBe(false);
    expect(dirtyPost.requiresExplicitDiscard).toBe(true);
  });

  it('reports ambiguous-outcome on CAS error, non-boolean CAS result, readback failure, or readback mismatch without deleting durable target', async () => {
    const ackFailed = createMemoryRestoreStorage();
    ackFailed.compareAndSwapEmpty = (payload: string) => {
      ackFailed.casEmptyCalls++;
      ackFailed.snapshot = payload;
      return Promise.reject(new Error('IDB transaction ack lost'));
    };
    const rErr = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: ackFailed,
      validateRestored: () => true,
    });
    expect(rErr.status).toBe('ambiguous-outcome');
    expect(rErr.reason).toBe('cas-error');
    expect(rErr.publishedAtTarget).toBe('unknown');
    expect(ackFailed.snapshot).toBe(fx.singleChainBundle.json);

    const weirdCas = createMemoryRestoreStorage();
    weirdCas.compareAndSwapEmpty = (() => Promise.resolve('ok')) as unknown as AtomicRestoreStorage['compareAndSwapEmpty'];
    const rWeird = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: weirdCas,
      validateRestored: () => true,
    });
    expect(rWeird.status).toBe('ambiguous-outcome');
    expect(rWeird.reason).toBe('cas-invalid-return');
    expect(rWeird.publishedAtTarget).toBe('unknown');

    const mismatch = createMemoryRestoreStorage();
    mismatch.compareAndSwapEmpty = () => {
      mismatch.casEmptyCalls++;
      mismatch.snapshot = 'different-bytes';
      return Promise.resolve(true);
    };
    const rMismatch = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: mismatch,
      validateRestored: () => true,
    });
    expect(rMismatch.status).toBe('ambiguous-outcome');
    expect(rMismatch.reason).toBe('readback-mismatch');
    expect(rMismatch.publishedAtTarget).toBe('unknown');
    expect(mismatch.snapshot).toBe('different-bytes');

    // Readback throws after CAS succeeded
    const readbackThrow = createMemoryRestoreStorage();
    const realRead = readbackThrow.readSnapshot.bind(readbackThrow);
    let reads = 0;
    readbackThrow.readSnapshot = () => {
      reads++;
      if (reads === 2) return Promise.reject(new Error('readback io error'));
      return realRead();
    };
    const rRbErr = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: readbackThrow,
      validateRestored: () => true,
    });
    expect(rRbErr.status).toBe('ambiguous-outcome');
    expect(rRbErr.reason).toBe('readback-failed');
    expect(rRbErr.publishedAtTarget).toBe('unknown');
  });

  it('supports idempotent retry after clean staging rollback', async () => {
    const storage = createMemoryRestoreStorage();
    const realWriteStaging = storage.writeStaging.bind(storage);
    let failOnce = true;
    storage.writeStaging = (id: string, payload: string) => {
      if (failOnce) {
        failOnce = false;
        storage.staging.set(id, 'partial');
        return Promise.reject(new Error('transient write failure'));
      }
      return realWriteStaging(id, payload);
    };

    const first = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage,
      validateRestored: () => true,
    });
    expect(first.status).toBe('refused-invalid');
    expect(first.reason).toBe('staging-write-failed');
    expect(first.stagingCleaned).toBe(true);
    expect(first.requiresExplicitDiscard).toBe(false);
    expect(first.publishedAtTarget).toBe('unchanged');
    expect(storage.snapshot).toBeUndefined();
    expect(storage.staging.size).toBe(0);

    const retry = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage,
      validateRestored: () => true,
    });
    expect(retry.status).toBe('published');
    expect(retry.publishedAtTarget).toBe('confirmed');
    expect(storage.snapshot).toBe(fx.singleChainBundle.json);
  });

  it('supports validated non-destructive merge strategy on occupied target and rejects invalid or identity-changing merges', async () => {
    const storage = createMemoryRestoreStorage(fx.singleChainBundle.json);

    // Storage without compareAndSwap refuses mergeStrategy cleanly before touching storage
    const noSwapStorage: AtomicRestoreStorage = {
      readSnapshot: () => storage.readSnapshot(),
      compareAndSwapEmpty: (payload) => storage.compareAndSwapEmpty(payload),
      writeStaging: (id, payload) => storage.writeStaging(id, payload),
      clearStaging: (id) => storage.clearStaging(id),
      verifyEmpty: () => storage.verifyEmpty(),
    };
    const unsupported = await stageAndPublishRestore(fx.twoChainBundle.json, {
      storage: noSwapStorage,
      validateRestored: () => true,
      mergeStrategy: () => fx.twoChainBundle.json,
    });
    expect(unsupported.status).toBe('refused-invalid');
    expect(unsupported.reason).toBe('merge-not-supported');

    // Merge strategy throws -> refused-invalid
    const throwingMerge = await stageAndPublishRestore(fx.twoChainBundle.json, {
      storage,
      validateRestored: () => true,
      mergeStrategy: () => {
        throw new Error('merge exploded');
      },
    });
    expect(throwingMerge.status).toBe('refused-invalid');
    expect(throwingMerge.reason).toBe('merge-validation-failed');

    // Merge strategy returns empty/malformed payload -> refused-invalid
    const badMergedJson = await stageAndPublishRestore(fx.twoChainBundle.json, {
      storage,
      validateRestored: () => true,
      mergeStrategy: () => '{bad',
    });
    expect(badMergedJson.status).toBe('refused-invalid');
    expect(badMergedJson.reason).toBe('merge-validation-failed');

    // Identity-changing merge refused without touching durable storage
    const badMerge = await stageAndPublishRestore(fx.twoChainBundle.json, {
      storage,
      validateRestored: () => true,
      mergeStrategy: () => fx.otherSellerBundle.json,
    });
    expect(badMerge.status).toBe('refused-invalid');
    expect(badMerge.reason).toBe('merge-validation-failed');
    expect(storage.snapshot).toBe(fx.singleChainBundle.json);
    expect(storage.casMergeCalls).toBe(0);

    // Merge dropping an existing bound deployment from occupied target refused!
    const storageWithTwo = createMemoryRestoreStorage(fx.twoChainBundle.json);
    const dropExistingDep = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: storageWithTwo,
      validateRestored: () => true,
      mergeStrategy: () => fx.singleChainBundle.json,
    });
    expect(dropExistingDep.status).toBe('refused-invalid');
    expect(dropExistingDep.reason).toBe('merge-validation-failed');
    expect(storageWithTwo.casMergeCalls).toBe(0);

    // This two-chain input contains the original ledger and journal but omits the existing inventory.
    const lostInventory = await stageAndPublishRestore(fx.twoChainBundle.json, {
      storage,
      validateRestored: () => true,
      mergeStrategy: () => fx.twoChainBundle.json,
    });
    expect(lostInventory.reason).toBe('merge-validation-failed');
    expect(storage.casMergeCalls).toBe(0);
    expect(storage.snapshot).toBe(fx.singleChainBundle.json);

    const mergedJson = JSON.stringify({
      ...fx.twoChainBundle.document,
      artifacts: {
        ...fx.twoChainBundle.document.artifacts,
        backupInventory: fx.singleChainBundle.document.artifacts.backupInventory,
      },
    });
    // The authenticated inventory covers only the existing chain. If authenticated, the new unbound
    // ledger downgrades a complete snapshot, which an automatic merge cannot silently approve.
    const downgraded = await stageAndPublishRestore(fx.twoChainBundle.json, {
      storage,
      verifyOptions: { inventoryPassphrase: INV_PASS },
      validateRestored: () => true,
      mergeStrategy: () => mergedJson,
    });
    expect(downgraded.reason).toBe('merge-validation-failed');
    expect(storage.casMergeCalls).toBe(0);
    expect(storage.snapshot).toBe(fx.singleChainBundle.json);
  });

  it('combines an existing encrypted ledger and inventory with the missing incoming journal', async () => {
    const { document, json } = fx.singleChainBundle;
    const { keystore, payerAttemptJournals } = document.artifacts;
    const storage = createMemoryRestoreStorage(JSON.stringify({
      ...document,
      artifacts: { ...document.artifacts, payerAttemptJournals: [] },
    }));
    const incoming = JSON.stringify({ ...document, artifacts: { keystore, payerAttemptJournals } });
    const goodMerge = await stageAndPublishRestore(incoming, {
      storage,
      verifyOptions: { inventoryPassphrase: INV_PASS },
      validateRestored: () => true,
      mergeStrategy: () => json,
    });
    expect(goodMerge.status).toBe('published');
    expect(goodMerge.mergedWithExisting).toBe(true);
    expect(goodMerge.publishedAtTarget).toBe('confirmed');
    expect(goodMerge.requiresChainReconciliation).toBe(true);
    expect(goodMerge.canSpendWithoutVerification).toBe(false);
    expect(storage.casMergeCalls).toBe(1);
    expect(storage.snapshot).toBe(json);
    expect(goodMerge.verifiedBundle?.bundle.artifacts).toEqual(document.artifacts);
    expect(goodMerge.verifiedBundle?.inventoryStatus).toBe('authenticated');
    expect(goodMerge.completeness).toBe('complete');
  });

  it('refuses to omit or replace artifacts from either side of a merge before staging', async () => {
    const { document, json } = fx.singleChainBundle;
    const { artifacts } = document;
    const ledger = artifacts.reconciliationLedgers![0]!;
    const inventory = artifacts.backupInventory!;
    const keystore = artifacts.keystore!;
    const replacementLedger = await makeEncryptedLedger(fx.sellerKeyId, SEPOLIA_CHAIN_ID);
    const partial = JSON.stringify({ ...document, artifacts: { keystore } });
    // All candidates are structurally valid for the same identity and chain.
    const candidates = [
      { payerAttemptJournals: [] },
      { reconciliationLedgers: [] },
      { reconciliationLedgers: [{ ...ledger, ...buildRecoveryArtifactRecord(ledger.filename, replacementLedger) }] },
      { reconciliationLedgers: [{ ...ledger, checkpointBlock: 5_501_000 }] },
      { backupInventory: buildRecoveryArtifactRecord(inventory.filename, inventory.payload + '\n') },
      { keystore: buildRecoveryArtifactRecord(keystore.filename, keystore.payload + '\n') },
    ];
    for (const change of candidates) {
      const merged = JSON.stringify({ ...document, artifacts: { ...artifacts, ...change } });
      await verifyRecoveryBundle(merged);
      for (const [existing, incoming] of [[partial, json], [json, partial]] as const) {
        const storage = createMemoryRestoreStorage(existing);
        const receipt = await stageAndPublishRestore(incoming, {
          storage,
          validateRestored: () => true,
          mergeStrategy: () => merged,
        });
        expect(receipt).toMatchObject({
          status: 'refused-invalid',
          reason: 'merge-validation-failed',
          mergedWithExisting: false,
          publishedAtTarget: 'unchanged',
        });
        expect(storage.snapshot).toBe(existing);
        expect(storage.writeStagingCalls).toBe(0);
        expect(storage.casMergeCalls).toBe(0);
      }
    }
  });

  it('does not reinterpret damaged recovery snapshots as opaque legacy data during a merge', async () => {
    const { document, json } = fx.singleChainBundle;
    for (const current of [
      JSON.stringify({ ...document, format: undefined }),
      JSON.stringify({ ...document, format: undefined, deployments: undefined }),
      JSON.stringify({ artifacts: document.artifacts }),
      JSON.stringify({ sellerIdentity: document.sellerIdentity }),
      JSON.stringify({ deployments: document.deployments }),
      JSON.stringify({ ...document, format: 'damaged' }),
      JSON.stringify({ ...document, sellerIdentity: {} }),
      JSON.stringify({ ...document, artifacts: null }),
      json.slice(0, -1),
    ]) {
      const storage = createMemoryRestoreStorage(current);
      const result = await stageAndPublishRestore(json, {
        storage,
        validateRestored: () => true,
        mergeStrategy: () => json,
      });
      expect(result.reason).toBe('merge-validation-failed');
      expect(storage.snapshot).toBe(current);
      expect(storage.writeStagingCalls).toBe(0);
      expect(storage.casMergeCalls).toBe(0);
    }
  });

  it('keeps explicit, validated merges available for legacy JSON without recovery fields', async () => {
    const { json } = fx.singleChainBundle;
    const storage = createMemoryRestoreStorage(JSON.stringify({ version: 0, payload: 'legacy' }));
    const result = await stageAndPublishRestore(json, {
      storage,
      validateRestored: () => true,
      mergeStrategy: () => json,
    });
    expect(result).toMatchObject({ status: 'published', mergedWithExisting: true });
    expect(storage.snapshot).toBe(json);
  });

  it('rejects getter-TOCTOU options, invalid limits, invalid storage contract, missing validator, and record/byte limits before storage access', async () => {
    const storage = createMemoryRestoreStorage();

    // Missing validator
    const noVal = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage,
      validateRestored: undefined as unknown as StagedRestoreValidator,
    });
    expect(noVal.status).toBe('refused-invalid');
    expect(noVal.reason).toBe('invalid-options');
    expect(storage.readCalls).toBe(0);

    // Invalid storage contract
    const badStorage = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: {} as AtomicRestoreStorage,
      validateRestored: () => true,
    });
    expect(badStorage.status).toBe('refused-invalid');
    expect(badStorage.reason).toBe('invalid-options');

    // Non-function mergeStrategy
    const badMergeOpt = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage,
      validateRestored: () => true,
      mergeStrategy: 'overwrite' as unknown as never,
    });
    expect(badMergeOpt.status).toBe('refused-invalid');
    expect(badMergeOpt.reason).toBe('invalid-options');

    // Getter-TOCTOU on limits
    let limitGetterHits = 0;
    const hostileLimits = { ...DEFAULT_STAGED_RESTORE_LIMITS };
    Object.defineProperty(hostileLimits, 'maxBundleBytes', {
      enumerable: true,
      get() {
        limitGetterHits++;
        return 1024;
      },
    });
    const badLim = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage,
      validateRestored: () => true,
      limits: hostileLimits,
    });
    expect(badLim.status).toBe('refused-invalid');
    expect(badLim.reason).toBe('invalid-limits');
    expect(limitGetterHits).toBe(0);

    // Limits exceeding hard upper ceilings rejected
    const hugeLim = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage,
      validateRestored: () => true,
      limits: { ...DEFAULT_STAGED_RESTORE_LIMITS, maxDeployments: 999_999 },
    });
    expect(hugeLim.status).toBe('refused-invalid');
    expect(hugeLim.reason).toBe('invalid-limits');

    // Byte limit exceeded
    const tightBytes = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage,
      validateRestored: () => true,
      limits: { ...DEFAULT_STAGED_RESTORE_LIMITS, maxBundleBytes: 64 },
    });
    expect(tightBytes.status).toBe('refused-invalid');
    expect(tightBytes.reason).toBe('resource-limit-exceeded');

    // Record limit exceeded (2 deployments > maxDeployments: 1)
    const tightDeps = await stageAndPublishRestore(fx.twoChainBundle.json, {
      storage,
      validateRestored: () => true,
      limits: { ...DEFAULT_STAGED_RESTORE_LIMITS, maxDeployments: 1 },
    });
    expect(tightDeps.status).toBe('refused-invalid');
    expect(tightDeps.reason).toBe('resource-limit-exceeded');
    expect(storage.readCalls).toBe(0);

    // Hostile Proxy throwing in ownKeys trap as options
    const throwingOpts = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('options trap boom');
        },
      },
    );
    const badProxy = await stageAndPublishRestore(fx.singleChainBundle.json, throwingOpts as unknown as never);
    expect(badProxy.status).toBe('refused-invalid');
    expect(badProxy.reason).toBe('invalid-options');

    // Storage adapter with non-boolean verifyEmpty or dirty readStaging while verifyEmpty returns true
    const lyingStaging = createMemoryRestoreStorage(undefined, { residual: 'marker' });
    lyingStaging.verifyEmpty = () => Promise.resolve(true);
    const lyingClean = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: lyingStaging,
      validateRestored: () => true,
      allowStaleStagingCleanup: true,
    });
    expect(lyingClean.status).toBe('published');
    expect(lyingStaging.clearStagingCalls).toBeGreaterThanOrEqual(2);

    const badVerifyEmpty = createMemoryRestoreStorage();
    badVerifyEmpty.verifyEmpty = (() => Promise.resolve('not-bool')) as unknown as AtomicRestoreStorage['verifyEmpty'];
    const badVe = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: badVerifyEmpty,
      validateRestored: () => true,
    });
    expect(badVe.status).toBe('ambiguous-outcome');
    expect(badVe.reason).toBe('target-read-failed');
    expect(badVe.requiresExplicitDiscard).toBe(false);
    expect(badVerifyEmpty.clearStagingCalls).toBe(0);
    expect(badVerifyEmpty.writeStagingCalls).toBe(0);

    // Merge on occupied non-v1 snapshot succeeds when mergeStrategy produces a valid v1 bundle, and respects post-merge validator
    const legacyOccupied = createMemoryRestoreStorage('legacy-opaque-blob');
    let validateCount = 0;
    const postMergeRejected = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: legacyOccupied,
      validateRestored: () => {
        validateCount++;
        return validateCount === 1; // accept incoming, reject merged
      },
      mergeStrategy: () => fx.singleChainBundle.json,
    });
    expect(postMergeRejected.status).toBe('refused-invalid');
    expect(postMergeRejected.reason).toBe('merge-validation-failed');
    expect(legacyOccupied.snapshot).toBe('legacy-opaque-blob');

    const legacyMerged = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: legacyOccupied,
      validateRestored: () => true,
      mergeStrategy: () => fx.singleChainBundle.json,
    });
    expect(legacyMerged.status).toBe('published');
    expect(legacyMerged.mergedWithExisting).toBe(true);
    expect(legacyOccupied.snapshot).toBe(fx.singleChainBundle.json);

    // Getter-TOCTOU on storage methods: each method property is read once at admission, and throwing getters fail closed
    const backing = createMemoryRestoreStorage();
    let readSnapshotGetterCalls = 0;
    const toctouStorage: AtomicRestoreStorage = {
      get readSnapshot() {
        readSnapshotGetterCalls++;
        if (readSnapshotGetterCalls > 1) return () => Promise.resolve('forged-on-second-read');
        return () => backing.readSnapshot();
      },
      compareAndSwapEmpty: (payload) => backing.compareAndSwapEmpty(payload),
      writeStaging: (id, payload) => backing.writeStaging(id, payload),
      clearStaging: (id) => backing.clearStaging(id),
      verifyEmpty: () => backing.verifyEmpty(),
    };
    const snapshotted = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: toctouStorage,
      validateRestored: () => true,
    });
    expect(snapshotted.status).toBe('published');
    expect(readSnapshotGetterCalls).toBe(1);

    const throwingStorageGetter = {
      get readSnapshot(): never {
        throw new Error('storage getter boom');
      },
    };
    const badGetterStorage = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: throwingStorageGetter as unknown as AtomicRestoreStorage,
      validateRestored: () => true,
    });
    expect(badGetterStorage.status).toBe('refused-invalid');
    expect(badGetterStorage.reason).toBe('invalid-options');
  });

  it('uses unique per-attempt stagingIds, snapshots verifyOptions inside try/catch, and enforces merge artifact/version preservation', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const store = createMemoryRestoreStorage();
      const origWrite = store.writeStaging.bind(store);
      store.writeStaging = (id, payload) => {
        ids.push(id);
        return origWrite(id, payload);
      };
      const r = await stageAndPublishRestore(fx.singleChainBundle.json, {
        storage: store,
        validateRestored: () => true,
      });
      expect(r.status).toBe('published');
    }
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);

    // Throwing verifyOptions getter fails closed as invalid-options instead of throwing synchronously
    const badVerifyOpts = {
      get allowedChainIds(): never {
        throw new Error('verifyOptions getter boom');
      },
    };
    const badOptsReceipt = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: createMemoryRestoreStorage(),
      validateRestored: () => true,
      verifyOptions: badVerifyOpts,
    });
    expect(badOptsReceipt.status).toBe('refused-invalid');
    expect(badOptsReceipt.reason).toBe('invalid-options');

    // Merge cannot drop an existing reconciliation ledger even when deployments match
    const occupiedTwo = createMemoryRestoreStorage(fx.twoChainBundle.json);
    const partialIncoming = createRecoveryBundle({
      createdAt: CREATED_AT,
      recordedOrigin: ORIGIN_A,
      deployments: fx.twoChainBundle.document.deployments,
      keystore: { filename: 'ghostpay-keystore.json', payload: fx.keystorePayload },
    });
    const droppedArtifact = await stageAndPublishRestore(partialIncoming.json, {
      storage: occupiedTwo,
      validateRestored: () => true,
      mergeStrategy: () => partialIncoming.json,
    });
    expect(droppedArtifact.status).toBe('refused-invalid');
    expect(droppedArtifact.reason).toBe('merge-validation-failed');
    expect(occupiedTwo.snapshot).toBe(fx.twoChainBundle.json);

    // Merge refuses an existing v1 recovery bundle whose nested attempt journal uses an unknown future version
    const futureNested = JSON.parse(fx.singleChainBundle.json) as {
      artifacts: { payerAttemptJournals: Array<{ filename: string; payload: string }> };
    };
    const origJournal = futureNested.artifacts.payerAttemptJournals[0]!;
    futureNested.artifacts.payerAttemptJournals[0] = buildRecoveryArtifactRecord(
      origJournal.filename,
      origJournal.payload.replace('.v1.', '.v9.'),
    );
    const occupiedFutureNested = createMemoryRestoreStorage(JSON.stringify(futureNested));
    const overwritten = await stageAndPublishRestore(fx.singleChainBundle.json, {
      storage: occupiedFutureNested,
      validateRestored: () => true,
      mergeStrategy: () => fx.singleChainBundle.json,
    });
    expect(overwritten.status).toBe('refused-invalid');
    expect(overwritten.reason).toBe('merge-validation-failed');
    expect(overwritten.errorCode).toBe('BUNDLE_ARTIFACT_INVALID');
  });
});
