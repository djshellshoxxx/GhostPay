import { bytesToHex, isAddress, numberToHex, type Address } from 'viem';
import { assertTestnet, isTestnetChainId } from '../chainGuard.js';
import { PayerSponsorError, ensure } from '../errors.js';
import { PAYER_PUBLIC_LINE, SPONSOR_TRUST_LINE } from '../modes.js';
import {
  UNKNOWN_BUNDLE_ID_CODE,
  assertReviewedCalls,
  buildSendCallsRequest,
  notSentReason,
  parseCallsStatus,
  parseChainCapabilities,
  parseSendCallsResult,
  providerErrorCode,
  type NotSentReason,
  type ReviewedCall,
  type SendCallsRequest,
  type WalletBatchState,
} from './eip5792.js';
import { deepFreeze, type PaymasterEndpoint } from './paymaster.js';

/** Minimal EIP-1193 provider: the payer's own wallet (any origin or disclosure gate is the caller's wrapper). */
export interface Eip1193Like {
  request(args: { readonly method: string; readonly params?: readonly unknown[] }): Promise<unknown>;
}

/** User settings. Sponsorship is off unless `enabled` is exactly `true`. */
export interface SponsorshipSettings {
  readonly enabled: boolean;
  /** Validated with {@link parsePaymasterEndpoint}. */
  readonly paymaster?: PaymasterEndpoint | undefined;
}

/** Default: off, no paymaster. Nothing is queried or sent in this state. */
export const DEFAULT_SPONSORSHIP_SETTINGS: SponsorshipSettings = Object.freeze({ enabled: false });

/** Offer lifetime bounds and default (P09: 10 to 300 seconds). */
export const OFFER_VALIDITY_MS = Object.freeze({ min: 10_000, max: 300_000, default: 120_000 });

/** Input of {@link planSponsorship}. */
export interface PlanSponsorshipInput {
  readonly provider: Eip1193Like;
  readonly settings: SponsorshipSettings;
  readonly chainId: number;
  /** Connected payer account (the `from` of the batch). */
  readonly account: Address;
  /** The reviewed calls of the normal payment, in order. */
  readonly calls: readonly ReviewedCall[];
  /** Current time, epoch milliseconds. */
  readonly nowMs: number;
  /** Latest time the reviewed calls may still be sent (for example the router deadline); the offer never outlives it. */
  readonly notAfterMs: number;
  /** Offer lifetime within {@link OFFER_VALIDITY_MS}. */
  readonly validForMs?: number;
}

/** Why sponsorship cannot be offered although the user turned it on. */
export type UnavailableReason =
  | 'CHAIN_NOT_ALLOWED'
  | 'NO_PAYMASTER_URL'
  | 'NO_EIP5792'
  | 'UNAUTHORIZED'
  | 'CAPABILITY_QUERY_FAILED'
  | 'PAYMASTER_UNSUPPORTED'
  | 'ATOMIC_UNSUPPORTED';

/**
 * The normal, unsponsored payment: exactly the reviewed calls. The user turned sponsorship on, so
 * the UI must ask before paying gas from the wallet (no silent downgrade).
 */
export interface UnsponsoredFallback {
  readonly calls: readonly ReviewedCall[];
  readonly requiresUserChoice: true;
}

/** Stable notice codes of the cost and disclosure summary. */
export type SponsorshipNoticeCode =
  | 'GAS_PAYER'
  | 'WALLET_DECIDES'
  | 'NO_ADDED_FEE'
  | 'URL_TO_WALLET'
  | 'THIRD_PARTY'
  | 'SPONSOR_SEES'
  | 'PAYER_PUBLIC'
  | 'ACCOUNT_UPGRADE'
  | 'TESTNET_ONLY';

/** One summary line: a stable code for translation and the English sentence. */
export interface SponsorshipNotice {
  readonly code: SponsorshipNoticeCode;
  readonly text: string;
}

/** Who pays what, shown before the user authorizes. */
export interface SponsorshipSummary {
  /** GhostPay only asks; the wallet decides (ERC-7677: apps must not assume the paymaster pays). */
  readonly gasPayer: 'paymaster-requested';
  /** Scheme, host and port of the paymaster service; never its path or query (may hold an access key). */
  readonly paymasterOrigin: string;
  /** Calls GhostPay adds for sponsorship. */
  readonly addedCalls: 0;
  /** Token fee GhostPay adds for sponsorship, base units. Fees of the paymaster or wallet are outside the reviewed calls. */
  readonly addedTokenFee: 0n;
  /** The wallet reported `atomic: ready` and may ask to upgrade the account before sending. */
  readonly accountUpgradeMayBePrompted: boolean;
  readonly notices: readonly SponsorshipNotice[];
}

