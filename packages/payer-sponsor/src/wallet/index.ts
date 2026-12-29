/**
 * Browser-safe entry `@ghostpay/payer-sponsor/wallet`: wallet-side gas sponsorship through EIP-5792
 * `wallet_sendCalls` with the ERC-7677 `paymasterService` capability and a paymaster service the
 * user configures. Testnet only, off by default. Imports nothing from the Node sponsor service.
 */
export {
  EIP5792_VERSION,
  MAX_CALLS,
  MAX_CALLDATA_BYTES,
  MAX_BATCH_ID_LENGTH,
  assertReviewedCalls,
  buildSendCallsRequest,
  parseChainCapabilities,
  parseCallsStatus,
  parseSendCallsResult,
  notSentReason,
} from './eip5792.js';
export type {
  ReviewedCall,
  PaymasterServiceParams,
  WalletCall,
  SendCallsRequest,
  AtomicStatus,
  ChainSponsorshipCapabilities,
  NotSentReason,
  WalletBatchState,
  WalletBatchStatus,
} from './eip5792.js';
export { parsePaymasterEndpoint, MAX_PAYMASTER_URL_LENGTH, MAX_PAYMASTER_CONTEXT_LENGTH } from './paymaster.js';
export type { PaymasterEndpoint } from './paymaster.js';
export {
  DEFAULT_SPONSORSHIP_SETTINGS,
  OFFER_VALIDITY_MS,
  planSponsorship,
  authorizeSponsorship,
  sendSponsoredCalls,
  readSponsoredCallsStatus,
} from './sponsorship.js';
export type {
  Eip1193Like,
  SponsorshipSettings,
  PlanSponsorshipInput,
  UnavailableReason,
  UnsponsoredFallback,
  SponsorshipNoticeCode,
  SponsorshipNotice,
  SponsorshipSummary,
  SponsorshipOffer,
  SponsorshipPlan,
  SponsorshipConsent,
  SponsorshipAuthorization,
  SponsoredSendOutcome,
  SponsoredCallsStatus,
} from './sponsorship.js';
export { PayerSponsorError } from '../errors.js';
export type { PayerSponsorErrorCode } from '../errors.js';
export { TESTNET_CHAIN_IDS, isTestnetChainId } from '../chainGuard.js';
