/**
 * R1: plain-language view of a refusal (settlement-provider `SettlementError`, RAILGUN `RailgunSettlementError` reasons
 * and recovery `RailgunRecoveryError` reasons and details). Pure data, no DOM. Re-exported by ./ui-model.ts.
 *
 * @security The error `message` is never shown or copied: it can carry public data (chain ids, block numbers) that
 *   says when the user transacted. Every text comes from the fixed tables below, keyed by code, reason and detail;
 *   anything that is not a SettlementError instance (look-alike objects included), and any code, reason or detail that
 *   is not in the tables, is a generic failure (fail closed).
 */
import { isSettlementError, type SettlementErrorCode } from '@ghostpay/settlement-provider';
import { isRailgunError, type RailgunErrorReason } from './errors.js';
import { isRecoveryError, type RecoveryDetail, type RecoveryReason } from './recovery/errors.js';
import type { RailgunRequestReason } from './request/errors.js';
import { railgunRequestErrorView } from './request/view.js';
import { say, type Tone } from './ui-model-text.js';

const freeze = Object.freeze;

export interface SettlementErrorView {
  readonly code: SettlementErrorCode;
  /** RAILGUN adapter, recovery or payment request reason, when the error carries one. */
  readonly reason: RailgunErrorReason | RecoveryReason | RailgunRequestReason | null;
  /** REG-2: which condition of a recovery reason failed. `unknown` when this version has no text for it; null when there is none. */
  readonly detail: RecoveryDetail | 'unknown' | null;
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

const BAD_DATA_NEXT = 'Do not continue with this attempt. If it happens again, the app needs fixing.';
/** RAILGUN reasons, each with its own text. Sources: errors.ts and README "Error codes". */
const RAILGUN_TEXT: Readonly<Record<RailgunErrorReason, ErrorText>> = freeze({
  PORT_OUTPUT_INVALID: ['Wallet engine data not valid', 'The wallet engine returned data that failed its checks, so it was not used.', BAD_DATA_NEXT, 'danger', false],
  ADDRESS_INVALID: ['Address not valid', 'A 0zk or 0x address failed its checks.', 'Check the address for typos and that it is for this network.', 'warning', false],
  DEPLOYMENT_INVALID: ['Deployment record not valid', 'The record of the approved RAILGUN contracts failed its checks.', 'Do not continue. The provider stays off until the record is fixed.', 'danger', false],
  CALLDATA_INVALID: ['Transaction data not valid', 'The transaction that was built does not match what you reviewed, so it was not used.', BAD_DATA_NEXT, 'danger', false],
  TARGET_MISMATCH: ['Wrong contract', 'The transaction would go to a contract other than the approved one, so it was not used.', BAD_DATA_NEXT, 'danger', false],
  VKEY_MISMATCH: ['Proof key differs', 'The proof key on the chain differs from the approved one, so no proof is made with it.', 'Do not continue. The provider stays off until the deployment is reviewed again.', 'danger', false],
  ARTIFACT_MISMATCH: ['Proof files changed', 'The downloaded proof files do not match their approved fingerprints, so they were not used.', 'Try again later. If it happens again, do not continue.', 'danger', false],
  PROOF_INVALID: ['Proof not valid', 'The proof failed the check on this device, so the transaction was not used.', 'Start a new attempt. If it happens again, use another browser or device.', 'danger', false],
  COMMITMENT_MISMATCH: ['Payment notes do not match', 'The notes in the transaction do not match the payment you reviewed, so it was not used.', BAD_DATA_NEXT, 'danger', false],
  RECIPIENT_MISMATCH: ['Recipient does not match', 'The transaction would credit someone other than the recipient you reviewed, so it was not used.', BAD_DATA_NEXT, 'danger', false],
  ROOT_UNKNOWN: ['Balance out of date', 'The contract does not know the balance state this payment was built on.', 'Rescan your balance, then try again.', 'warning', true],
  RECEIPT_INVALID: ['Receipt not usable', 'The RPC provider returned a receipt that does not fit this payment, so its status is not known.', 'Do not send it again. Check the status again, if possible with another RPC provider.', 'danger', true],
  RECIPIENT_INVALID: ['Recipient cannot be used', 'An unshield needs a public 0x address as recipient. The zero address, the RAILGUN contract, a token contract, a 0zk address and an address with a wrong checksum are refused.', 'Check the recipient address for typos.', 'warning', false],
  AMOUNT_MISMATCH: ['Amount does not match', 'An amount in the transaction differs from the payment you reviewed, so it was not used.', BAD_DATA_NEXT, 'danger', false],
  QUOTE_CHANGED: ['Quote changed', 'The new quote is not covered by the one you reviewed: a fee, an amount, the contract or the broadcaster terms differ.', 'Review the new quote before continuing.', 'warning', true],
  QUOTE_EXPIRED: ['Quote ran out', 'The payment, its quote or the broadcaster offer expired before it was used.', 'Get a new quote and review it.', 'warning', true],
  UNSUPPORTED_SHAPE: ['Payment needs too many notes', 'This payment does not fit into one supported transaction, for example because it needs too many of your notes.', 'Try a smaller amount.', 'warning', false],
  UNSUPPORTED_ASSET_TYPE: ['Token type not supported', 'Only ordinary ERC-20 tokens are supported.', 'Choose a listed token.', 'warning', false],
  DEPLOYMENT_NOT_PINNED: ['No approved contract here', 'There is no approved RAILGUN deployment for this network.', 'Choose a network the provider supports.', 'warning', false],
  CHAIN_MISMATCH: ['Wrong network', 'The RPC provider or the transaction is for another network than the one you chose.', 'Check the network and the RPC provider setting.', 'danger', false],
  // REG-09: the caller goes back to the review, collects the repeat-payment acknowledgement and only then passes
  // `repeatPayment: true` to authorize (authorizationSummary `repeatPayment`).
  REPEAT_PAYMENT: [
    'Same payment already on record', 'A payment with the same recipient, token and amount is already confirmed on the chain, or may already have been made. Nothing was sent now.',
    'Check that you did not mean the first payment. If you want to pay it again, go back to the review and confirm that you pay twice.', 'warning', false,
  ],
  PORT_TIMEOUT: ['Took too long', 'A step that talks to an outside service took too long and was stopped.', 'Check the transaction status, then try again.', 'warning', true],
  RETRY_NOT_EXCLUSIVE: ['Retry must reuse the same funds', 'An earlier attempt may still be included later, so a retry must spend at least one of the same funds. This one does not.', 'Retry with the same funds, or wait until the earlier attempt is settled.', 'warning', false],
  NULLIFIER_SPENT: ['Funds already spent', 'Funds in this payment were already spent on the chain, possibly by an earlier attempt.', 'Do not send it again. Rescan your balance and check the transaction status.', 'warning', false],
  ENGINE_MISMATCH: ['Wrong wallet loaded', 'The wallet loaded on this device is not the wallet this payment was prepared for.', 'Load the right wallet, or restore it from your recovery phrase.', 'danger', false],
  VERIFIER_KAT_FAILED: ['Proof self-test failed', 'The proof checker failed its built-in self-test in this browser, so no proof is trusted here.', 'Use another browser or device.', 'danger', false],
  POSEIDON_VECTOR_MISMATCH: ['Hash self-test failed', 'A built-in hash self-test failed in this browser, so nothing is prepared here.', 'Use another browser or device.', 'danger', false],
  GAS_BELOW_ESTIMATE: ['Gas limit too low', 'The gas limit of the transaction is below the estimate, so it could fail on the chain.', 'Get a new quote.', 'warning', true],
  TOKEN_DECIMALS_MISMATCH: ['Token details differ', 'The token decimals on the chain differ from the listed token, so amounts could be wrong.', 'Do not use this token until the listing is fixed.', 'danger', false],
  CONTRACT_PAUSED: ['Contract paused', 'The RAILGUN contract is paused, so nothing can be sent now.', 'Try again later.', 'warning', true],
  TOKEN_BLOCKED: ['Token blocked', 'The RAILGUN contract takes no new deposits of this token. Nothing was sent.', 'Choose another token.', 'warning', false],
  ABORTED: ['Stopped', 'This step was stopped before it finished.', 'Check the transaction status, then try again if needed.', 'neutral', true],
  INSUFFICIENT_BALANCE: ['Balance too low', 'Your balance is too low for this amount and its fees. A deposit uses the tokens in your public wallet, every other payment your spendable shielded balance.', 'Enter a smaller amount, or wait until more funds are available.', 'warning', false],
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

/**
 * REG-2, REG-5, FV-01: the failed condition behind a shared recovery reason (recovery/errors.ts `RecoveryDetail`; next
 * steps from recovery/README.md "Error details").
 */
const DETAIL_TEXT: Readonly<Record<RecoveryDetail, ErrorText>> = freeze({
  'backup-too-old': [
    'Confirm your backup again', 'You confirmed your recovery phrase too long ago. Shielded transfers and unshielding are blocked until you confirm it again; your balance stays visible.', 'Enter your recovery phrase again to confirm the backup.', 'warning', false,
  ],
  'chain-not-covered': ['Network not in the recovery record', 'The recovery record does not cover this network, so nothing can be spent on it.', 'Save a new recovery record that includes this network, then try again.', 'warning', false],
  'scan-start-unknown': [
    'Scan start not known', 'No safe block to start the balance scan from is known for a network in the recovery record.', 'This network cannot be restored here until its contract start block is configured.', 'warning', false,
  ],
  'journal-lost': [
    'Payment record lost', 'The record of earlier payments on this device was lost. Spending stays blocked: a payment it held may still go through, and no scan can show that.', 'Open the restore report. It says how to continue and what can be paid twice.', 'danger', false,
  ],
  'journal-behind': [
    'Payment record incomplete', 'This device holds fewer payment records than the recovery record counted. Spending stays blocked.', 'Reload the app. If the records are gone, restore the wallet and read the restore report.', 'danger', false,
  ],
  'intents-missing-from-journal': [
    'Earlier payment not on this device', 'The recovery record lists a payment that is not finished and that this device does not know. Spending stays blocked.', 'Reload the app. If the records are gone, restore the wallet and read the restore report.', 'danger', false,
  ],
  'intents-missing-from-inventory': [
    'Recovery record out of date', 'The recovery record does not list a payment that this device may have sent. Spending stays blocked until it does.', 'Save a new recovery record, then try again.', 'warning', true,
  ],
  'intent-unreconcilable': [
    'Payment cannot be looked up', 'The recovery record lists an unfinished payment without the data needed to find it on the chain. Spending stays blocked.', 'Save a new recovery record from the device that made the payment, or open the damaged payment records.', 'danger', false,
  ],
  'scan-starts-too-late': [
    'Scan started too late', 'The balance scan began after the first block that can hold your funds. The same scan again does not fix this.', 'Restore the wallet: a restore scans from the right block. Your recovery phrase is needed.', 'warning', false,
  ],
  'journal-loss-too-recent': [
    'More blocks needed first', 'The loss of the payment record can be accepted only after more blocks were checked since it was found.', 'Wait for more blocks, then run the restore again. If you have not run a restore since the loss, run one first.', 'info', true,
  ],
});
/** A recovery detail this version has no text for: the cause is unknown, so nothing suggests a retry. */
const UNKNOWN_DETAIL: ErrorText = freeze([
  'Recovery check failed', 'A recovery check failed for a cause this app version does not know. Spending stays blocked.', 'Do not send anything again. Use a newer app version, or ask for help with the restore report.', 'danger', false,
] as const);

const UNKNOWN: ErrorText = freeze(['Unexpected error', 'Something went wrong that the app does not recognise.', 'Check the transaction status before trying again.', 'danger', false] as const);

const view = (code: SettlementErrorCode, reason: SettlementErrorView['reason'], [title, summary, next, tone, retryable]: ErrorText, detail: SettlementErrorView['detail'] = null): SettlementErrorView =>
  freeze({ code, reason, detail, title: say(title), summary: say(summary), nextAction: say(next), tone, retryable });

function recoveryView(code: SettlementErrorCode, reason: RecoveryReason, detail: unknown): SettlementErrorView {
  if (detail === null || detail === undefined) return view(code, reason, RECOVERY_TEXT[reason]);
  if (typeof detail === 'string' && Object.hasOwn(DETAIL_TEXT, detail)) return view(code, reason, DETAIL_TEXT[detail as RecoveryDetail], detail as RecoveryDetail);
  return view(code, reason, UNKNOWN_DETAIL, 'unknown');
}

/**
 * Fixed text for any thrown value. A `RailgunRecoveryError` keeps its `reason` and `detail`, a `RailgunSettlementError`
 * its `reason`; a plain `SettlementError` uses its code; anything else is `INVALID_INPUT` with a generic text.
 * A `RailgunRequestError` gets the text for the payer (request/view.ts); the seller's panel calls `railgunRequestErrorView`.
 */
export function settlementErrorView(e: unknown): SettlementErrorView {
  if (!isSettlementError(e) || !Object.hasOwn(CODE_TEXT, e.code)) return view('INVALID_INPUT', null, UNKNOWN);
  const request = railgunRequestErrorView(e);
  if (request !== null) return freeze({ ...request, detail: null });
  if (isRecoveryError(e)) return Object.hasOwn(RECOVERY_TEXT, e.reason) ? recoveryView(e.code, e.reason, e.detail) : view(e.code, null, UNKNOWN);
  if (isRailgunError(e)) return Object.hasOwn(RAILGUN_TEXT, e.reason) ? view(e.code, e.reason, RAILGUN_TEXT[e.reason]) : view(e.code, null, UNKNOWN);
  return view(e.code, null, CODE_TEXT[e.code]);
}