/** A sponsorship the user may authorize until `expiresAtMs`. */
export interface SponsorshipOffer {
  readonly chainId: number;
  readonly account: Address;
  /** Frozen copy of the reviewed calls. */
  readonly calls: readonly ReviewedCall[];
  readonly paymaster: PaymasterEndpoint;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly summary: SponsorshipSummary;
}

/** Result of {@link planSponsorship}. */
export type SponsorshipPlan =
  /** Setting off: use the normal payment path; the wallet was not queried. */
  | { readonly kind: 'off' }
  /** The reviewed calls are already past their deadline: review again. */
  | { readonly kind: 'expired' }
  | { readonly kind: 'unavailable'; readonly reason: UnavailableReason; readonly fallback: UnsponsoredFallback }
  | { readonly kind: 'offer'; readonly offer: SponsorshipOffer };

/** The user's explicit consent to one offer. */
export interface SponsorshipConsent {
  /** Must be exactly `true`: the user saw every notice of the summary. */
  readonly acknowledged: true;
  readonly nowMs: number;
}

/** An authorized, not yet sent sponsorship. Usable once, only when created by {@link authorizeSponsorship}. */
export interface SponsorshipAuthorization {
  readonly offer: SponsorshipOffer;
  /** The exact `wallet_sendCalls` parameters that will be sent (deep-frozen). */
  readonly request: SendCallsRequest;
  readonly authorizedAtMs: number;
}

/** Result of {@link sendSponsoredCalls}. */
export type SponsoredSendOutcome =
  | { readonly kind: 'submitted'; readonly id: string }
  /** The wallet refused before sending anything. */
  | { readonly kind: 'not-sent'; readonly reason: NotSentReason; readonly fallback: UnsponsoredFallback }
  /** Authorization expired (or the clock moved backwards) before the wallet was asked: review again. */
  | { readonly kind: 'expired' }
  /** The wallet may have sent the batch. Never fall back; check {@link readSponsoredCallsStatus} with `id`. */
  | { readonly kind: 'outcome-unknown'; readonly id: string };

/** Result of {@link readSponsoredCallsStatus}. Never proof of payment. */
export type SponsoredCallsStatus =
  | { readonly state: Exclude<WalletBatchState, 'not-included'>; readonly transactionHashes: readonly `0x${string}`[] }
  /** Wallet says the batch was not included and will not be retried; nothing of it is on chain. */
  | { readonly state: 'not-included'; readonly transactionHashes: readonly `0x${string}`[]; readonly fallback: UnsponsoredFallback }
  /**
   * The wallet does not know the id this authorization sent (EIP-5792 5730). The user must still
   * confirm that no wallet prompt is open before paying without sponsorship.
   */
  | { readonly state: 'unknown-to-wallet'; readonly fallback: UnsponsoredFallback };

const issued = new WeakSet<SponsorshipAuthorization>();
const consumed = new WeakSet<SponsorshipAuthorization>();

/**
 * Decides whether a sponsored payment can be offered for the reviewed calls. Off by default: when
 * the setting is off nothing is validated or queried. Otherwise it checks the testnet allowlist, the
 * configured paymaster URL and the payment deadline before asking the wallet (one
 * `wallet_getCapabilities` request for this chain) for `paymasterService` and, for more than one
 * call, `atomic` support.
 *
 * @param input See {@link PlanSponsorshipInput}.
 * @returns The plan.
 * @throws PayerSponsorError `INVALID_ARGUMENT` for malformed calls, account, chain or times.
 */
