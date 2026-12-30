import type { Hex } from '@ghostpay/chain-adapters';
import type { MessageKey } from '../i18n/catalog';
import { UserFacingError, displayMessage, type MessageDescriptor } from './errors';
import { FUNDS_REFUSAL_KEYS } from './fundsKeys';

/** Presentation states only: callers must supply observed evidence, never infer finality from a signature or hash. */
export type TransactionPhase = 'prepared' | 'awaiting-authorization' | 'signed' | 'broadcast-attempted'
  | 'broadcast-unknown' | 'pending-confirmation' | 'confirmed' | 'failed' | 'replaced' | 'reorganized'
  | 'unsupported' | 'verification-incomplete';

export interface TransactionOutcome {
  readonly phase: TransactionPhase;
  readonly message: MessageDescriptor;
  /** Exact references and diagnostic codes are data, never translated or reconstructed from prose. */
  readonly hash?: Hex;
  /** Locally derived public reference on a non-EVM chain (for example a Solana signature or Bitcoin txid). */
  readonly reference?: string;
  readonly approvalHash?: Hex;
  readonly code?: string | number;
}

export const TRANSACTION_PHASE_KEYS: Readonly<Record<TransactionPhase, MessageKey>> = {
  prepared: 'transaction.phase.prepared',
  'awaiting-authorization': 'transaction.phase.authorization',
  signed: 'transaction.phase.signed',
  'broadcast-attempted': 'transaction.phase.broadcastAttempted',
  'broadcast-unknown': 'transaction.phase.broadcastUnknown',
  'pending-confirmation': 'transaction.phase.pending',
  confirmed: 'transaction.phase.confirmed',
  failed: 'transaction.phase.failed',
  replaced: 'transaction.phase.replaced',
  reorganized: 'transaction.phase.reorganized',
  unsupported: 'transaction.phase.unsupported',
  'verification-incomplete': 'transaction.phase.incomplete',
};

export class TransactionOutcomeError extends UserFacingError {
  public constructor(public readonly outcome: TransactionOutcome) {
    super(outcome.message);
    this.name = 'TransactionOutcomeError';
  }
}

export class WalletRequestRejectedError extends UserFacingError {
  public readonly rpcCode = 4001;
  public constructor() {
    super({ key: 'error.wallet.youRejectedTheRequestInYourWallet' });
    this.name = 'WalletRequestRejectedError';
  }
}

type ReferencedBroadcastPhase = 'broadcast-attempted' | 'broadcast-unknown' | 'pending-confirmation' | 'verification-incomplete';

const REFERENCED_BROADCAST_KEYS: Readonly<Record<ReferencedBroadcastPhase, MessageKey>> = {
  'broadcast-attempted': 'chainView.broadcast.attempted',
  'broadcast-unknown': 'chainView.broadcast.unknown',
  'pending-confirmation': 'chainView.broadcast.pending',
  'verification-incomplete': 'chainView.broadcast.mismatch',
};

/** A locally signed transaction keeps its exact reference through an uncertain or mismatched RPC response. */
export function referencedBroadcastOutcome(phase: ReferencedBroadcastPhase, reference: string): TransactionOutcome {
  return {
    phase,
    reference,
    ...(phase === 'broadcast-unknown' ? { code: 'RPC_BROADCAST_UNVERIFIED' }
      : phase === 'verification-incomplete' ? { code: 'RPC_REFERENCE_MISMATCH' } : {}),
    message: phase === 'broadcast-unknown' || phase === 'verification-incomplete'
      ? { key: REFERENCED_BROADCAST_KEYS[phase] }
      : { key: REFERENCED_BROADCAST_KEYS[phase], values: { reference } },
  };
}

/** The first argument retains the legacy source-string API; UI consumers retain the structured second argument. */
export type TransactionStatusFn = (message: string, outcome?: TransactionOutcome) => void;

export function reportTransactionStatus(status: TransactionStatusFn, outcome: TransactionOutcome): void {
  status(displayMessage(outcome.message), outcome);
}

