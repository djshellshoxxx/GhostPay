/**
 * R1: plain-language view of a refusal (settlement-provider `SettlementError`, RAILGUN `RailgunSettlementError` reasons
 * and recovery `RailgunRecoveryError` reasons). Pure data, no DOM. Re-exported by ./ui-model.ts.
 *
 * @security The error `message` is never shown or copied: it can carry public data (chain ids, block numbers) that
 *   says when the user transacted. Every text comes from the fixed tables below, keyed by code and reason; anything
 *   that is not a SettlementError instance (look-alike objects included) is a generic failure (fail closed).
 */
import { isSettlementError, type SettlementErrorCode } from '@ghostpay/settlement-provider';
import { isRailgunError, type RailgunErrorReason } from './errors.js';
import { isRecoveryError, type RecoveryReason } from './recovery/errors.js';
import { say, type Tone } from './ui-model-text.js';

const freeze = Object.freeze;

export interface SettlementErrorView {
  readonly code: SettlementErrorCode;
  /** RAILGUN adapter or recovery reason, when the error carries one. */
  readonly reason: RailgunErrorReason | RecoveryReason | null;
  readonly title: string;
  readonly summary: string;
  /** One instruction for the user. */
  readonly nextAction: string;
  readonly tone: Tone;
  /** True when trying the same step again (after the next action) can succeed without other changes. */
  readonly retryable: boolean;
}

/** [title, summary, next action, tone, retryable]. */
type ErrorText = readonly [string, string, string, Tone, boolean];