export async function planSponsorship(input: PlanSponsorshipInput): Promise<SponsorshipPlan> {
  if (input.settings.enabled !== true) return { kind: 'off' };
  assertReviewedCalls(input.calls);
  ensure(typeof input.account === 'string' && isAddress(input.account), 'account must be an address');
  ensure(Number.isSafeInteger(input.chainId) && input.chainId > 0, 'chainId must be a positive integer');
  ensure(Number.isSafeInteger(input.nowMs) && input.nowMs >= 0, 'nowMs must be a non-negative integer');
  ensure(Number.isSafeInteger(input.notAfterMs), 'notAfterMs must be an integer');
  const validFor = input.validForMs ?? OFFER_VALIDITY_MS.default;
  ensure(
    Number.isSafeInteger(validFor) && validFor >= OFFER_VALIDITY_MS.min && validFor <= OFFER_VALIDITY_MS.max,
    'validForMs out of range',
  );
  const calls = deepFreeze(input.calls.map((c) => ({ to: c.to, data: c.data, value: c.value })));
  const fallback: UnsponsoredFallback = Object.freeze({ calls, requiresUserChoice: true });
  const unavailable = (reason: UnavailableReason): SponsorshipPlan => ({ kind: 'unavailable', reason, fallback });
  if (!isTestnetChainId(input.chainId)) return unavailable('CHAIN_NOT_ALLOWED');
  const paymaster = input.settings.paymaster;
  if (paymaster === undefined) return unavailable('NO_PAYMASTER_URL');
  const expiresAtMs = Math.min(input.nowMs + validFor, input.notAfterMs);
  if (expiresAtMs <= input.nowMs) return { kind: 'expired' };
  let raw: unknown;
  try {
    raw = await input.provider.request({
      method: 'wallet_getCapabilities',
      params: [input.account, [numberToHex(input.chainId)]],
    });
  } catch (e) {
    const code = providerErrorCode(e);
    if (code === 4100) return unavailable('UNAUTHORIZED');
    if (code === 4200 || code === -32601 || code === -32004) return unavailable('NO_EIP5792');
    return unavailable('CAPABILITY_QUERY_FAILED');
  }
  const caps = parseChainCapabilities(raw, input.chainId);
  if (!caps.paymasterService) return unavailable('PAYMASTER_UNSUPPORTED');
  if (calls.length > 1 && caps.atomic !== 'supported' && caps.atomic !== 'ready') return unavailable('ATOMIC_UNSUPPORTED');
  const upgrade = calls.length > 1 && caps.atomic === 'ready';
  return {
    kind: 'offer',
    offer: Object.freeze({
      chainId: input.chainId,
      account: input.account,
      calls,
      paymaster,
      createdAtMs: input.nowMs,
      expiresAtMs,
      summary: summarize(paymaster, upgrade),
    }),
  };
}

/**
 * Records the user's explicit consent to `offer` and fixes the exact request (with a fresh random
 * EIP-5792 batch id, so an uncertain send can be looked up later).
 *
 * @param offer Offer from {@link planSponsorship}.
 * @param consent Explicit acknowledgement and the current time.
 * @param randomBytes Byte source (defaults to `crypto.getRandomValues`); injectable for tests.
 * @returns A single-use authorization.
 * @throws PayerSponsorError `INVALID_ARGUMENT` without acknowledgement, `QUOTE_EXPIRED` when the
 *   offer expired or the clock moved backwards since it was made.
 */
export function authorizeSponsorship(
  offer: SponsorshipOffer,
  consent: SponsorshipConsent,
  randomBytes: (b: Uint8Array) => Uint8Array = (b) => crypto.getRandomValues(b),
): SponsorshipAuthorization {
  ensure((consent.acknowledged as unknown) === true, 'explicit acknowledgement required');
  assertTestnet(offer.chainId);
  if (!Number.isSafeInteger(consent.nowMs) || consent.nowMs < offer.createdAtMs || consent.nowMs >= offer.expiresAtMs) {
    throw new PayerSponsorError('QUOTE_EXPIRED', 'sponsorship offer expired; review again');
  }
  const request = buildSendCallsRequest({
    chainId: offer.chainId,
    from: offer.account,
    calls: offer.calls,
    id: bytesToHex(randomBytes(new Uint8Array(32))),
    paymaster: { url: offer.paymaster.url, context: offer.paymaster.context },
  });
  const auth: SponsorshipAuthorization = Object.freeze({ offer, request, authorizedAtMs: consent.nowMs });
  issued.add(auth);
  return auth;
}

/**
 * Sends the authorized batch once through `wallet_sendCalls`. The wallet receives a copy of
 * `authorization.request`: the reviewed calls plus the `paymasterService` capability, nothing else.
 *
 * @param provider The payer's wallet.
 * @param authorization From {@link authorizeSponsorship}; consumed even when sending fails.
 * @param nowMs Current time, epoch milliseconds.
 * @returns Outcome; only `not-sent` carries a fallback.
 * @throws PayerSponsorError `INVALID_ARGUMENT` for an authorization that was not issued here or was
 *   already used; `MAINNET_FORBIDDEN` off the testnet allowlist.
 */
