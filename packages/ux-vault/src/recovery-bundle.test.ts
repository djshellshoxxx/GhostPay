import { encodeMetaAddress, generateKeySet } from '@ghostpay/core-crypto';
import { canonicalize, signerPublicKeyHex } from '@ghostpay/invoice-schema';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { sha256 } from '@noble/hashes/sha2.js';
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
  CANONICAL_RECOVERY_ANNOUNCER,
  RECOVERY_BUNDLE_FORMAT,
  RECOVERY_BUNDLE_LIMITS,
  RECOVERY_BUNDLE_VERSION,
  RecoveryBundleError,
  buildRecoveryArtifactRecord,
  computeReconstructionPlan,
  computeRecoveryBundleDigest,
  createRecoveryBundle,
  deriveSellerIdentityFromKeystore,
  publicKeyFingerprint,
  verifyRecoveryBundle,
  type RecoveryBundleDocument,
  type RecoveryDeploymentBinding,
} from './recovery-bundle.js';

const FAST_N = 1 << 14;
const PASS = 'cobalt-lantern-cedar-harbor-river-stone';
const INV_PASS = 'velvet-orchard-quartz-meadow-breeze-flint';
const CREATED_AT = '2026-12-25T03:00:00Z';
const SEPOLIA_CHAIN_ID = 11155111;
const BASE_SEPOLIA_CHAIN_ID = 84532;
const ROUTER_SEPOLIA = '0x1111111111111111111111111111111111111111';
const ROUTER_BASE = '0x2222222222222222222222222222222222222222';
const MANIFEST_DIGEST_SEPOLIA = `0x${'ab'.repeat(32)}`;
const MANIFEST_DIGEST_BASE = `0x${'cd'.repeat(32)}`;
const ORIGIN_A = 'https://origin-a.ghostpay.test';
const ORIGIN_B = 'https://origin-b.ghostpay.test';

const keystoreApi = createKeystoreApi();
const reconciliationApi = createReconciliationApi();

function deterministicRng(seedByte: number) {
  let ctr = seedByte;
  return {
    getRandomValues: <T extends ArrayBufferView | null>(out: T): T => {
      if (out !== null) {
        const view = new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
        for (let i = 0; i < view.length; i++) view[i] = (ctr++ * 37 + 17) & 0xff;
      }
      return out;
    },
  };
}

function makeSellerMaterial(seedByte: number) {
  const keys = generateKeySet(deterministicRng(seedByte));
  const signerKeys = generateKeySet(deterministicRng(seedByte + 41));
  const metaAddress = encodeMetaAddress({
    spendingPublicKey: keys.spendingPublicKey,
    viewingPublicKey: keys.viewingPublicKey,
  });
  const spendingPubHex = bytesToHex(keys.spendingPublicKey);
  const viewingPubHex = bytesToHex(keys.viewingPublicKey);
  const signerPubHex = signerPublicKeyHex(signerKeys.spendingSecret);
  const sellerKeyId = checkpointKeyId(spendingPubHex, viewingPubHex);
  return {
    keys,
    metaAddress,
    spendingPubHex,
    viewingPubHex,
    signerPubHex,
    signingSecret: signerKeys.spendingSecret,
    sellerKeyId,
  };
}

function makeMemoryReconciliationStore(): ReconciliationVaultStore {
  const data = new Map<string, string>();
  return {
    read: (key) => Promise.resolve(data.get(key) ?? null),
    compareAndSwap: (key, expected, next, guard) => {
      guard();
      if ((data.get(key) ?? null) !== expected) return Promise.resolve(false);
      data.set(key, next);
      return Promise.resolve(true);
    },
  };
}

async function makeEncryptedKeystore(seller: ReturnType<typeof makeSellerMaterial>, passphrase = PASS): Promise<string> {
  return keystoreApi.encryptKeystore(
    {
      spendingKey: seller.keys.spendingSecret,
      viewingKey: seller.keys.viewingSecret,
      signingKey: seller.signingSecret,
    },
    { metaAddress: seller.metaAddress, signer: seller.signerPubHex },
    passphrase,
    { N: FAST_N },
  );
}

function makeStructuralKeystore(seller: ReturnType<typeof makeSellerMaterial>): string {
  return JSON.stringify(
    {
      v: 1,
      kdf: 'scrypt',
      kdfParams: { N: FAST_N, r: 1, p: 1, salt: '11'.repeat(16) },
      cipher: 'AES-256-GCM',
      iv: '22'.repeat(12),
      meta: { metaAddress: seller.metaAddress, signer: seller.signerPubHex },
      ciphertext: '33'.repeat(64),
    },
    null,
    2,
  );
}

/** Authentic Spec 19 inventory envelope with r=1, p=1 for fast test decryption under v8 coverage. */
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

async function makeEncryptedReconciliation(sellerKeyId: string, chainId: number): Promise<string> {
  const store = makeMemoryReconciliationStore();
  const vault = new reconciliationApi.ReconciliationVault(store, { sellerKeyId, chainId }, () => undefined);
  await vault.unlock(new Uint8Array(32).fill(0x44));
  await vault.clearRecords();
  const exported = await vault.exportEncrypted();
  vault.lock();
  return exported;
}

function makeEncryptedAttemptJournal(fillHex = 'a5'): string {
  return `${ATTEMPT_JOURNAL_V1_DOMAIN}${fillHex.repeat(60)}`;
}

async function errorCodeOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return 'NO_ERROR';
  } catch (error) {
    if (error instanceof RecoveryBundleError) return error.code;
    return `UNEXPECTED:${(error as Error).name}:${(error as Error).message}`;
  }
}

function syncErrorCodeOf(fn: () => unknown): string {
  try {
    fn();
    return 'NO_ERROR';
  } catch (error) {
    if (error instanceof RecoveryBundleError) return error.code;
    return `UNEXPECTED:${(error as Error).name}:${(error as Error).message}`;
  }
}

interface SharedFixture {
  readonly seller: ReturnType<typeof makeSellerMaterial>;
  readonly otherSeller: ReturnType<typeof makeSellerMaterial>;
  readonly deployments: readonly RecoveryDeploymentBinding[];
  readonly keystorePayload: string;
  readonly otherKeystorePayload: string;
  readonly sepoliaLedgerPayload: string;
  readonly baseLedgerPayload: string;
  readonly foreignLedgerPayload: string;
  readonly attemptJournalPayload: string;
  readonly backupInventoryPayload: string;
  readonly noJournalInventoryPayload: string;
  readonly foreignMetaInventoryPayload: string;
  readonly created: ReturnType<typeof createRecoveryBundle>;
}

