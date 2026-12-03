export { CtError } from './errors.js';
export type { CtErrorCode } from './errors.js';
export type {
  CtBackendId,
  CtBackendInfo,
  CtPayParams,
  CtTx,
  CtEncryptedInput,
  StealthSigner,
  ConfidentialBackend,
} from './types.js';
export {
  ROUTER_ABI,
  TOKEN_ABI,
  CT_SELECTOR,
  METADATA_LENGTH,
  FEE_DIVISOR,
  UINT64_MAX,
  MAX_OPERATOR_WINDOW_SECONDS,
} from './abi.js';
export {
  CT1_MANIFEST,
  MAINNET_CHAIN_IDS,
  BACKEND_CHAINS,
  assertCtChain,
  manifestForChain,
  verifyManifestOnChain,
  parseAddress,
} from './manifest.js';
export type { CtManifest, CtChainManifest, GetCode, ManifestReport } from './manifest.js';
export {
  buildConfidentialMetadata,
  parseConfidentialMetadata,
  isConfidentialMetadata,
} from './metadata.js';
export type { ConfidentialMetadata } from './metadata.js';
export {
  assertOperatorWindow,
  encodeSetOperator,
  encodePayConfidential,
  encodeConfidentialTransfer,
  encodeUnwrap,
  encodeFinalizeUnwrap,
  assertProofBytes,
  MAX_PROOF_BYTES,
} from './calldata.js';
export { classifyPayment, wrapWarnings, verifyPaymentProvenance, MAX_RECEIPT_LOGS } from './payment.js';
export type { PaymentStatus, WrapWarning, PaymentLog, PinnedPayment, ProvenanceResult } from './payment.js';
export { NOT_PROTECTED_KEYS, CT_COPY, findForbiddenWording } from './copy.js';
export type { NotProtectedKey } from './copy.js';
export { DecryptScheduler } from './decrypt.js';
export type { DecryptJob, DecryptSchedulerOptions, Transport } from './decrypt.js';
export { getBackend, BACKEND_INFOS } from './registry.js';
export type { BackendDeps } from './registry.js';
export { ZamaBackend, CT1_INFO, DEFAULT_OPEN_TIMEOUT_MS } from './backends/zama.js';
export type { ZamaSdkPort, ZamaSession, ZamaSessionPurpose, ZamaSessionOptions, ZamaBackendOptions } from './backends/zama.js';
export {
  CT1_HANDLE_VERSION,
  CT1_EUINT64_FHE_TYPE,
  CT1_COMPUTED_HANDLE_INDEX,
  CT1_INPUT_PROOF_EXTRA_DATA,
  MAX_INPUT_PROOF_SIGNERS,
  MAX_DECRYPTION_PROOF_SIGNERS,
  parseCt1Handle,
  parseCt1InputProof,
  parseCt1DecryptionProof,
  assertCt1InputHandle,
  assertCt1ComputedHandle,
  assertCt1Handle,
  assertCt1InputProof,
  assertCt1InputEvidence,
  assertCt1DecryptionProof,
  assertEuint64Cleartext,
} from './backends/zama-proof.js';
export type { Ct1Handle, Ct1InputProofParts, Ct1DecryptionProofParts } from './backends/zama-proof.js';
export { CleartextBackend, CTM_INFO } from './backends/cleartext.js';
export { CleartextLedger, LEDGER_FEE_EPOCH } from './backends/ledger.js';
export type { LedgerEvent, LedgerReceipt } from './backends/ledger.js';
export { createZamaSdkPort, loadZamaSdk, DEFAULT_KEY_LOAD_TIMEOUT_MS } from './backends/zama-sdk.js';
export type {
  ZamaSdkModules,
  ZamaSdkInstance,
  ZamaFheEncryptionKey,
  ZamaRelayerConfig,
  ZamaSdkPortOptions,
  ZamaFheKeyPins,
  ZamaFheKeyMaterial,
} from './backends/zama-sdk.js';