/** One entry per code; every title is distinct. */
const CODE_TEXT: Readonly<Record<SettlementErrorCode, ErrorText>> = freeze({
  INVALID_INPUT: ['Invalid data', 'Some data failed its checks, so it was not used.', 'Check the details and try again. If it keeps happening, the app needs fixing.', 'danger', false],
  CHAIN_NOT_ALLOWED: ['Network not allowed', 'This network is not on the list of allowed test networks.', 'Choose an allowed test network.', 'warning', false],
  MAINNET_REFUSED: ['Mainnet not available', 'Mainnet is never available for this feature.', 'Use a test network with test tokens.', 'danger', false],
  PROVIDER_CHAIN_UNSUPPORTED: ['Network not supported', 'The selected provider does not support this network.', 'Choose a network the provider supports.', 'warning', false],
  ASSET_INVALID: ['Token not valid', 'The token address or its details failed their checks.', 'Check the token and the network, then try again.', 'warning', false],
  ASSET_UNKNOWN: ['Token not listed', 'This token is not on the allowed list for this network.', 'Choose a listed token.', 'warning', false],
  ASSET_CHAIN_MISMATCH: ['Token on another network', 'This token belongs to a different network.', 'Check that the network and the token match.', 'warning', false],
  ASSET_NOT_APPROVED: ['Token not approved', 'This token has not been approved for this network yet.', 'Choose an approved token.', 'warning', false],
  AMOUNT_INVALID: ['Amount not valid', 'The amount is not a valid number for this token.', 'Enter the amount again.', 'warning', false],
  AMOUNT_OUT_OF_BOUNDS: ['Amount out of range', 'The amount is zero, above the limit, or more than the balance or fee limit allows.', 'Enter a smaller amount or check your balance.', 'warning', false],
  FEE_DISCLOSURE_INCOMPLETE: ['Fees incomplete', 'A fee is unknown or not listed, so this cannot be authorized.', 'Get a new quote.', 'warning', true],
  FEE_CONSERVATION: ['Fees do not add up', 'The amount sent does not equal the amount credited plus the deducted fees.', 'Get a new quote. Do not continue with this one.', 'danger', true],
  QUOTE_EXPIRED: ['Quote expired', 'The fee quote expired before it was used.', 'Get a new quote and review it.', 'warning', true],
  ELIGIBILITY_NOT_MET: ['Not eligible yet', 'The eligibility check did not pass for these funds.', 'Check the eligibility status and try again later.', 'warning', false],
  CAPABILITY_UNSUPPORTED: ['Not supported', 'The provider does not support this kind of operation.', 'Choose another operation or provider.', 'neutral', false],
  CAPABILITY_BLOCKED: ['Blocked right now', 'This operation is blocked right now, for example because the contract is paused or the step was stopped.', 'Try again later.', 'warning', true],
  CONSENT_REQUIRED: ['Consent needed', 'This needs your agreement before an outside service is contacted.', 'Review the services listed and agree before continuing.', 'info', true],
  ILLEGAL_TRANSITION: ['Step not allowed', 'This step is not allowed from the current state of the attempt.', 'Check the transaction status.', 'danger', false],
  RECONCILIATION_REQUIRED: ['Check the chain first', 'This payment may already be on the chain, so the chain must be checked first.', 'Do not send it again. Check the transaction status first.', 'warning', false],
  DUPLICATE_AUTHORIZATION: ['Already approved', 'This attempt was already approved once.', 'Check the transaction status instead of approving again.', 'warning', false],
  JOURNAL_CONFLICT: ['Changed elsewhere', 'The record of this attempt changed elsewhere, for example in another tab.', 'Reload the page and check the transaction status.', 'warning', false],
  JOURNAL_UNAVAILABLE: ['Storage unavailable', 'The record of this attempt on this device could not be read or written.', 'Check the browser storage settings, then check the transaction status.', 'danger', true],
  RECOVERY_SAFEGUARD_UNMET: ['Recovery checks not met', 'Spending is blocked until the recovery checks pass.', 'Open the recovery checklist.', 'warning', false],
  RUNTIME_UNSUPPORTED: ['Browser not supported', 'This browser lacks a feature this provider needs.', 'Use a browser that has the listed features, or another provider.', 'warning', false],
  PROVIDER_DISABLED: ['Switched off', 'This provider is switched off by default.', 'It stays off until the project owner approves it for a test network.', 'neutral', false],
  ACTIVATION_REFUSED: ['Approval not valid', 'The approval record does not cover this provider, network and deployment, or it has expired.', 'This provider stays off until a valid approval is in place.', 'danger', false],
  QUOTE_CHANGED: ['Fees or terms changed', 'The fees or terms changed since you reviewed them.', 'Review the new quote before continuing.', 'warning', true],
  DEPENDENCY_UNAVAILABLE: ['Service unavailable', 'A service this needs could not be reached or took too long.', 'Try again later. Check the transaction status before any retry.', 'warning', true],
  RECIPIENT_INVALID: ['Recipient not valid', 'The recipient address is not valid. Mixed-case addresses must have a valid checksum.', 'Check the recipient address for typos.', 'warning', false],
});