describe('portable recovery bundle v1', () => {
  let fx: SharedFixture;

  beforeAll(async () => {
    const seller = makeSellerMaterial(1);
    const otherSeller = makeSellerMaterial(55);
    const keystorePayload = await makeEncryptedKeystore(seller);
    const otherKeystorePayload = makeStructuralKeystore(otherSeller);
    const sepoliaLedgerPayload = await makeEncryptedReconciliation(seller.sellerKeyId, SEPOLIA_CHAIN_ID);
    const baseLedgerPayload = await makeEncryptedReconciliation(seller.sellerKeyId, BASE_SEPOLIA_CHAIN_ID);
    const foreignLedgerPayload = await makeEncryptedReconciliation(otherSeller.sellerKeyId, SEPOLIA_CHAIN_ID);
    const attemptJournalPayload = makeEncryptedAttemptJournal();

    const ksEntry = buildInventoryEntry({
      id: '001-keystore',
      kind: 'seller-keystore-v1',
      filename: 'ghostpay-keystore.json',
      bytes: utf8ToBytes(keystorePayload),
      metaAddress: seller.metaAddress,
      required: true,
    });
    const sepoliaEntry = buildInventoryEntry({
      id: '002-ledger-sepolia',
      kind: 'reconciliation-vault-v1',
      filename: 'ghostpay-reconciliation-11155111.json',
      bytes: utf8ToBytes(sepoliaLedgerPayload),
      chainId: SEPOLIA_CHAIN_ID,
      required: true,
    });
    const baseEntry = buildInventoryEntry({
      id: '003-ledger-base',
      kind: 'reconciliation-vault-v1',
      filename: 'ghostpay-reconciliation-84532.json',
      bytes: utf8ToBytes(baseLedgerPayload),
      chainId: BASE_SEPOLIA_CHAIN_ID,
      required: true,
    });
    const attemptEntry = buildInventoryEntry({
      id: '004-attempts',
      kind: 'payment-journal-v1',
      filename: 'ghostpay-wallet-attempts.txt',
      bytes: utf8ToBytes(attemptJournalPayload),
      required: true,
    });

    const backupInventoryPayload = await sealFastInventory(
      createBackupInventory({
        sessionProfile: 'standard',
        createdAt: CREATED_AT,
        entries: [ksEntry, sepoliaEntry, baseEntry, attemptEntry],
      }),
    );

    const noJournalInventoryPayload = await sealFastInventory(
      createBackupInventory({
        sessionProfile: 'standard',
        createdAt: CREATED_AT,
        entries: [ksEntry, sepoliaEntry],
      }),
    );

    const foreignMetaInventoryPayload = await sealFastInventory(
      createBackupInventory({
        sessionProfile: 'standard',
        createdAt: CREATED_AT,
        entries: [
          buildInventoryEntry({
            id: '001-keystore',
            kind: 'seller-keystore-v1',
            filename: 'ghostpay-keystore.json',
            bytes: utf8ToBytes(keystorePayload),
            metaAddress: otherSeller.metaAddress,
          }),
        ],
      }),
    );

    const deployments: readonly RecoveryDeploymentBinding[] = [
      {
        chainId: SEPOLIA_CHAIN_ID,
        announcer: CANONICAL_RECOVERY_ANNOUNCER,
        router: ROUTER_SEPOLIA,
        deploymentBlock: 5_000_000,
        manifestDigest: MANIFEST_DIGEST_SEPOLIA,
      },
      {
        chainId: BASE_SEPOLIA_CHAIN_ID,
        announcer: CANONICAL_RECOVERY_ANNOUNCER,
        router: ROUTER_BASE,
        deploymentBlock: 10_000_000,
        manifestDigest: MANIFEST_DIGEST_BASE,
      },
    ];

    const created = createRecoveryBundle({
      createdAt: CREATED_AT,
      recordedOrigin: ORIGIN_A,
      deployments,
      keystore: { filename: 'ghostpay-keystore.json', payload: keystorePayload },
      backupInventory: { filename: 'ghostpay-backup-inventory.json', payload: backupInventoryPayload },
      reconciliationLedgers: [
        {
          filename: 'ghostpay-reconciliation-11155111.json',
          chainId: SEPOLIA_CHAIN_ID,
          payload: sepoliaLedgerPayload,
          checkpointBlock: 5_001_500,
        },
        {
          filename: 'ghostpay-reconciliation-84532.json',
          chainId: BASE_SEPOLIA_CHAIN_ID,
          payload: baseLedgerPayload,
          checkpointBlock: 10_000_050,
        },
      ],
      payerAttemptJournals: [{ filename: 'ghostpay-wallet-attempts.txt', payload: attemptJournalPayload }],
    });

    fx = {
      seller,
      otherSeller,
      deployments,
      keystorePayload,
      otherKeystorePayload,
      sepoliaLedgerPayload,
      baseLedgerPayload,
      foreignLedgerPayload,
      attemptJournalPayload,
      backupInventoryPayload,
      noJournalInventoryPayload,
      foreignMetaInventoryPayload,
      created,
    };
  }, 60_000);

  it('derives deterministic public key fingerprints and seller identity from a verified keystore', () => {
    const identity = deriveSellerIdentityFromKeystore(fx.keystorePayload);

    // Independently hand-derived SHA-256 over the 33-byte compressed public key points.
    const expectedSpendFp = `0x${bytesToHex(sha256(fx.seller.keys.spendingPublicKey))}`;
    const expectedViewFp = `0x${bytesToHex(sha256(fx.seller.keys.viewingPublicKey))}`;
    const expectedSignerFp = `0x${bytesToHex(sha256(hexToBytes(fx.seller.signerPubHex)))}`;

    expect(publicKeyFingerprint(fx.seller.spendingPubHex)).toBe(expectedSpendFp);
    expect(publicKeyFingerprint(fx.seller.viewingPubHex)).toBe(expectedViewFp);
    expect(publicKeyFingerprint(fx.seller.signerPubHex)).toBe(expectedSignerFp);
    expect(identity).toEqual({
      sellerKeyId: fx.seller.sellerKeyId,
      metaAddress: fx.seller.metaAddress,
      spendingPublicKeyFingerprint: expectedSpendFp,
      viewingPublicKeyFingerprint: expectedViewFp,
      signerPublicKeyFingerprint: expectedSignerFp,
    });
    expect(Object.isFrozen(identity)).toBe(true);
    expect(syncErrorCodeOf(() => publicKeyFingerprint(fx.seller.spendingPubHex.toUpperCase()))).toBe('BUNDLE_INVALID_IDENTITY');
    expect(syncErrorCodeOf(() => publicKeyFingerprint(`02${'00'.repeat(32)}`))).toBe('BUNDLE_INVALID_IDENTITY');
    expect(syncErrorCodeOf(() => deriveSellerIdentityFromKeystore('not-json'))).toBe('BUNDLE_ARTIFACT_INVALID');
  });

  it('preserves one leading BOM and the physical byte limit of a selected keystore file', async () => {
    const limit = keystoreApi.MAX_KEYSTORE_BYTES;
    const payload = '\uFEFF' + fx.keystorePayload.padEnd(limit - 3);
    const input = { createdAt: CREATED_AT, recordedOrigin: ORIGIN_A, deployments: fx.deployments };
    expect(utf8ToBytes(payload).byteLength).toBe(limit);
    expect(() => keystoreApi.validateKeystoreEnvelope(payload)).toThrow();
    expect(syncErrorCodeOf(() => deriveSellerIdentityFromKeystore(payload))).toBe('BUNDLE_ARTIFACT_INVALID');
    const created = createRecoveryBundle({ ...input, keystore: { payload } });
    const verified = await verifyRecoveryBundle(created.json);
    expect(verified.sellerIdentity).toEqual(deriveSellerIdentityFromKeystore(fx.keystorePayload));
    expect(verified.bundle.artifacts.keystore).toMatchObject({
      payload, byteLength: limit, sha256: '0x' + bytesToHex(sha256(utf8ToBytes(payload))),
    });

    for (const invalid of [payload + ' ', '\uFEFF\uFEFF' + fx.keystorePayload, ' \uFEFF' + fx.keystorePayload]) {
      const keystore = buildRecoveryArtifactRecord('ghostpay-keystore.json', invalid);
      expect(syncErrorCodeOf(() => createRecoveryBundle({ ...input, keystore: { payload: invalid } })))
        .toBe('BUNDLE_ARTIFACT_INVALID');
      expect(await errorCodeOf(() => verifyRecoveryBundle({ ...created.document, artifacts: { keystore } })))
        .toBe('BUNDLE_ARTIFACT_INVALID');
    }
  });

  it('creates and verifies a complete bundle with authenticated backup inventory and deterministic reconstruction plans', async () => {
    expect(fx.created.document.format).toBe(RECOVERY_BUNDLE_FORMAT);
    expect(fx.created.document.version).toBe(RECOVERY_BUNDLE_VERSION);
    expect(fx.created.bundleDigest).toBe(computeRecoveryBundleDigest(fx.created.document));
    expect(fx.created.document.deployments.map((d) => d.chainId)).toEqual([BASE_SEPOLIA_CHAIN_ID, SEPOLIA_CHAIN_ID]);

    // Also verifies Date createdAt normalization and explicit matching sellerIdentity
    const fromDate = createRecoveryBundle({
      createdAt: new Date('2026-12-25T03:00:00.789Z'),
      recordedOrigin: ORIGIN_A,
      deployments: fx.deployments,
      sellerIdentity: fx.created.document.sellerIdentity,
      keystore: { payload: fx.keystorePayload },
    });
    expect(fromDate.document.createdAt).toBe(CREATED_AT);

    const verifiedUnverifiedCp = await verifyRecoveryBundle(fx.created.json, {
      targetOrigin: ORIGIN_A,
      inventoryPassphrase: INV_PASS,
    });
    expect(verifiedUnverifiedCp.completeness).toBe('complete');
    expect(verifiedUnverifiedCp.requiredActions).toEqual(['full-chain-rescan', 'reconcile-chain-state']);
    expect(verifiedUnverifiedCp.reconstructionPlans.every((p) => p.requiresFullChainRescan && p.startBlock === p.deploymentBlock && p.reason === 'missing-checkpoint')).toBe(true);

    const verified = await verifyRecoveryBundle(fx.created.json, {
      targetOrigin: ORIGIN_A,
      inventoryPassphrase: INV_PASS,
      verifiedCheckpoints: {
        [BASE_SEPOLIA_CHAIN_ID]: 10_000_050,
        [SEPOLIA_CHAIN_ID]: 5_001_500,
      },
    });

    expect(verified.completeness).toBe('complete');
    expect(verified.missingArtifacts).toEqual([]);
    expect(verified.reconstructableFromChain).toBe(true);
    expect(verified.inventoryStatus).toBe('authenticated');
    expect(verified.requiredActions).toEqual(['reconcile-chain-state']);
    expect(verified.originMigration).toEqual({
      recordedOrigin: ORIGIN_A,
      targetOrigin: ORIGIN_A,
      migrated: false,
      offlineTarget: false,
    });
    expect(verified.bundleDigest).toBe(fx.created.bundleDigest);
    expect(Object.isFrozen(verified)).toBe(true);

    // Base Sepolia finalityDepth=100; checkpoint=10_000_050 clamps safely to deploymentBlock=10_000_000.
    // Ethereum Sepolia finalityDepth=64; checkpoint=5_001_500 -> safe floor = 5_001_436.
    expect(verified.reconstructionPlans).toEqual([
      {
        chainId: BASE_SEPOLIA_CHAIN_ID,
        announcer: CANONICAL_RECOVERY_ANNOUNCER,
        router: ROUTER_BASE,
        deploymentBlock: 10_000_000,
        startBlock: 10_000_000,
        checkpointBlock: 10_000_050,
        finalityMargin: 100,
        hasReconciliationLedger: true,
        requiresFullChainRescan: false,
        reason: 'checkpoint-floor-with-finality-margin',
        manifestDigest: MANIFEST_DIGEST_BASE,
      },
      {
        chainId: SEPOLIA_CHAIN_ID,
        announcer: CANONICAL_RECOVERY_ANNOUNCER,
        router: ROUTER_SEPOLIA,
        deploymentBlock: 5_000_000,
        startBlock: 5_001_436,
        checkpointBlock: 5_001_500,
        finalityMargin: 64,
        hasReconciliationLedger: true,
        requiresFullChainRescan: false,
        reason: 'checkpoint-floor-with-finality-margin',
        manifestDigest: MANIFEST_DIGEST_SEPOLIA,
      },
    ]);
  });

  it('never silently claims completeness when backup inventory is present but unauthenticated', async () => {
    const verified = await verifyRecoveryBundle(fx.created.json, { targetOrigin: ORIGIN_A });
    expect(verified.inventoryStatus).toBe('header-only');
    expect(verified.completeness).toBe('partial-recoverable');
    expect(verified.reconstructableFromChain).toBe(true);
    expect(verified.requiredActions).toContain('authenticate-backup-inventory');
  });

  it('handles incomplete local records: keystore-only backup computes full-chain rescan from deploymentBlock', async () => {
    const created = createRecoveryBundle({
      createdAt: CREATED_AT,
      recordedOrigin: ORIGIN_A,
      deployments: [
        {
          chainId: SEPOLIA_CHAIN_ID,
          announcer: CANONICAL_RECOVERY_ANNOUNCER,
          router: ROUTER_SEPOLIA,
          deploymentBlock: 6_123_456,
        },
      ],
      keystore: { payload: fx.keystorePayload },
    });

    const verified = await verifyRecoveryBundle(created.json);
    expect(verified.completeness).toBe('partial-recoverable');
    expect(verified.reconstructableFromChain).toBe(true);
    expect(verified.inventoryStatus).toBe('absent');
    expect(verified.missingArtifacts).toEqual([
      'backup-inventory',
      'payer-attempt-journal',
      `reconciliation-ledger:${SEPOLIA_CHAIN_ID}`,
    ]);
    expect(verified.requiredActions).toEqual([
      'full-chain-rescan',
      'reconcile-chain-state',
      'verify-pending-payer-attempts',
    ]);
    expect(verified.reconstructionPlans).toEqual([
      {
        chainId: SEPOLIA_CHAIN_ID,
        announcer: CANONICAL_RECOVERY_ANNOUNCER,
        router: ROUTER_SEPOLIA,
        deploymentBlock: 6_123_456,
        startBlock: 6_123_456,
        checkpointBlock: null,
        finalityMargin: 64,
        hasReconciliationLedger: false,
        requiresFullChainRescan: true,
        reason: 'missing-reconciliation-ledger',
      },
    ]);
  });

  it('handles incomplete local records: missing reconciliation ledger on one chain while keeping intact chain checkpoint', async () => {
    const partial = createRecoveryBundle({
      createdAt: CREATED_AT,
      recordedOrigin: ORIGIN_A,
      deployments: fx.deployments,
      keystore: { filename: 'ghostpay-keystore.json', payload: fx.keystorePayload },
      backupInventory: { filename: 'ghostpay-backup-inventory.json', payload: fx.backupInventoryPayload },
      reconciliationLedgers: [
        {
          filename: 'ghostpay-reconciliation-11155111.json',
          chainId: SEPOLIA_CHAIN_ID,
          payload: fx.sepoliaLedgerPayload,
          checkpointBlock: 5_002_000,
        },
      ],
      payerAttemptJournals: [{ filename: 'ghostpay-wallet-attempts.txt', payload: fx.attemptJournalPayload }],
    });

    const verified = await verifyRecoveryBundle(partial.json, { inventoryPassphrase: INV_PASS });
    expect(verified.completeness).toBe('partial-recoverable');
    expect(verified.reconstructableFromChain).toBe(true);
    expect(verified.missingArtifacts).toContain(`reconciliation-ledger:${BASE_SEPOLIA_CHAIN_ID}`);
    expect(verified.missingArtifacts).toContain('inventory-entry:003-ledger-base:reconciliation-vault-v1');
    expect(verified.requiredActions).toContain('full-chain-rescan');

    const basePlan = verified.reconstructionPlans.find((p) => p.chainId === BASE_SEPOLIA_CHAIN_ID);
    const sepoliaPlan = verified.reconstructionPlans.find((p) => p.chainId === SEPOLIA_CHAIN_ID);
    expect(basePlan?.requiresFullChainRescan).toBe(true);
    expect(basePlan?.startBlock).toBe(10_000_000);
    // Outer ledger.checkpointBlock is unauthenticated and must not suppress a full chain rescan on its own.
    expect(sepoliaPlan?.requiresFullChainRescan).toBe(true);
    expect(sepoliaPlan?.startBlock).toBe(5_000_000);
    expect(sepoliaPlan?.reason).toBe('missing-checkpoint');
  });

  it('handles incomplete local records: missing payer attempt journal flags verification action', async () => {
    const partial = createRecoveryBundle({
      createdAt: CREATED_AT,
      recordedOrigin: ORIGIN_A,
      deployments: [fx.deployments[0]!],
      keystore: { filename: 'ghostpay-keystore.json', payload: fx.keystorePayload },
      backupInventory: { filename: 'ghostpay-backup-inventory.json', payload: fx.noJournalInventoryPayload },
      reconciliationLedgers: [
        {
          filename: 'ghostpay-reconciliation-11155111.json',
          chainId: SEPOLIA_CHAIN_ID,
          payload: fx.sepoliaLedgerPayload,
        },
      ],
    });

    const verified = await verifyRecoveryBundle(partial.json, { inventoryPassphrase: INV_PASS });
    expect(verified.completeness).toBe('partial-recoverable');
    expect(verified.missingArtifacts).toEqual(['payer-attempt-journal']);
    expect(verified.requiredActions).toContain('verify-pending-payer-attempts');
    expect(verified.reconstructionPlans[0]?.requiresFullChainRescan).toBe(true);
    expect(verified.reconstructionPlans[0]?.reason).toBe('missing-checkpoint');
    expect(verified.reconstructionPlans[0]?.startBlock).toBe(5_000_000);
  });

  it('marks a bundle without an encrypted keystore as unrecoverable without silently claiming chain reconstructability', async () => {
    const identity = deriveSellerIdentityFromKeystore(fx.keystorePayload);
    const created = createRecoveryBundle({
      createdAt: CREATED_AT,
      recordedOrigin: ORIGIN_A,
      sellerIdentity: identity,
      deployments: [fx.deployments[0]!],
    });

    const verified = await verifyRecoveryBundle(created.json);
    expect(verified.completeness).toBe('unrecoverable');
    expect(verified.reconstructableFromChain).toBe(false);
    expect(verified.missingArtifacts).toContain('keystore');
    expect(verified.requiredActions).toContain('provide-encrypted-keystore');
  });

  it('verifies cross-origin restoration onto a new HTTPS origin and offline file:// while preserving wallet and deployment bindings', async () => {
    const migratedHttps = await verifyRecoveryBundle(fx.created.json, {
      targetOrigin: ORIGIN_B,
      inventoryPassphrase: INV_PASS,
    });
    expect(migratedHttps.completeness).toBe('complete');
    expect(migratedHttps.originMigration).toEqual({
      recordedOrigin: ORIGIN_A,
      targetOrigin: ORIGIN_B,
      migrated: true,
      offlineTarget: false,
    });
    expect(migratedHttps.sellerIdentity).toEqual(fx.created.document.sellerIdentity);
    expect(migratedHttps.deployments).toEqual(fx.created.document.deployments);

    const migratedOffline = await verifyRecoveryBundle(fx.created.json, {
      targetOrigin: 'file://',
      inventoryPassphrase: INV_PASS,
    });
    expect(migratedOffline.completeness).toBe('complete');
    expect(migratedOffline.originMigration).toEqual({
      recordedOrigin: ORIGIN_A,
      targetOrigin: 'file://',
      migrated: true,
      offlineTarget: true,
    });
    expect(migratedOffline.sellerIdentity).toEqual(fx.created.document.sellerIdentity);
    expect(migratedOffline.deployments).toEqual(fx.created.document.deployments);
  });

  it('supports forced full rescan, override-only checkpoints, and conservative checkpoint minimums in computeReconstructionPlan', async () => {
    const verified = await verifyRecoveryBundle(fx.created.json);

    const forced = computeReconstructionPlan(verified, { forceFullRescan: true });
    expect(forced.every((p) => p.requiresFullChainRescan && p.startBlock === p.deploymentBlock && p.reason === 'forced-full-rescan')).toBe(true);

    const conservative = computeReconstructionPlan(verified, {
      verifiedCheckpoints: { [SEPOLIA_CHAIN_ID]: 5_000_500 },
    });
    const sepolia = conservative.find((p) => p.chainId === SEPOLIA_CHAIN_ID);
    expect(sepolia?.checkpointBlock).toBe(5_000_500);
    expect(sepolia?.startBlock).toBe(5_000_500 - 64);

    // Checkpoint override below deploymentBlock falls back safely to missing-checkpoint full rescan
    const staleOverride = computeReconstructionPlan(verified.bundle, {
      verifiedCheckpoints: { [SEPOLIA_CHAIN_ID]: 100 },
    });
    const staleSepolia = staleOverride.find((p) => p.chainId === SEPOLIA_CHAIN_ID);
    expect(staleSepolia?.requiresFullChainRescan).toBe(true);
    expect(staleSepolia?.startBlock).toBe(5_000_000);

    // Ledger without embedded checkpoint uses verifiedCheckpoints override when provided
    const noEmbeddedCp = createRecoveryBundle({
      createdAt: CREATED_AT,
      recordedOrigin: ORIGIN_A,
      deployments: [fx.deployments[0]!],
      keystore: { payload: fx.keystorePayload },
      reconciliationLedgers: [{ chainId: SEPOLIA_CHAIN_ID, payload: fx.sepoliaLedgerPayload }],
    });
    const fromOverrideOnly = computeReconstructionPlan(noEmbeddedCp.document, {
      verifiedCheckpoints: { [SEPOLIA_CHAIN_ID]: 5_000_200 },
    });
    expect(fromOverrideOnly[0]?.startBlock).toBe(5_000_200 - 64);
    expect(fromOverrideOnly[0]?.requiresFullChainRescan).toBe(false);

    // Invalid verifiedCheckpoints options rejected fail-closed
    expect(syncErrorCodeOf(() => computeReconstructionPlan(verified, { forceFullRescan: 'yes' as unknown as boolean }))).toBe('BUNDLE_MALFORMED');
    expect(syncErrorCodeOf(() => computeReconstructionPlan(verified, { verifiedCheckpoints: { bad: 1 } as unknown as Record<number, number> }))).toBe('BUNDLE_MALFORMED');
  });

  it('rejects deployment binding mismatches, non-canonical announcers, case-non-strict hex, unsafe blocks, unknown chains, and duplicate chainIds', async () => {
    expect(
      await errorCodeOf(() =>
        verifyRecoveryBundle(fx.created.json, {
          expectedDeployments: [
            {
              chainId: SEPOLIA_CHAIN_ID,
              announcer: CANONICAL_RECOVERY_ANNOUNCER,
              router: '0x9999999999999999999999999999999999999999',
              deploymentBlock: 5_000_000,
              manifestDigest: MANIFEST_DIGEST_SEPOLIA,
            },
          ],
        }),
      ),
    ).toBe('BUNDLE_DEPLOYMENT_MISMATCH');

    const upperRouter = JSON.parse(fx.created.json) as { deployments: Array<Record<string, unknown>> };
    upperRouter.deployments[0]!['router'] = '0xAbCdEf2222222222222222222222222222222222';
    expect(await errorCodeOf(() => verifyRecoveryBundle(JSON.stringify(upperRouter)))).toBe('BUNDLE_INVALID_DEPLOYMENT');

    const upperAnnouncer = JSON.parse(fx.created.json) as { deployments: Array<Record<string, unknown>> };
    upperAnnouncer.deployments[0]!['announcer'] = CANONICAL_RECOVERY_ANNOUNCER.toUpperCase().replace('0X', '0x');
    expect(await errorCodeOf(() => verifyRecoveryBundle(JSON.stringify(upperAnnouncer)))).toBe('BUNDLE_INVALID_DEPLOYMENT');

    const upperDigest = JSON.parse(fx.created.json) as { deployments: Array<Record<string, unknown>> };
    upperDigest.deployments[0]!['manifestDigest'] = MANIFEST_DIGEST_BASE.toUpperCase().replace('0X', '0x');
    expect(await errorCodeOf(() => verifyRecoveryBundle(JSON.stringify(upperDigest)))).toBe('BUNDLE_INVALID_DEPLOYMENT');

    const zeroDigest = JSON.parse(fx.created.json) as { deployments: Array<Record<string, unknown>> };
    zeroDigest.deployments[0]!['manifestDigest'] = `0x${'00'.repeat(32)}`;
    expect(await errorCodeOf(() => verifyRecoveryBundle(JSON.stringify(zeroDigest)))).toBe('BUNDLE_INVALID_DEPLOYMENT');

    const wrongAnnouncer = JSON.parse(fx.created.json) as { deployments: Array<Record<string, unknown>> };
    wrongAnnouncer.deployments[0]!['announcer'] = '0x3333333333333333333333333333333333333333';
    expect(await errorCodeOf(() => verifyRecoveryBundle(JSON.stringify(wrongAnnouncer)))).toBe('BUNDLE_INVALID_DEPLOYMENT');

    // Known but disabled chains cannot enter the default browser recovery plan.
    const disabled = {
      createdAt: CREATED_AT,
      recordedOrigin: ORIGIN_A,
      deployments: [{ ...fx.deployments[0]!, chainId: 1 }],
      keystore: { payload: fx.keystorePayload },
    };
    expect(syncErrorCodeOf(() => createRecoveryBundle(disabled))).toBe('BUNDLE_INVALID_DEPLOYMENT');
    const disabledCopy = { ...fx.created.document, deployments: disabled.deployments };
    expect(await errorCodeOf(() => verifyRecoveryBundle(disabledCopy))).toBe('BUNDLE_INVALID_DEPLOYMENT');

    // Unknown chainId outside default allowlist rejected
    expect(
      syncErrorCodeOf(() =>
        createRecoveryBundle({
          createdAt: CREATED_AT,
          recordedOrigin: ORIGIN_A,
          deployments: [
            {
              chainId: 31337,
              announcer: CANONICAL_RECOVERY_ANNOUNCER,
              router: ROUTER_SEPOLIA,
              deploymentBlock: 1,
            },
          ],
          keystore: { payload: fx.keystorePayload },
        }),
      ),
    ).toBe('BUNDLE_INVALID_DEPLOYMENT');

    // Empty allowedChainIds rejected
    expect(await errorCodeOf(() => verifyRecoveryBundle(fx.created.json, { allowedChainIds: [] }))).toBe(
      'BUNDLE_INVALID_DEPLOYMENT',
    );

    // Custom devnet chainId accepted ONLY when explicitly allowlisted
    const devnet = createRecoveryBundle({
      createdAt: CREATED_AT,
      recordedOrigin: ORIGIN_A,
      allowedChainIds: [31337],
      deployments: [
        {
          chainId: 31337,
          announcer: CANONICAL_RECOVERY_ANNOUNCER,
          router: ROUTER_SEPOLIA,
          deploymentBlock: 0,
        },
      ],
      keystore: { payload: fx.keystorePayload },
    });
    const verifiedDevnet = await verifyRecoveryBundle(devnet.json, { allowedChainIds: [31337] });
    expect(verifiedDevnet.deployments[0]?.chainId).toBe(31337);
    expect(verifiedDevnet.reconstructionPlans[0]?.finalityMargin).toBe(250);

    // Negative deploymentBlock rejected
    const negativeBlock = JSON.parse(fx.created.json) as { deployments: Array<Record<string, unknown>> };
    negativeBlock.deployments[0]!['deploymentBlock'] = -1;
    expect(await errorCodeOf(() => verifyRecoveryBundle(JSON.stringify(negativeBlock)))).toBe('BUNDLE_MALFORMED');

    expect(
      await errorCodeOf(() =>
        verifyRecoveryBundle({
          ...fx.created.document,
          deployments: [{ ...fx.deployments[0]!, deploymentBlock: -5 }],
        }),
      ),
    ).toBe('BUNDLE_INVALID_DEPLOYMENT');

    // Duplicate / conflicting deployment entries for same chainId rejected
    const duplicateDep = JSON.parse(fx.created.json) as { deployments: Array<Record<string, unknown>> };
    duplicateDep.deployments = [
      { ...fx.deployments[0]! },
      { ...fx.deployments[0]!, router: '0x4444444444444444444444444444444444444444' },
    ];
    expect(await errorCodeOf(() => verifyRecoveryBundle(JSON.stringify(duplicateDep)))).toBe('BUNDLE_INVALID_DEPLOYMENT');

    // Ledger referencing unbound chainId rejected
    expect(
      syncErrorCodeOf(() =>
        createRecoveryBundle({
          createdAt: CREATED_AT,
          recordedOrigin: ORIGIN_A,
          deployments: [fx.deployments[0]!],
          keystore: { payload: fx.keystorePayload },
          reconciliationLedgers: [{ chainId: BASE_SEPOLIA_CHAIN_ID, payload: fx.baseLedgerPayload }],
        }),
      ),
    ).toBe('BUNDLE_DEPLOYMENT_MISMATCH');

    // Ledger checkpointBlock below deploymentBlock rejected
    expect(
      syncErrorCodeOf(() =>
        createRecoveryBundle({
          createdAt: CREATED_AT,
          recordedOrigin: ORIGIN_A,
          deployments: [fx.deployments[0]!],
          keystore: { payload: fx.keystorePayload },
          reconciliationLedgers: [
            { chainId: SEPOLIA_CHAIN_ID, payload: fx.sepoliaLedgerPayload, checkpointBlock: 10 },
          ],
        }),
      ),
    ).toBe('BUNDLE_ARTIFACT_INVALID');
  });

  it('rejects seller identity mismatches across bundle metadata, keystore, reconciliation ledgers, inventory, and expected identity', async () => {
    const swapped = JSON.parse(fx.created.json) as Record<string, unknown>;
    (swapped['artifacts'] as Record<string, unknown>)['keystore'] = buildRecoveryArtifactRecord(
      'ghostpay-keystore.json',
      fx.otherKeystorePayload,
    );
    expect(await errorCodeOf(() => verifyRecoveryBundle(JSON.stringify(swapped)))).toBe('BUNDLE_IDENTITY_MISMATCH');

    const withForeignLedger = JSON.parse(fx.created.json) as {
      artifacts: { reconciliationLedgers: Array<Record<string, unknown>> };
    };
    withForeignLedger.artifacts.reconciliationLedgers = [
      {
        ...buildRecoveryArtifactRecord('ghostpay-reconciliation-11155111.json', fx.foreignLedgerPayload),
        chainId: SEPOLIA_CHAIN_ID,
      },
    ];
    expect(await errorCodeOf(() => verifyRecoveryBundle(JSON.stringify(withForeignLedger)))).toBe('BUNDLE_IDENTITY_MISMATCH');

    // Inventory referencing another seller's metaAddress rejected when authenticated
    const withForeignInv = createRecoveryBundle({
      createdAt: CREATED_AT,
      recordedOrigin: ORIGIN_A,
      deployments: [fx.deployments[0]!],
      keystore: { filename: 'ghostpay-keystore.json', payload: fx.keystorePayload },
      backupInventory: { filename: 'ghostpay-backup-inventory.json', payload: fx.foreignMetaInventoryPayload },
    });
    expect(await errorCodeOf(() => verifyRecoveryBundle(withForeignInv.json, { inventoryPassphrase: INV_PASS }))).toBe(
      'BUNDLE_IDENTITY_MISMATCH',
    );

    expect(
      await errorCodeOf(() =>
        verifyRecoveryBundle(fx.created.json, {
          expectedSellerIdentity: { sellerKeyId: fx.otherSeller.sellerKeyId },
        }),
      ),
    ).toBe('BUNDLE_IDENTITY_MISMATCH');

    // Creating bundle with mismatched explicit sellerIdentity rejected
    expect(
      syncErrorCodeOf(() =>
        createRecoveryBundle({
          createdAt: CREATED_AT,
          recordedOrigin: ORIGIN_A,
          deployments: [fx.deployments[0]!],
          keystore: { payload: fx.keystorePayload },
          sellerIdentity: deriveSellerIdentityFromKeystore(fx.otherKeystorePayload),
        }),
      ),
    ).toBe('BUNDLE_IDENTITY_MISMATCH');

    // Creating bundle with neither keystore nor sellerIdentity rejected
    expect(
      syncErrorCodeOf(() =>
        createRecoveryBundle({
          createdAt: CREATED_AT,
          recordedOrigin: ORIGIN_A,
          deployments: [fx.deployments[0]!],
        }),
      ),
    ).toBe('BUNDLE_INVALID_IDENTITY');
  });

  it('rejects tampered SHA-256 content digests, invalid attempt journals, and duplicate ledgers', async () => {
    const tampered = JSON.parse(fx.created.json) as {
      artifacts: { payerAttemptJournals: Array<{ payload: string }> };
    };
    const orig = tampered.artifacts.payerAttemptJournals[0]!.payload;
    tampered.artifacts.payerAttemptJournals[0]!.payload = `${orig.slice(0, -2)}ff`;
    expect(await errorCodeOf(() => verifyRecoveryBundle(JSON.stringify(tampered)))).toBe('BUNDLE_DIGEST_MISMATCH');

    // Attacker updates outer artifact sha256, but authenticated backup inventory catches tampering
    const rehashed = JSON.parse(fx.created.json) as {
      artifacts: { payerAttemptJournals: unknown[] };
    };
    rehashed.artifacts.payerAttemptJournals[0] = buildRecoveryArtifactRecord(
      'ghostpay-wallet-attempts.txt',
      makeEncryptedAttemptJournal('b6'),
    );
    expect(await errorCodeOf(() => verifyRecoveryBundle(JSON.stringify(rehashed), { inventoryPassphrase: INV_PASS }))).toBe(
      'BUNDLE_DIGEST_MISMATCH',
    );

    // Malformed attempt journal payload rejected
    expect(
      syncErrorCodeOf(() =>
        createRecoveryBundle({
          createdAt: CREATED_AT,
          recordedOrigin: ORIGIN_A,
          deployments: [fx.deployments[0]!],
          keystore: { payload: fx.keystorePayload },
          payerAttemptJournals: [{ payload: 'not-a-valid-attempt-journal' }],
        }),
      ),
    ).toBe('BUNDLE_ARTIFACT_INVALID');

    // Duplicate reconciliation ledger chainId rejected
    expect(
      syncErrorCodeOf(() =>
        createRecoveryBundle({
          createdAt: CREATED_AT,
          recordedOrigin: ORIGIN_A,
          deployments: [fx.deployments[0]!],
          keystore: { payload: fx.keystorePayload },
          reconciliationLedgers: [
            { chainId: SEPOLIA_CHAIN_ID, payload: fx.sepoliaLedgerPayload },
            { chainId: SEPOLIA_CHAIN_ID, payload: fx.sepoliaLedgerPayload },
          ],
        }),
      ),
    ).toBe('BUNDLE_ARTIFACT_INVALID');

    // Multiple valid attempt journals get distinct default filenames
    const multiJournal = createRecoveryBundle({
      createdAt: CREATED_AT,
      recordedOrigin: ORIGIN_A,
      deployments: [fx.deployments[0]!],
      keystore: { payload: fx.keystorePayload },
      payerAttemptJournals: [
        { payload: makeEncryptedAttemptJournal('a1') },
        { payload: makeEncryptedAttemptJournal('b2') },
      ],
    });
    expect(multiJournal.document.artifacts.payerAttemptJournals?.map((j) => j.filename)).toEqual([
      'ghostpay-wallet-attempts-1.txt',
      'ghostpay-wallet-attempts-2.txt',
    ]);
    const verified = await verifyRecoveryBundle(multiJournal.json);
    expect(verified.bundle.artifacts.payerAttemptJournals).toEqual(multiJournal.document.artifacts.payerAttemptJournals);
  });

  it('rejects duplicate journal filenames and content before emitting an unusable backup', () => {
    const first = { filename: 'ghostpay-wallet-attempts.txt', payload: fx.attemptJournalPayload };
    const secondPayload = makeEncryptedAttemptJournal('b2');
    const input = {
      createdAt: CREATED_AT,
      recordedOrigin: ORIGIN_A,
      deployments: fx.deployments,
      keystore: { payload: fx.keystorePayload },
    };
    for (const payerAttemptJournals of [
      [first, { filename: first.filename, payload: secondPayload }],
      [first, { filename: 'copy.txt', payload: first.payload }],
      [{ payload: first.payload }, { filename: 'ghostpay-wallet-attempts-1.txt', payload: secondPayload }],
    ]) {
      expect(syncErrorCodeOf(() => createRecoveryBundle({ ...input, payerAttemptJournals }))).toBe(
        'BUNDLE_ARTIFACT_INVALID',
      );
    }
  });

  it('refuses future and unsupported schema versions fail-closed', async () => {
    const futureBundle = JSON.parse(fx.created.json) as Record<string, unknown>;
    futureBundle['version'] = 2;
    expect(await errorCodeOf(() => verifyRecoveryBundle(JSON.stringify(futureBundle)))).toBe('BUNDLE_UNSUPPORTED_VERSION');

    const futureFormat = JSON.parse(fx.created.json) as Record<string, unknown>;
    futureFormat['format'] = 'ghostpay-recovery-bundle-v2';
    expect(await errorCodeOf(() => verifyRecoveryBundle(JSON.stringify(futureFormat)))).toBe('BUNDLE_UNSUPPORTED_VERSION');

    const ksObj = JSON.parse(fx.keystorePayload) as Record<string, unknown>;
    ksObj['v'] = 2;
    const withFutureKs = JSON.parse(fx.created.json) as { artifacts: Record<string, unknown> };
    withFutureKs.artifacts['keystore'] = buildRecoveryArtifactRecord('ghostpay-keystore.json', JSON.stringify(ksObj));
    expect(await errorCodeOf(() => verifyRecoveryBundle(JSON.stringify(withFutureKs)))).toBe('BUNDLE_UNSUPPORTED_VERSION');

    const invObj = JSON.parse(fx.backupInventoryPayload) as Record<string, unknown>;
    invObj['version'] = 2;
    const withFutureInv = JSON.parse(fx.created.json) as { artifacts: Record<string, unknown> };
    withFutureInv.artifacts['backupInventory'] = buildRecoveryArtifactRecord(
      'ghostpay-backup-inventory.json',
      JSON.stringify(invObj),
    );
    expect(await errorCodeOf(() => verifyRecoveryBundle(JSON.stringify(withFutureInv)))).toBe('BUNDLE_UNSUPPORTED_VERSION');
  });

  it('defends against getter-TOCTOU, prototype pollution, duplicate JSON keys, sparse arrays, and secret leakage in errors', async () => {
    const protoJson = fx.created.json.replace('{', '{"__proto__":{"polluted":true},');
    expect(await errorCodeOf(() => verifyRecoveryBundle(protoJson))).toBe('BUNDLE_MALFORMED');
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();

    const dupJson = fx.created.json.replace('"version": 1,', '"version": 1, "version": 1,');
    expect(await errorCodeOf(() => verifyRecoveryBundle(dupJson))).toBe('BUNDLE_MALFORMED');

    let getterHits = 0;
    const hostileBundle: Record<string, unknown> = { ...fx.created.document };
    Object.defineProperty(hostileBundle, 'version', {
      enumerable: true,
      get() {
        getterHits++;
        return getterHits === 1 ? 1 : 99;
      },
    });
    expect(await errorCodeOf(() => verifyRecoveryBundle(hostileBundle as unknown as RecoveryBundleDocument))).toBe('BUNDLE_MALFORMED');
    expect(getterHits).toBe(0);

    let optGetterHits = 0;
    const hostileOptions: Record<string, unknown> = {};
    Object.defineProperty(hostileOptions, 'targetOrigin', {
      enumerable: true,
      get() {
        optGetterHits++;
        return ORIGIN_B;
      },
    });
    expect(await errorCodeOf(() => verifyRecoveryBundle(fx.created.json, hostileOptions))).toBe('BUNDLE_MALFORMED');
    expect(optGetterHits).toBe(0);

    const sparseDeployments: RecoveryDeploymentBinding[] = [];
    sparseDeployments.length = 1;
    expect(
      await errorCodeOf(() =>
        verifyRecoveryBundle({
          ...fx.created.document,
          deployments: sparseDeployments,
        }),
      ),
    ).toBe('BUNDLE_MALFORMED');

    // Non-plain class prototype rejected
    class CustomBox {
      public readonly format = RECOVERY_BUNDLE_FORMAT;
    }
    expect(await errorCodeOf(() => verifyRecoveryBundle(new CustomBox() as unknown as RecoveryBundleDocument))).toBe(
      'BUNDLE_MALFORMED',
    );

    // Wrong inventory passphrase must fail cleanly without leaking the passphrase
    const secretCanary = 'CANARY-PASSPHRASE-DO-NOT-LEAK-998877';
    try {
      await verifyRecoveryBundle(fx.created.json, { inventoryPassphrase: secretCanary });
      expect.unreachable('expected wrong inventory passphrase to reject');
    } catch (error) {
      expect(error).toBeInstanceOf(RecoveryBundleError);
      expect((error as RecoveryBundleError).code).toBe('BUNDLE_ARTIFACT_INVALID');
      expect((error as Error).message).not.toContain(secretCanary);
      expect(JSON.stringify(error)).not.toContain(secretCanary);
    }

    expect(await errorCodeOf(() => verifyRecoveryBundle(' '.repeat(RECOVERY_BUNDLE_LIMITS.maxBundleBytes + 1)))).toBe(
      'BUNDLE_TOO_LARGE',
    );

    // Hostile Proxy throwing in ownKeys trap rejected cleanly
    const throwingProxy = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('proxy trap boom');
        },
      },
    );
    expect(await errorCodeOf(() => verifyRecoveryBundle(throwingProxy as unknown as RecoveryBundleDocument))).toBe(
      'BUNDLE_MALFORMED',
    );
  });

  it('rejects inventory chain mismatch, invalid timestamps, invalid identity invariants, and malformed artifact fields', async () => {
    // Inventory references Base Sepolia (84532), but bundle only binds Ethereum Sepolia (11155111) -> BUNDLE_DEPLOYMENT_MISMATCH
    const invOnlyOneChain = createRecoveryBundle({
      createdAt: CREATED_AT,
      recordedOrigin: ORIGIN_A,
      deployments: [fx.deployments[0]!],
      keystore: { filename: 'ghostpay-keystore.json', payload: fx.keystorePayload },
      backupInventory: { filename: 'ghostpay-backup-inventory.json', payload: fx.backupInventoryPayload },
    });
    expect(await errorCodeOf(() => verifyRecoveryBundle(invOnlyOneChain.json, { inventoryPassphrase: INV_PASS }))).toBe(
      'BUNDLE_DEPLOYMENT_MISMATCH',
    );

    // Invalid Date, invalid origin, invalid filename, non-string inventoryPassphrase
    expect(
      syncErrorCodeOf(() =>
        createRecoveryBundle({
          createdAt: new Date(Number.NaN),
          recordedOrigin: ORIGIN_A,
          deployments: [fx.deployments[0]!],
          keystore: { payload: fx.keystorePayload },
        }),
      ),
    ).toBe('BUNDLE_MALFORMED');
    expect(
      syncErrorCodeOf(() =>
        createRecoveryBundle({
          createdAt: '2026-02-30T00:00:00Z',
          recordedOrigin: ORIGIN_A,
          deployments: [fx.deployments[0]!],
          keystore: { payload: fx.keystorePayload },
        }),
      ),
    ).toBe('BUNDLE_MALFORMED');
    expect(
      syncErrorCodeOf(() =>
        createRecoveryBundle({
          createdAt: CREATED_AT,
          recordedOrigin: 'https://has space.test',
          deployments: [fx.deployments[0]!],
          keystore: { payload: fx.keystorePayload },
        }),
      ),
    ).toBe('BUNDLE_MALFORMED');
    expect(syncErrorCodeOf(() => buildRecoveryArtifactRecord('../escape.json', 'x'))).toBe('BUNDLE_MALFORMED');
    expect(syncErrorCodeOf(() => buildRecoveryArtifactRecord('ok.json', ''))).toBe('BUNDLE_ARTIFACT_INVALID');
    expect(
      await errorCodeOf(() =>
        verifyRecoveryBundle(fx.created.json, { inventoryPassphrase: 123 as unknown as string }),
      ),
    ).toBe('BUNDLE_MALFORMED');

    // Invalid sellerIdentity internal consistency (mismatched sellerKeyId / spending fp / signer==spending)
    const id = fx.created.document.sellerIdentity;
    expect(
      await errorCodeOf(() =>
        verifyRecoveryBundle({
          ...fx.created.document,
          sellerIdentity: { ...id, sellerKeyId: '00'.repeat(32) },
        }),
      ),
    ).toBe('BUNDLE_INVALID_IDENTITY');
    expect(
      await errorCodeOf(() =>
        verifyRecoveryBundle({
          ...fx.created.document,
          sellerIdentity: { ...id, spendingPublicKeyFingerprint: `0x${'ff'.repeat(32)}` },
        }),
      ),
    ).toBe('BUNDLE_INVALID_IDENTITY');
    expect(
      await errorCodeOf(() =>
        verifyRecoveryBundle({
          ...fx.created.document,
          sellerIdentity: { ...id, signerPublicKeyFingerprint: id.spendingPublicKeyFingerprint },
        }),
      ),
    ).toBe('BUNDLE_INVALID_IDENTITY');

    // Invalid backupInventory envelope in createRecoveryBundle and invalid reconciliation envelope
    expect(
      syncErrorCodeOf(() =>
        createRecoveryBundle({
          createdAt: CREATED_AT,
          recordedOrigin: ORIGIN_A,
          deployments: [fx.deployments[0]!],
          keystore: { payload: fx.keystorePayload },
          backupInventory: { payload: '{bad' },
        }),
      ),
    ).toBe('BUNDLE_ARTIFACT_INVALID');
    const badInvV2 = JSON.parse(fx.backupInventoryPayload) as Record<string, unknown>;
    badInvV2['version'] = 2;
    expect(
      syncErrorCodeOf(() =>
        createRecoveryBundle({
          createdAt: CREATED_AT,
          recordedOrigin: ORIGIN_A,
          deployments: [fx.deployments[0]!],
          keystore: { payload: fx.keystorePayload },
          backupInventory: { payload: JSON.stringify(badInvV2) },
        }),
      ),
    ).toBe('BUNDLE_UNSUPPORTED_VERSION');
    expect(
      syncErrorCodeOf(() =>
        createRecoveryBundle({
          createdAt: CREATED_AT,
          recordedOrigin: ORIGIN_A,
          deployments: [fx.deployments[0]!],
          keystore: { payload: fx.keystorePayload },
          reconciliationLedgers: [{ chainId: SEPOLIA_CHAIN_ID, payload: '{not-valid-envelope' }],
        }),
      ),
    ).toBe('BUNDLE_ARTIFACT_INVALID');
    // Reconciliation envelope whose embedded chainId disagrees with artifact.chainId
    expect(
      syncErrorCodeOf(() =>
        createRecoveryBundle({
          createdAt: CREATED_AT,
          recordedOrigin: ORIGIN_A,
          deployments: fx.deployments,
          keystore: { payload: fx.keystorePayload },
          reconciliationLedgers: [{ chainId: SEPOLIA_CHAIN_ID, payload: fx.baseLedgerPayload }],
        }),
      ),
    ).toBe('BUNDLE_ARTIFACT_INVALID');
    // Non-string expectedSellerIdentity field rejected; matching expectedSellerIdentity & expectedDeployments accepted
    expect(
      await errorCodeOf(() =>
        verifyRecoveryBundle(fx.created.json, {
          expectedSellerIdentity: { sellerKeyId: 42 as unknown as string },
        }),
      ),
    ).toBe('BUNDLE_MALFORMED');
    const matchedExpected = await verifyRecoveryBundle(fx.created.json, {
      expectedSellerIdentity: {
        sellerKeyId: fx.seller.sellerKeyId,
        metaAddress: fx.seller.metaAddress,
      },
      expectedDeployments: fx.deployments,
      verifiedCheckpoints: { [SEPOLIA_CHAIN_ID]: 5_001_500 },
      forceFullRescan: false,
    });
    expect(matchedExpected.sellerIdentity.sellerKeyId).toBe(fx.seller.sellerKeyId);

    // Keystore where signer key collides with spending public key rejected
    const collidingKs = JSON.parse(fx.keystorePayload) as { meta: { signer: string } };
    collidingKs.meta.signer = fx.seller.spendingPubHex;
    expect(syncErrorCodeOf(() => deriveSellerIdentityFromKeystore(JSON.stringify(collidingKs)))).toBe(
      'BUNDLE_INVALID_IDENTITY',
    );

    // Malformed sellerIdentity fields & invalid metaAddress point rejected
    expect(
      await errorCodeOf(() =>
        verifyRecoveryBundle({
          ...fx.created.document,
          sellerIdentity: { ...id, sellerKeyId: 'not-hex' },
        }),
      ),
    ).toBe('BUNDLE_INVALID_IDENTITY');
    expect(
      await errorCodeOf(() =>
        verifyRecoveryBundle({
          ...fx.created.document,
          sellerIdentity: { ...id, metaAddress: `st:eth:0x02${'00'.repeat(32)}02${'00'.repeat(32)}` },
        }),
      ),
    ).toBe('BUNDLE_INVALID_IDENTITY');

    // Malformed artifact sha256, short/uppercase attempt journal hex, duplicate ledgers and duplicate journals in raw JSON
    const badSha = JSON.parse(fx.created.json) as { artifacts: { keystore: { sha256: string } } };
    badSha.artifacts.keystore.sha256 = 'not-a-sha';
    expect(await errorCodeOf(() => verifyRecoveryBundle(JSON.stringify(badSha)))).toBe('BUNDLE_ARTIFACT_INVALID');

    const badJournalHex = JSON.parse(fx.created.json) as { artifacts: { payerAttemptJournals: unknown[] } };
    badJournalHex.artifacts.payerAttemptJournals = [
      buildRecoveryArtifactRecord('ghostpay-wallet-attempts.txt', `${ATTEMPT_JOURNAL_V1_DOMAIN}abcd`),
    ];
    expect(await errorCodeOf(() => verifyRecoveryBundle(JSON.stringify(badJournalHex)))).toBe('BUNDLE_ARTIFACT_INVALID');

    const dupLedgers = JSON.parse(fx.created.json) as { artifacts: { reconciliationLedgers: Array<Record<string, unknown>> } };
    dupLedgers.artifacts.reconciliationLedgers = [
      dupLedgers.artifacts.reconciliationLedgers[0]!,
      dupLedgers.artifacts.reconciliationLedgers[0]!,
    ];
    expect(await errorCodeOf(() => verifyRecoveryBundle(JSON.stringify(dupLedgers)))).toBe('BUNDLE_ARTIFACT_INVALID');

    // Duplicate identical attempt journals fail structurally even without inventoryPassphrase
    const dupJournals = JSON.parse(fx.created.json) as { artifacts: { payerAttemptJournals: Array<Record<string, unknown>> } };
    dupJournals.artifacts.payerAttemptJournals = [
      dupJournals.artifacts.payerAttemptJournals[0]!,
      dupJournals.artifacts.payerAttemptJournals[0]!,
    ];
    expect(await errorCodeOf(() => verifyRecoveryBundle(JSON.stringify(dupJournals)))).toBe('BUNDLE_ARTIFACT_INVALID');
    expect(
      await errorCodeOf(() => verifyRecoveryBundle(JSON.stringify(dupJournals), { inventoryPassphrase: INV_PASS })),
    ).toBe('BUNDLE_ARTIFACT_INVALID');

    // Extra supplied artifact not listed in backup inventory surfaces `inventory-extra:<filename>` (never `[object Object]`)
    const withExtraArtifact = createRecoveryBundle({
      createdAt: CREATED_AT,
      recordedOrigin: ORIGIN_A,
      deployments: [fx.deployments[0]!],
      keystore: { filename: 'ghostpay-keystore.json', payload: fx.keystorePayload },
      backupInventory: { filename: 'ghostpay-backup-inventory.json', payload: fx.noJournalInventoryPayload },
      reconciliationLedgers: [
        {
          filename: 'ghostpay-reconciliation-11155111.json',
          chainId: SEPOLIA_CHAIN_ID,
          payload: fx.sepoliaLedgerPayload,
        },
      ],
      payerAttemptJournals: [{ filename: 'ghostpay-wallet-attempts.txt', payload: fx.attemptJournalPayload }],
    });
    const verifiedExtra = await verifyRecoveryBundle(withExtraArtifact.json, { inventoryPassphrase: INV_PASS });
    expect(verifiedExtra.completeness).toBe('partial-recoverable');
    expect(verifiedExtra.missingArtifacts).toContain('inventory-extra:ghostpay-wallet-attempts.txt');

    // Backup inventory missing a key-backup entry surfaces `inventory-blocker:missing-key-backup`
    const noKeyInvPayload = await sealFastInventory(
      createBackupInventory({
        sessionProfile: 'standard',
        createdAt: CREATED_AT,
        entries: [
          buildInventoryEntry({
            id: '002-ledger-sepolia',
            kind: 'reconciliation-vault-v1',
            filename: 'ghostpay-reconciliation-11155111.json',
            bytes: utf8ToBytes(fx.sepoliaLedgerPayload),
            chainId: SEPOLIA_CHAIN_ID,
            required: true,
          }),
        ],
      }),
    );
    const withNoKeyInv = createRecoveryBundle({
      createdAt: CREATED_AT,
      recordedOrigin: ORIGIN_A,
      deployments: [fx.deployments[0]!],
      keystore: { filename: 'ghostpay-keystore.json', payload: fx.keystorePayload },
      backupInventory: { filename: 'ghostpay-backup-inventory.json', payload: noKeyInvPayload },
      reconciliationLedgers: [
        {
          filename: 'ghostpay-reconciliation-11155111.json',
          chainId: SEPOLIA_CHAIN_ID,
          payload: fx.sepoliaLedgerPayload,
        },
      ],
    });
    const verifiedNoKeyInv = await verifyRecoveryBundle(withNoKeyInv.json, { inventoryPassphrase: INV_PASS });
    expect(verifiedNoKeyInv.completeness).toBe('partial-recoverable');
    expect(verifiedNoKeyInv.missingArtifacts).toContain('inventory-blocker:missing-key-backup');
    expect(verifiedNoKeyInv.missingArtifacts).toContain('inventory-extra:ghostpay-keystore.json');

    // Non-safe-integer chainId key in verifiedCheckpoints fails closed with BUNDLE_MALFORMED
    expect(
      await errorCodeOf(() =>
        verifyRecoveryBundle(fx.created.json, {
          verifiedCheckpoints: Object.fromEntries([['9007199254740993', 5_001_500]]),
        }),
      ),
    ).toBe('BUNDLE_MALFORMED');
  });
});