export async function sendSponsoredCalls(
  provider: Eip1193Like,
  authorization: SponsorshipAuthorization,
  nowMs: number,
): Promise<SponsoredSendOutcome> {
  if (!issued.has(authorization) || consumed.has(authorization)) {
    throw new PayerSponsorError('INVALID_ARGUMENT', 'authorization is unknown or already used');
  }
  consumed.add(authorization);
  const { offer, request } = authorization;
  assertTestnet(offer.chainId);
  if (!Number.isSafeInteger(nowMs) || nowMs < authorization.authorizedAtMs || nowMs >= offer.expiresAtMs) {
    return { kind: 'expired' };
  }
  let raw: unknown;
  try {
    raw = await provider.request({ method: 'wallet_sendCalls', params: [JSON.parse(JSON.stringify(request)) as unknown] });
  } catch (e) {
    const reason = notSentReason(e);
    if (reason === undefined) return { kind: 'outcome-unknown', id: request.id };
    return { kind: 'not-sent', reason, fallback: fallbackOf(offer) };
  }
  const id = parseSendCallsResult(raw);
  return id === undefined ? { kind: 'outcome-unknown', id: request.id } : { kind: 'submitted', id };
}

/**
 * Asks the wallet for the state of a sponsored batch (`wallet_getCallsStatus`). A fallback is only
 * returned when the wallet says nothing of the batch reached the chain.
 *
 * @param provider The payer's wallet.
 * @param authorization The authorization the batch was sent with.
 * @param id Batch id returned by the wallet, or the authorization's own id after an uncertain send.
 * @returns Wallet-reported state; verify inclusion on your own RPC before treating it as paid.
 */
export async function readSponsoredCallsStatus(
  provider: Eip1193Like,
  authorization: SponsorshipAuthorization,
  id: string,
): Promise<SponsoredCallsStatus> {
  ensure(issued.has(authorization), 'authorization is unknown');
  let raw: unknown;
  try {
    raw = await provider.request({ method: 'wallet_getCallsStatus', params: [id] });
  } catch (e) {
    if (providerErrorCode(e) === UNKNOWN_BUNDLE_ID_CODE && id === authorization.request.id) {
      return { state: 'unknown-to-wallet', fallback: fallbackOf(authorization.offer) };
    }
    return { state: 'unknown', transactionHashes: [] };
  }
  const status = parseCallsStatus(raw, authorization.offer.chainId);
  if (status.state === 'not-included') {
    return { state: 'not-included', transactionHashes: status.transactionHashes, fallback: fallbackOf(authorization.offer) };
  }
  return { state: status.state, transactionHashes: status.transactionHashes };
}

function fallbackOf(offer: SponsorshipOffer): UnsponsoredFallback {
  return Object.freeze({ calls: offer.calls, requiresUserChoice: true });
}

/** English notice text; the web layer translates by {@link SponsorshipNoticeCode}. */
function summarize(paymaster: PaymasterEndpoint, upgrade: boolean): SponsorshipSummary {
  const notices: SponsorshipNotice[] = [
    { code: 'GAS_PAYER', text: `GhostPay asks your wallet to let the paymaster service at ${paymaster.origin} pay the network fee (gas) for these calls.` },
    { code: 'WALLET_DECIDES', text: 'Your wallet makes the final choice: it may use a different paymaster or ask you to pay the gas. Check the wallet prompt before you confirm.' },
    { code: 'NO_ADDED_FEE', text: 'GhostPay adds no fee and no extra call for sponsorship. The calls you reviewed are sent unchanged; any fee the paymaster service or your wallet charges is outside them and only your wallet can show it.' },
    { code: 'URL_TO_WALLET', text: 'Your wallet, not GhostPay, contacts the paymaster service. The full address you entered, including any access key in it, is given to your wallet.' },
    { code: 'THIRD_PARTY', text: 'The paymaster service is a third party you chose. GhostPay does not operate, pay for or vouch for it.' },
    { code: 'SPONSOR_SEES', text: `${SPONSOR_TRUST_LINE} Your wallet's bundler sees the same.` },
    { code: 'PAYER_PUBLIC', text: PAYER_PUBLIC_LINE },
  ];
  if (upgrade) {
    notices.push({ code: 'ACCOUNT_UPGRADE', text: 'Your wallet may first ask to upgrade this account to a smart account (EIP-7702). That change comes from your wallet, is not one of the reviewed calls and can stay in effect after this payment.' });
  }
  notices.push({ code: 'TESTNET_ONLY', text: 'Testnet only. Gas sponsorship is experimental and unaudited.' });
  return deepFreeze({
    gasPayer: 'paymaster-requested',
    paymasterOrigin: paymaster.origin,
    addedCalls: 0,
    addedTokenFee: 0n,
    accountUpgradeMayBePrompted: upgrade,
    notices,
  });
}