/** RAILGUN reasons with their own text; the others use their code's text. Sources: errors.ts and README "Error codes". */
const RAILGUN_TEXT: Readonly<Partial<Record<RailgunErrorReason, ErrorText>>> = freeze({
  PORT_TIMEOUT: ['Took too long', 'A step that talks to an outside service took too long and was stopped.', 'Check the transaction status, then try again.', 'warning', true],
  RETRY_NOT_EXCLUSIVE: ['Retry must reuse the same funds', 'An earlier attempt may still be included later, so a retry must spend at least one of the same funds. This one does not.', 'Retry with the same funds, or wait until the earlier attempt is settled.', 'warning', false],
  NULLIFIER_SPENT: ['Funds already spent', 'Funds in this payment were already spent on the chain, possibly by an earlier attempt.', 'Do not send it again. Rescan your balance and check the transaction status.', 'warning', false],
  ENGINE_MISMATCH: ['Wrong wallet loaded', 'The wallet loaded on this device is not the wallet this payment was prepared for.', 'Load the right wallet, or restore it from your recovery phrase.', 'danger', false],
  VERIFIER_KAT_FAILED: ['Proof self-test failed', 'The proof checker failed its built-in self-test in this browser, so no proof is trusted here.', 'Use another browser or device.', 'danger', false],
  POSEIDON_VECTOR_MISMATCH: ['Hash self-test failed', 'A built-in hash self-test failed in this browser, so nothing is prepared here.', 'Use another browser or device.', 'danger', false],
  GAS_BELOW_ESTIMATE: ['Gas limit too low', 'The gas limit of the transaction is below the estimate, so it could fail on the chain.', 'Get a new quote.', 'warning', true],
  TOKEN_DECIMALS_MISMATCH: ['Token details differ', 'The token decimals on the chain differ from the listed token, so amounts could be wrong.', 'Do not use this token until the listing is fixed.', 'danger', false],
  CONTRACT_PAUSED: ['Contract paused', 'The RAILGUN contract is paused, so nothing can be sent now.', 'Try again later.', 'warning', true],
  ABORTED: ['Stopped', 'This step was stopped before it finished.', 'Check the transaction status, then try again if needed.', 'neutral', true],
  INSUFFICIENT_BALANCE: ['Balance too low', 'Your shielded balance is too low for this amount and its fees.', 'Enter a smaller amount, or wait until more funds are spendable.', 'warning', false],
  BROADCASTER_FEE_TOO_HIGH: ['Broadcaster fee too high', 'The broadcaster fee is above the allowed limit.', 'Try another broadcaster later, or send it yourself.', 'warning', true],
  CODE_HASH_MISMATCH: ['Contract code differs', 'The contract code on the chain differs from the approved deployment.', 'Do not continue. The provider stays off until the deployment is reviewed again.', 'danger', false],
  IMPLEMENTATION_CHANGED: ['Contract upgraded', 'The contract was upgraded since the deployment was approved.', 'Do not continue. The provider stays off until the deployment is reviewed again.', 'danger', false],
  FEE_ABOVE_PIN: ['Contract fee above approved', 'The contract fee is above the fee recorded in the approved deployment.', 'Do not continue. The provider stays off until the deployment is reviewed again.', 'danger', false],
  RPC_UNAVAILABLE: ['RPC provider unavailable', 'The RPC provider could not be reached or took too long.', 'Check the connection, then check the transaction status before any retry.', 'warning', true],
  WALLET_UNAVAILABLE: ['Wallet unavailable', 'The wallet could not be reached or did not answer.', 'Open the wallet and try again.', 'warning', true],
  SYNC_FAILED: ['Balance scan failed', 'The balance scan could not be finished.', 'Try the scan again later. Spending stays blocked until it completes.', 'warning', true],
  BROADCASTER_UNAVAILABLE: ['No broadcaster available', 'No broadcaster could be reached for this network and token.', 'Try again later, or send it yourself.', 'warning', true],
  PROOF_GENERATION_FAILED: ['Proof failed', 'The proof could not be generated on this device. Nothing was sent.', 'Try again. If it keeps failing, use another browser or device.', 'warning', true],
});