/** Specific context-safe details, never English sentence stripping or arbitrary exception text. */
function afterApprovalDetail(error: unknown, requested: boolean): MessageDescriptor {
  if (error instanceof TransactionOutcomeError) return error.outcome.message;
  if (error instanceof WalletRequestRejectedError) return { key: 'transaction.detail.walletRejected', values: { code: String(error.rpcCode) } };
  if (error instanceof UserFacingError) {
    switch (error.translation?.key) {
      case 'error.pay.thisInvoiceHasExpiredNothingWasSent': return { key: 'transaction.detail.invoiceExpired' };
      case 'error.pay.theSellerSPriceQuoteHasExpiredNothingWasSent': return { key: 'transaction.detail.quoteExpired' };
      case 'error.pay.theGasBufferQuoteExpiredBeforeSendingNothingWasSent': return { key: 'transaction.detail.bufferExpired' };
      case 'pay.approval.partial': return requested ? { key: 'transaction.detail.reviewWallet' } : error.translation;
      default:
        // A funds refusal (GP-1230-S7-FUNDS) keeps its amounts when nothing was requested in this step.
        if (error.translation !== undefined && FUNDS_REFUSAL_KEYS.includes(error.translation.key)) {
          return requested ? { key: 'transaction.detail.insufficientFunds' } : error.translation;
        }
        break;
    }
  }
  return { key: requested ? 'transaction.detail.reviewWallet' : 'transaction.detail.reviewAgain' };
}

/** An approval is already on chain. A later payment handoff must never become a claim that nothing was sent. */
export function approvedPaymentOutcome(error: unknown, requested: boolean, approvalHash?: Hex): TransactionOutcome {
  const outcome = error instanceof TransactionOutcomeError ? error.outcome : undefined;
  const code = error instanceof WalletRequestRejectedError ? error.rpcCode : outcome?.code;
  const alreadyBroadcast = outcome !== undefined
    && outcome.phase !== 'prepared'
    && outcome.phase !== 'awaiting-authorization'
    && outcome.phase !== 'signed'
    && outcome.phase !== 'unsupported';
  const effectiveRequested = requested || alreadyBroadcast;
  return {
    phase: outcome?.phase === 'verification-incomplete' ? 'verification-incomplete' : effectiveRequested ? 'broadcast-unknown' : 'prepared',
    ...(outcome?.hash === undefined ? {} : { hash: outcome.hash }),
    ...(approvalHash === undefined ? {} : { approvalHash }),
    ...(code === undefined ? {} : { code }),
    message: {
      key: effectiveRequested ? 'transaction.approved.paymentUnknown' : 'transaction.approved.paymentNotSent',
      values: {
        detail: afterApprovalDetail(error, effectiveRequested),
      },
    },
  };
}

// i18n-use: error.pay.theGasBufferQuoteExpiredBeforeSendingNothingWasSent error.pay.theSellerSPriceQuoteHasExpiredNothingWasSent error.pay.thisInvoiceHasExpiredNothingWasSent transaction.approved.paymentNotSent transaction.approved.paymentUnknown transaction.detail.bufferExpired transaction.detail.invoiceExpired transaction.detail.quoteExpired transaction.detail.reviewAgain transaction.detail.reviewWallet transaction.phase.authorization transaction.phase.broadcastAttempted transaction.phase.broadcastUnknown transaction.phase.confirmed transaction.phase.failed transaction.phase.incomplete transaction.phase.pending transaction.phase.prepared transaction.phase.reorganized transaction.phase.replaced transaction.phase.signed transaction.phase.unsupported

// i18n-use: chainView.broadcast.attempted chainView.broadcast.unknown chainView.broadcast.pending chainView.broadcast.mismatch

// i18n-use: error.wallet.youRejectedTheRequestInYourWallet transaction.detail.walletRejected
// i18n-use: transaction.detail.insufficientFunds
