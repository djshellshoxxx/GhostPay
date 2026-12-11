/**
 * @ghostpay/selective-disclosure — P12 experimental, dormant. Not imported by any app. See docs/DESIGN.md.
 */
export * from './types.js';
export { DEFAULT_STATEMENTS, verifyStatement } from './registry.js';
export { createVerifier } from './verify.js';
export { parseEnvelope, serializeEnvelope } from './envelope.js';
export { MemoryReplayStore, replayKey } from './replay.js';
export { stealthReceiptStatement, createStealthReceipt, computeFactsDigest } from './statements/stealthReceipt.js';
export { verifyDleq } from './dleq.js';
export {
  EphemeralTestReceiptIssuanceRegistry,
  normalizeStealthAddress,
  reserveStealthKeyExport,
  type ExportMark,
  type IssueMark,
  type ReceiptIssuanceRegistry,
} from './exportGuard.js';
export { DurableReceiptIssuanceRegistry, type AtomicRecordStore } from './durableRegistry.js';
export { DurableReplayStore, DURABLE_REPLAY_KEY_PREFIX } from './durableReplay.js';
export {
  EncryptedAtomicRecordStore,
  VAULT_MAX_BLOB_BYTES,
  VAULT_STORAGE_KEY_PREFIX,
  type CiphertextCasBackend,
  type EncryptedAtomicRecordStoreOptions,
  type SweepResult,
} from './vaultRecordStore.js';
export { IndexedDbCasBackend, type IndexedDbCasBackendOptions } from './idbCasBackend.js';
export {
  invoiceFieldsStatement,
  invoiceFieldLeaves,
  createInvoiceFieldAttestation,
  presentInvoiceFields,
  checkInvoiceCommitment,
} from './statements/invoiceFields.js';
export { keyPossessionStatement, createKeyPossession } from './statements/keyPossession.js';