/** Recovery reasons, each with its own text (recovery/errors.ts). */
const RECOVERY_TEXT: Readonly<Record<RecoveryReason, ErrorText>> = freeze({
  INVENTORY_MALFORMED: ['Recovery record damaged', 'The recovery record is damaged or not in the expected format.', 'Use another copy of your recovery record.', 'danger', false],
  INVENTORY_INTEGRITY: ['Recovery record changed', 'The recovery record does not match its own checksum: it was damaged or changed.', 'Use another copy of your recovery record.', 'danger', false],
  INVENTORY_VERSION_UNSUPPORTED: ['Recovery record format unknown', 'The recovery record uses a format this app does not know.', 'Use an app version that knows this format.', 'warning', false],
  INVENTORY_INCOMPLETE: ['Recovery record incomplete', 'The recovery record lacks something the restore needs.', 'Use a newer copy of your recovery record, or restore with a full scan.', 'warning', false],
  INVENTORY_UNVERIFIED: ['Recovery record not checked', 'The recovery record was not checked by this app.', 'Load the recovery record again.', 'warning', true],
  INVENTORY_ROLLBACK: ['Older recovery record', 'This recovery record is older than one already used on this device.', 'Use your newest recovery record.', 'warning', false],
  BACKUP_UNCONFIRMED: ['Backup not confirmed', 'You have not confirmed that your recovery phrase is written down for this wallet.', 'Confirm your recovery phrase backup.', 'warning', false],
  WRONG_CREDENTIALS: ['Recovery details do not match', 'The recovery phrase, passphrase or account number gives a different wallet than the recovery record.', 'Check the recovery phrase, passphrase and account number.', 'warning', true],
  ENGINE_WALLET_MISMATCH: ['Different wallet on this device', 'The wallet stored on this device is not the one in your recovery record.', 'Restore from your recovery phrase before spending.', 'danger', false],
  DERIVATION_FAILED: ['Wallet could not be rebuilt', 'The shielded address could not be rebuilt from the recovery details.', 'Check the recovery details and try again.', 'warning', true],
  RESTORE_REQUIRED: ['Restore needed', 'The wallet on this device is missing or its restore did not finish.', 'Restore the wallet from your recovery phrase.', 'warning', false],
  RESTORE_IN_PROGRESS: ['Restore running elsewhere', 'Another restore is running, for example in another tab.', 'Wait for it to finish, then reload.', 'info', true],
  SESSION_CONFLICT: ['Restore taken over', 'Another restore took over while this one was paused.', 'Reload and continue the newer restore.', 'warning', true],
  SESSION_CORRUPT: ['Restore progress damaged', 'The saved restore progress is damaged or belongs to another wallet.', 'Start the restore again.', 'danger', false],
  SESSION_STORE_UNAVAILABLE: ['Restore progress not saved', 'The restore progress could not be read or saved on this device.', 'Check the browser storage settings and try again.', 'warning', true],
  SCAN_INCOMPLETE: ['Scan not finished', 'The balance scan did not reach the required block.', 'Run the scan again.', 'warning', true],
  SCAN_INTERRUPTED: ['Scan interrupted', 'The balance scan stopped early. Its last saved point is kept.', 'Resume the scan.', 'warning', true],
  SCAN_STALE: ['Scan out of date', 'The last full balance scan is too old.', 'Run a new scan before spending.', 'warning', true],
  CHAIN_READ_FAILED: ['Chain could not be read', 'A chain read failed or returned data that failed its checks.', 'Check the connection and try again.', 'warning', true],
  UNRECONCILED_INTENTS: ['Earlier payments not checked', 'An earlier payment may still be on the chain and has not been checked yet.', 'Do not send it again. Check its status first.', 'warning', false],
  DIGEST_UNAVAILABLE: ['Secure hashing unavailable', 'This browser cannot compute the secure checksums the recovery needs.', 'Use another browser over a secure (https) connection.', 'danger', false],
});

const UNKNOWN: ErrorText = freeze(['Unexpected error', 'Something went wrong that the app does not recognise.', 'Check the transaction status before trying again.', 'danger', false] as const);

const view = (code: SettlementErrorCode, reason: SettlementErrorView['reason'], [title, summary, next, tone, retryable]: ErrorText): SettlementErrorView =>
  freeze({ code, reason, title: say(title), summary: say(summary), nextAction: say(next), tone, retryable });

/**
 * Fixed text for any thrown value. A `RailgunRecoveryError` or `RailgunSettlementError` keeps its `reason`; a plain
 * `SettlementError` uses its code; anything else is `INVALID_INPUT` with a generic text.
 */
export function settlementErrorView(e: unknown): SettlementErrorView {
  if (!isSettlementError(e)) return view('INVALID_INPUT', null, UNKNOWN);
  const code = Object.hasOwn(CODE_TEXT, e.code) ? e.code : 'INVALID_INPUT';
  if (isRecoveryError(e) && Object.hasOwn(RECOVERY_TEXT, e.reason)) return view(code, e.reason, RECOVERY_TEXT[e.reason]);
  if (isRailgunError(e)) return view(code, e.reason, RAILGUN_TEXT[e.reason] ?? CODE_TEXT[code]);
  return view(code, null, CODE_TEXT[code]);
}
