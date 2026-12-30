import {
  FEE_SCHEDULE,
  assertPreviewMatchesCalldata,
  buildPermitTypedData,
  calculateBuffer,
  createAggregatorReader,
  createEvmAdapter,
  decodePaymentCalldata,
  erc20Abi,
  erc2612PermitAbi,
  erc20MetadataAbi,
  fiatToTokenAmount,
  findChain,
  findFeed,
  findToken,
  parseQuantity,
  permitDigest,
  readPrice,
  type Address,
  type BuiltPayment,
  type ChainAdapter,
  type ChainConfig,
  type DeploymentManifest,
  type Hex,
  type PaymentRequest,
  type PermitPreflightReader,
  type PermitReader,
  type PermitState,
  type PermitTypedData,
  type RpcClient,
  type TokenConfig,
} from '@ghostpay/chain-adapters';
import { checkExpiry, type ExpiryStatus, type Invoice, type ParsedInvoice } from '@ghostpay/invoice-schema';
import { decodeFunctionData, decodeFunctionResult, encodeFunctionData, getAddress, recoverAddress } from 'viem/utils';
import { PreparedPaymentStaleError, UserFacingError, displayMessage, type MessageDescriptor } from './errors';
import type { MessageKey } from '../i18n/catalog';
import type { Translator } from '../i18n/translator';
import { fiatDecimals, formatFiat, formatUnits } from './format';
import { computeTotals } from './invoiceCreate';
import type { ManifestState } from './manifest';
import { sweepFeeFields, sweepFeeReserve } from './opStackFee';
import { reportsRevert } from './txGuard';

export type TrustView = (
  | { readonly kind: 'invalid-signature'; readonly text: string }
  | { readonly kind: 'valid-signature'; readonly text: string }
  | { readonly kind: 'trusted-seller'; readonly text: string }
) & { readonly message: MessageDescriptor };

/**
 * ADR-0010 wording rule: a valid signature never reads as "verified seller". Only a pinned key may be called pinned.
 * With `pins`, a valid signature is labelled by those pins instead of the ones the invoice was opened with.
 */
export function trustView(parsed: ParsedInvoice, pins?: readonly string[]): TrustView {
  const key = parsed.invoice.signer;
  if (parsed.trust === 'invalid-signature') {
    const message: MessageDescriptor = { key: 'pay.review.invalidSignature' };
    return { kind: 'invalid-signature', text: displayMessage(message), message };
  }
  if (pins === undefined ? parsed.trust === 'trusted-seller' : pins.some((pin) => pin.toLowerCase() === key)) {
    const message: MessageDescriptor = { key: 'pay.review.pinnedSignature', values: { key } };
    return { kind: 'trusted-seller', text: displayMessage(message), message };
  }
  const message: MessageDescriptor = { key: 'pay.review.unpinnedSignature', values: { key } };
  return { kind: 'valid-signature', text: displayMessage(message), message };
}

export interface Review {
  readonly invoice: Invoice;
  readonly trust: TrustView;
  readonly encrypted: boolean;
  readonly expiry: ExpiryStatus;
  readonly chain: ChainConfig | undefined;
  readonly token: { readonly symbol: string; readonly decimals: number; readonly address: Address | 'native'; readonly config: TokenConfig | undefined } | undefined;
  readonly totals: { readonly subtotal: bigint; readonly tax: bigint; readonly total: bigint };
  readonly manifest: DeploymentManifest | undefined;
  /** Reasons payment cannot proceed. Empty means the review may continue. */
  readonly blockers: readonly string[];
  readonly blockerMessages: readonly MessageDescriptor[];
  /** Things the payer should check before paying. They never block (L2-F4). */
  readonly warnings: readonly string[];
  readonly warningMessages: readonly MessageDescriptor[];
}

/**
 * Fiat currency each stablecoin symbol is designed to track. Used only to compare a fixed token amount with a
 * same-currency fiat total in the review (L2-F4): never as a price, never to block.
 */
const STABLECOIN_CURRENCY: ReadonlyMap<string, string> = new Map([['USDC', 'USD'], ['EURC', 'EUR']]);

/**
 * L2-F4: in `fixed_token` mode the payer pays the token amount, and the fiat total is only the seller's statement that
 * nothing converts or checks. For a USD or EUR stablecoin and a total in that same currency, a difference of more than
 * 1 % is flagged so the payer reads the amount they will really pay. No price feed is used; an invoice with no line
 * items and a zero total states no fiat figure, so there is nothing to compare.
 */
export function fixedAmountWarnings(inv: Invoice, token: Review['token']): readonly string[] {
  return fixedAmountWarningMessages(inv, token).map((message) => displayMessage(message));
}

function fixedAmountWarningMessages(inv: Invoice, token: Review['token']): readonly MessageDescriptor[] {
  if (inv.amountPolicy.mode !== 'fixed_token' || token === undefined || STABLECOIN_CURRENCY.get(token.symbol) !== inv.fiat.currency) return [];
  const fiat = BigInt(inv.fiat.minorUnits);
  if (fiat === 0n && inv.lineItems.length === 0) return [];
  const amount = BigInt(inv.amountPolicy.tokenAmount);
  // Both at one scale: token base units times 10^fiatDecimals, fiat minor units times 10^tokenDecimals.
  const a = amount * 10n ** BigInt(fiatDecimals(inv.fiat.currency));
  const f = fiat * 10n ** BigInt(token.decimals);
  if ((a > f ? a - f : f - a) * 100n <= f) return [];
  return [
    { key: 'pay.review.fixedAmountMismatch', values: { symbol: token.symbol, currency: inv.fiat.currency, amount: formatUnits(amount, token.decimals), fiat: formatFiat(fiat, inv.fiat.currency) } },
  ];
}

/** Resolves chain/token and collects every reason the payment must not proceed, plus non-blocking warnings. Pure. */
export function reviewInvoice(parsed: ParsedInvoice, nowSeconds: number, manifest: ManifestState): Review {
  const inv = parsed.invoice;
  const blockerMessages: MessageDescriptor[] = [];
  const trust = trustView(parsed);
  if (trust.kind === 'invalid-signature') blockerMessages.push(trust.message);
  const expiry = checkExpiry(inv, nowSeconds);
  if (expiry.invoiceExpired) blockerMessages.push({ key: 'pay.review.invoiceExpired' });
  if (inv.amountPolicy.mode === 'fiat_quote' && expiry.quoteExpired) blockerMessages.push({ key: 'pay.review.quoteExpired' });
  const totals = computeTotals(inv.lineItems, inv.tax.rateBps, BigInt(inv.tax.minorUnits));
  if (inv.lineItems.length > 0 && totals.total !== BigInt(inv.fiat.minorUnits)) {
    blockerMessages.push({ key: 'pay.review.totalsMismatch' });
  }
  const chain = findChain(inv.chainId);
  if (chain === undefined) blockerMessages.push({ key: 'pay.review.unknownChain', values: { chain: String(inv.chainId) } });
  else if (!chain.enabled) blockerMessages.push({ key: 'pay.review.disabledChain', values: { chain: chain.name } });
  let token: Review['token'];
  if (inv.token === 'native') {
    token = { symbol: chain?.nativeSymbol ?? 'native', decimals: 18, address: 'native', config: undefined };
  } else {
    const cfg = findToken(inv.chainId, inv.token);
    if (cfg === undefined) blockerMessages.push({ key: 'pay.review.disallowedToken' });
    else token = { symbol: cfg.symbol, decimals: cfg.decimals, address: cfg.address, config: cfg };
  }
  let loaded: DeploymentManifest | undefined;
  if (manifest.status === 'loaded') loaded = manifest.manifest;
  else if (chain?.enabled === true) {
    blockerMessages.push({ key: manifest.status === 'invalid' ? 'pay.review.invalidManifest' : 'pay.review.missingManifest' });
  }
  const warningMessages = fixedAmountWarningMessages(inv, token);
  return {
    invoice: inv, trust, encrypted: parsed.encrypted, expiry, chain, token, totals, manifest: loaded,
    blockerMessages, warningMessages,
    blockers: blockerMessages.map((message) => displayMessage(message)),
    warnings: warningMessages.map((message) => displayMessage(message)),
  };
}

/** A client that refuses all network use; lets the adapter build calldata with no RPC configured. */
export function offlineClient(chainId: number): RpcClient {
  const no = (): Promise<never> => Promise.reject(new UserFacingError({ key: 'error.pay.noRPCIsConfiguredForThisChain' }));
  return { chainId, request: no, blockNumber: no, getBlock: no, getLogs: no };
}

export interface PayContext {
  readonly review: Review;
  readonly adapter: ChainAdapter;
  readonly request: PaymentRequest;
  readonly manifest: DeploymentManifest;
  readonly chain: ChainConfig;
  readonly client: RpcClient;
  readonly quotedTokenAmount: bigint | undefined;
}

export interface FeedDeps {
  readonly findFeedFn?: typeof findFeed;
  readonly nowSeconds: number;
}

/** Minimum tolerated Chainlink price-feed age window in seconds. */
export const MIN_PRICE_AGE_SECONDS = 60;
/** Hard upper bound on tolerated Chainlink price-feed age in seconds (24 hours). */
export const MAX_PRICE_AGE_SECONDS = 86_400;

/**
 * Computes the tolerated Chainlink price age for a `fiat_quote` invoice: clamped to
 * `[MIN_PRICE_AGE_SECONDS, MAX_PRICE_AGE_SECONDS]`, never exceeding the invoice's quote lifetime, and tightened to
 * `feed.heartbeatSec` when the feed defines a valid positive integer heartbeat.
 */
export function quoteMaxAgeSeconds(
  invoiceQuote: Pick<Invoice['quote'], 'timestamp' | 'expiresAt'>,
  feed?: { readonly heartbeatSec?: number | undefined },
): bigint {
  const lifetime = Math.min(
    Math.max(invoiceQuote.expiresAt - invoiceQuote.timestamp, MIN_PRICE_AGE_SECONDS),
    MAX_PRICE_AGE_SECONDS,
  );
  const heartbeat = feed?.heartbeatSec;
  if (heartbeat !== undefined && Number.isSafeInteger(heartbeat) && heartbeat >= 1) {
    return BigInt(Math.min(lifetime, Math.min(heartbeat, MAX_PRICE_AGE_SECONDS)));
  }
  return BigInt(lifetime);
}

/**
 * Builds the payment request from a review that has no blockers. For `fiat_quote` invoices the token amount comes
 * from a configured Chainlink feed through the user's RPC; with no feed or no RPC this fails closed.
 */
export async function createPayContext(review: Review, client: RpcClient | undefined, deps: FeedDeps): Promise<PayContext> {
  const { chain, manifest, token } = review;
  if (review.blockers.length > 0 || chain === undefined || manifest === undefined || token === undefined) {
    throw new UserFacingError({ key: 'error.pay.thisPaymentIsBlockedResolveTheItemsInTheReview' });
  }
  const rpc = client ?? offlineClient(chain.chainId);
  const adapter = createEvmAdapter({ chain, deployment: manifest, client: rpc });
  let quoted: bigint | undefined;
  const inv = review.invoice;
  if (inv.amountPolicy.mode === 'fiat_quote') {
    if (client === undefined) throw new UserFacingError({ key: 'error.pay.thisInvoiceIsPricedInFiatConfigureAnRPCFor' });
    const feed = (deps.findFeedFn ?? findFeed)(chain.chainId, token.symbol, inv.fiat.currency);
    if (feed === undefined) {
      throw new UserFacingError({ key: 'error.pay.missingPriceFeed', values: { symbol: token.symbol, currency: inv.fiat.currency, chain: chain.name } });
    }
    const price = await readPrice(createAggregatorReader(client), feed.address, {
      now: BigInt(deps.nowSeconds),
      ...(feed.decimals === undefined ? {} : { expectedDecimals: feed.decimals }),
      maxAgeSeconds: quoteMaxAgeSeconds(inv.quote, feed),
    });
    quoted = fiatToTokenAmount({
      fiatMinorUnits: BigInt(inv.fiat.minorUnits),
      fiatDecimals: fiatDecimals(inv.fiat.currency),
      fiatCurrency: inv.fiat.currency,
      priceQuoteCurrency: feed.quote,
      price,
      tokenDecimals: token.decimals,
      side: 'payer',
    });
  }
  const request = adapter.buildPaymentRequest(inv, quoted === undefined ? {} : { quotedTokenAmount: quoted });
  return { review, adapter, request, manifest, chain, client: rpc, quotedTokenAmount: quoted };
}

/** Default direct ERC-20 sweep-gas estimate (per-token table fallback floor). Conservative for plain self-paid ERC-20 transfers. */
export const SWEEP_GAS_ESTIMATE = 100_000n;
/** Upper bound for a simulated direct ERC-20 sweep; above it the token is treated as unsuitable for a buffer (fail closed). */
export const MAX_SIMULATED_SWEEP_GAS = 500_000n;
/**
 * Default gas estimate for a relayed ERC-20 sweep (`GhostPaySweepRelayer`: permit + transferFrom + fee transfer).
 * Sized above observed ~536k gas relayed sweeps on Ethereum Sepolia proxy tokens; distinct from direct `ERC20.transfer` buffers.
 */
export const RELAYED_SWEEP_GAS_ESTIMATE = 600_000n;
/** Upper bound for a simulated relayed ERC-20 sweep (fail closed above 1,000,000 gas). */
export const MAX_SIMULATED_RELAYED_SWEEP_GAS = 1_000_000n;
/** Simulated gas is scaled by this margin (bps over 100 %) to absorb drift between the payer's and the stealth sweep. */
export const SWEEP_SIMULATION_MARGIN_BPS = 2_500n;
/** Hard cap on any gas buffer (0.01 native unit). */
export const MAX_BUFFER_WEI = 10n ** 16n;
/** Spec 13: a buffer quote older than 60 s is rejected. */
export const BUFFER_QUOTE_TTL_SECONDS = 60;

export type SweepGasMode = 'direct' | 'relayed';

export interface SweepGasBounds {
  readonly mode: SweepGasMode;
  readonly defaultGas: bigint;
  readonly maxSimulatedGas: bigint;
}

/** Returns the conservative gas floor and fail-closed simulation ceiling for direct vs relayed sweeps. */
export function sweepGasBounds(mode: SweepGasMode = 'direct'): SweepGasBounds {
  return mode === 'relayed'
    ? { mode: 'relayed', defaultGas: RELAYED_SWEEP_GAS_ESTIMATE, maxSimulatedGas: MAX_SIMULATED_RELAYED_SWEEP_GAS }
    : { mode: 'direct', defaultGas: SWEEP_GAS_ESTIMATE, maxSimulatedGas: MAX_SIMULATED_SWEEP_GAS };
}

/**
 * Validates a simulated sweep gas estimate against the mode's ceiling and applies
 * {@link SWEEP_SIMULATION_MARGIN_BPS}, floored at the mode's default estimate. Fails closed on non-positive or
 * over-ceiling gas.
 */
export function applySweepSimulationBounds(simulated: bigint, mode: SweepGasMode = 'direct'): bigint {
  const bounds = sweepGasBounds(mode);
  if (simulated <= 0n || simulated > bounds.maxSimulatedGas) {
    throw new UserFacingError({ key: 'error.pay.theSimulatedTokenTransferNeedsAnUnexpectedAmountOfGas' });
  }
  const margined = (simulated * (FEE_SCHEDULE.BPS + SWEEP_SIMULATION_MARGIN_BPS) + FEE_SCHEDULE.BPS - 1n) / FEE_SCHEDULE.BPS;
  return margined > bounds.defaultGas ? margined : bounds.defaultGas;
}

/** Fixed non-zero recipient for the sweep simulation, so the estimate includes a zero-to-non-zero balance write. */
const SWEEP_SIMULATION_RECIPIENT = '0x000000000000000000000000000000000000dEaD' as Address;
/**
 * Stand-in for what the buffer quote cannot know about the seller's later sweep (its destination, and without a
 * simulation the token and amount) when the L1 data fee is priced. Its bytes are high-entropy, as a real address or
 * amount is, so a compressing L1 fee does not understate the cost.
 */
const L1_FEE_PLACEHOLDER = '0x9e3779b97f4a7c15f39cc0605cedc8341082276b' as Address;
/** One-time addresses sweep with their first transaction. */
const SWEEP_NONCE = 0;

export interface BufferQuote {
  readonly bufferWei: bigint;
  readonly maxFeePerGas: bigint;
  readonly gasLimit: bigint;
  readonly safetyBps: bigint;
  readonly quotedAt: number;
  readonly expiresAt: number;
  /** `simulated`: gasLimit covers an `eth_estimateGas` of the token transfer; `default`: table value only. */
  readonly gasSource: 'simulated' | 'default';
  /** Set when a v2 invoice's `bufferPolicy.minWei` raised the estimate (ADR-0024); shown to the payer. */
  readonly raisedToSellerMinimum?: boolean;
  /**
   * OP Stack chains only (R04-2): the L1 data and operator fee reserve the direct sweep will demand (opStackFee.ts
   * `sweepFeeReserve`), included in `bufferWei`, and the transfer it was priced for, so the send-time recheck prices
   * the same transaction again. Absent on every other chain.
   */
  readonly opStackReserve?: { readonly reserveWei: bigint; readonly sweep?: SweepSimulation };
}

/** Whether the invoice lets the payer add a gas buffer at all (v1: yes; v2: only when the seller accepted). */
export function bufferOffered(invoice: Invoice): boolean {
  if (invoice.token === 'native') return false;
  return invoice.bufferPolicy === undefined || invoice.bufferPolicy.accepted;
}

/** Checks a buffer amount against the app cap and, for v2 invoices, the seller's policy (ADR-0024). */
function assertBufferWithinPolicy(bufferWei: bigint, invoice: Invoice): void {
  const p = invoice.bufferPolicy;
  if (p !== undefined && !p.accepted) throw new UserFacingError({ key: 'error.pay.theSellerDoesNotAcceptAGasBufferForThis' });
  if (bufferWei > MAX_BUFFER_WEI) throw new UserFacingError({ key: 'error.pay.theGasBufferExceedsTheSafetyCap' });
  if (p === undefined) return;
  if (bufferWei > BigInt(p.maxWei)) throw new UserFacingError({ key: 'error.pay.theGasBufferWouldExceedTheSellerSMaximumFor' });
  if (bufferWei < BigInt(p.minWei)) throw new UserFacingError({ key: 'error.pay.theGasBufferIsBelowTheSellerSMinimumFor' });
}

/**
 * Applies a v2 invoice's seller `bufferPolicy` to a fresh quote (ADR-0024): declined -> refused; an estimate below
 * `minWei` is raised to `minWei` (flagged so the UI shows it); anything above `min(maxWei, app cap)` is refused, as is a
 * seller floor above the app cap. v1 invoices return the quote unchanged.
 */
export function applyBufferPolicy(quote: BufferQuote, invoice: Invoice): BufferQuote {
  const p = invoice.bufferPolicy;
  if (p === undefined) return quote;
  if (!p.accepted) throw new UserFacingError({ key: 'error.pay.theSellerDoesNotAcceptAGasBufferForThis' });
  const min = BigInt(p.minWei);
  if (min > MAX_BUFFER_WEI) throw new UserFacingError({ key: 'error.pay.theSellerSMinimumGasBufferIsAboveThisApp' });
  const out = quote.bufferWei < min ? { ...quote, bufferWei: min, raisedToSellerMinimum: true } : quote;
  assertBufferWithinPolicy(out.bufferWei, invoice);
  return out;
}

/** Token transfer the seller's sweep will perform, simulated from the payer who holds the tokens now. */
export interface SweepSimulation {
  readonly token: Address;
  readonly from: Address;
  readonly amount: bigint;
}

/**
 * What the seller's direct sweep of this buffer will reserve beyond `gas * maxFeePerGas` at `gasPrice` (0n off OP Stack,
 * without an RPC call): the shared {@link sweepFeeReserve} formula, on the ERC-20 transfer the sweep signs, at the
 * buffer's gas limit. Unknown parts of that transfer use {@link L1_FEE_PLACEHOLDER}.
 */
function bufferFeeReserve(rpc: Pick<RpcClient, 'request' | 'chainId'>, gasLimit: bigint, gasPrice: bigint, sweep: SweepSimulation | undefined): Promise<bigint> {
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [L1_FEE_PLACEHOLDER, sweep?.amount ?? BigInt(L1_FEE_PLACEHOLDER)] });
  return sweepFeeReserve(rpc, { chainId: rpc.chainId, nonce: SWEEP_NONCE, ...sweepFeeFields(gasPrice, rpc.chainId), gas: gasLimit, to: sweep?.token ?? L1_FEE_PLACEHOLDER, value: 0n, data });
}

/**
 * Feature 1 / spec 13: native buffer sized from the user's RPC gas price and, when `sweep` is given, a token-specific
 * `eth_estimateGas` of the transfer. Simulation failure fails closed: a token whose transfer cannot be simulated may
 * have hooks or restrictions that a table default would underfund. On an OP Stack chain the buffer also holds the L1
 * data and operator fee reserve the direct sweep demands (R04-2); an unreadable fee oracle refuses the quote.
 */
export async function quoteBuffer(rpc: Pick<RpcClient, 'request' | 'chainId'>, nowSeconds: number, sweep?: SweepSimulation): Promise<BufferQuote> {
  let gasLimit = SWEEP_GAS_ESTIMATE;
  if (sweep !== undefined) {
    let simulated: bigint;
    try {
      const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [SWEEP_SIMULATION_RECIPIENT, sweep.amount] });
      simulated = parseQuantity(await rpc.request('eth_estimateGas', [{ from: sweep.from, to: sweep.token, data }]));
    } catch {
      throw new UserFacingError({ key: 'error.pay.theTokenTransferCouldNotBeSimulatedSoASafe' });
    }
    gasLimit = applySweepSimulationBounds(simulated, 'direct');
  }
  const gasPrice = parseQuantity(await rpc.request('eth_gasPrice', []));
  const { maxFeePerGas } = sweepFeeFields(gasPrice, rpc.chainId);
  let bufferWei = calculateBuffer({ estimatedSweepGas: gasLimit, maxFeePerGas, safetyBps: FEE_SCHEDULE.DEFAULT_BUFFER_SAFETY_BPS });
  const opStack = findChain(rpc.chainId)?.opStack === true;
  const reserveWei = opStack ? await bufferFeeReserve(rpc, gasLimit, gasPrice, sweep) : 0n;
  bufferWei += reserveWei;
  if (bufferWei > MAX_BUFFER_WEI) throw new UserFacingError({ key: 'error.pay.theEstimatedGasBufferExceedsTheSafetyCapGasLooks' });
  return {
    bufferWei, maxFeePerGas, gasLimit, safetyBps: FEE_SCHEDULE.DEFAULT_BUFFER_SAFETY_BPS,
    quotedAt: nowSeconds, expiresAt: nowSeconds + BUFFER_QUOTE_TTL_SECONDS, gasSource: sweep === undefined ? 'default' : 'simulated',
    ...(opStack ? { opStackReserve: { reserveWei, ...(sweep === undefined ? {} : { sweep }) } } : {}),
  };
}

/**
 * Re-estimate before the wallet is asked (spec 13 "re-estimate at confirm"): the buffer value is fixed in the built
 * calldata, so a fresh quote at the same gas limit must not exceed it. Guards against fee spikes between prepare and
 * send (for example while an approval confirms). Never raises the buffer silently; the user must prepare again.
 */
export async function assertBufferStillSufficient(built: BuiltPayment, rpc: Pick<RpcClient, 'request' | 'chainId'> | undefined): Promise<void> {
  const quote = builtBufferQuotes.get(built);
  if (quote === undefined) return;
  if (rpc === undefined) throw new UserFacingError({ key: 'error.pay.aGasBufferNeedsAnRPCForThisChainTo' });
  const gasPrice = parseQuantity(await rpc.request('eth_gasPrice', []));
  // The quote's safety margin exists to absorb drift, so only the margin-free requirement at today's price must fit;
  // otherwise every small fee tick would force the user to prepare again. Like the quote, on OP Stack that requirement
  // includes the L1 data and operator fee reserve, re-read now for the transfer the quote priced.
  const l2 = calculateBuffer({ estimatedSweepGas: quote.gasLimit, maxFeePerGas: sweepFeeFields(gasPrice, rpc.chainId).maxFeePerGas, safetyBps: 0n });
  // L2 gas alone already too high: refused without reading the fee oracle.
  if (l2 > built.tx.value) throw new PreparedPaymentStaleError('buffer', { key: 'error.pay.gasPricesRoseSinceTheBufferWasQuotedSoThe' });
  const reserve = findChain(rpc.chainId)?.opStack === true ? await bufferFeeReserve(rpc, quote.gasLimit, gasPrice, quote.opStackReserve?.sweep) : 0n;
  if (l2 + reserve > built.tx.value) {
    throw new PreparedPaymentStaleError('buffer', { key: 'error.pay.gasPricesRoseSinceTheBufferWasQuotedSoThe' });
  }
}

/**
 * Spec 13 TTL at send: a prepared buffer quote is valid only until its `expiresAt`. The calldata is never rewritten;
 * the payer must prepare again. Callers pass a fresh clock before and after every await.
 */
export function assertPreparedBufferFresh(built: BuiltPayment, nowSeconds: number): void {
  const quote = builtBufferQuotes.get(built);
  if (quote !== undefined && nowSeconds >= quote.expiresAt) {
    throw new PreparedPaymentStaleError('buffer', { key: 'error.pay.theGasBufferQuoteExpiredBeforeSendingNothingWasSent' });
  }
}

export interface FinalBuildOptions {
  readonly nowSeconds: number;
  readonly deadlineSeconds?: number;
  readonly permitSignature?: Hex;
  readonly buffer?: BufferQuote;
}

/** Router deadline window for a prepared payment. */
export const DEADLINE_SECONDS = 20 * 60;

/** First second at which the invoice may no longer be paid: its signed expiry and, for `fiat_quote`, the seller quote expiry. */
export function invoicePayableUntil(invoice: Invoice): number {
  return invoice.amountPolicy.mode === 'fiat_quote' ? Math.min(invoice.expiresAt, invoice.quote.expiresAt) : invoice.expiresAt;
}

/** Reapplies the review-time `checkExpiry` rules; every final pre-sign/pre-submit guard calls this with a fresh clock. */
export function assertInvoiceStillPayable(invoice: Invoice, nowSeconds: number): void {
  const expiry = checkExpiry(invoice, nowSeconds);
  if (expiry.invoiceExpired) throw new UserFacingError({ key: 'error.pay.thisInvoiceHasExpiredNothingWasSent' });
  if (invoice.amountPolicy.mode === 'fiat_quote' && expiry.quoteExpired) throw new UserFacingError({ key: 'error.pay.theSellerSPriceQuoteHasExpiredNothingWasSent' });
}

/**
 * Last second a deadline may name: the router and ERC-2612 accept a tx mined AT the deadline second, while
 * `checkExpiry` treats `expiresAt` itself as expired.
 */
function lastPayableSecond(invoice: Invoice): number {
  return invoicePayableUntil(invoice) - 1;
}

/** One router (and permit) deadline: the 20-minute window, never past the invoice's last payable second. */
export function boundedDeadline(invoice: Invoice, nowSeconds: number): number {
  assertInvoiceStillPayable(invoice, nowSeconds);
  return Math.min(nowSeconds + DEADLINE_SECONDS, lastPayableSecond(invoice));
}
const builtPaymentContexts = new WeakMap<BuiltPayment, PayContext>();
const builtBufferQuotes = new WeakMap<BuiltPayment, BufferQuote>();

/** Builds the transaction and the preview from the SAME call; the UI renders `preview` and sends `tx`. */
export function buildFinal(ctx: PayContext, opts: FinalBuildOptions): BuiltPayment {
  if (opts.buffer !== undefined) {
    if (ctx.review.invoice.token === 'native') throw new UserFacingError({ key: 'error.pay.aGasBufferAppliesToTokenPaymentsOnly' });
    if (opts.nowSeconds >= opts.buffer.expiresAt) throw new UserFacingError({ key: 'error.pay.theGasBufferQuoteExpiredRefreshItAndReviewAgain' });
    assertBufferWithinPolicy(opts.buffer.bufferWei, ctx.review.invoice);
  }
  const inv = ctx.review.invoice;
  assertInvoiceStillPayable(inv, opts.nowSeconds);
  if (opts.deadlineSeconds !== undefined && opts.deadlineSeconds > lastPayableSecond(inv)) {
    throw new UserFacingError({ key: 'error.pay.blockedThePaymentDeadlineWouldOutliveTheInvoicePrepareIt' });
  }
  const deadline = BigInt(opts.deadlineSeconds ?? boundedDeadline(inv, opts.nowSeconds));
  const built = ctx.request.build({
    deadline,
    now: BigInt(opts.nowSeconds),
    ...(opts.permitSignature === undefined ? {} : { permitSignature: opts.permitSignature }),
    ...(opts.buffer === undefined ? {} : { buffer: { bufferWei: opts.buffer.bufferWei, maxBufferWei: opts.buffer.bufferWei } }),
  });
  builtPaymentContexts.set(built, ctx);
  if (opts.buffer !== undefined) builtBufferQuotes.set(built, opts.buffer);
  return built;
}

const blockedAmounts = (): UserFacingError => new UserFacingError({ key: 'error.pay.blockedAmountsDifferFromTheReviewedAmounts' });

/**
 * The last gate before the wallet is asked to send: the calldata the wallet will receive is decoded and compared to the
 * preview the user saw, and the preview is compared to the review (router from the manifest, token, gross, chain).
 */
export function assertReadyToSend(built: BuiltPayment, ctx: PayContext): void {
  if (builtPaymentContexts.get(built) !== ctx) throw new UserFacingError({ key: 'error.pay.blockedThePreparedPaymentBelongsToADifferentReviewedInvoice' });
  assertPreviewMatchesCalldata(built.preview, built.tx, ctx.chain.chainId);
  const p = built.preview;
  const inv = ctx.review.invoice;
  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
  if (!same(built.tx.to, ctx.manifest.router) || !same(p.router, ctx.manifest.router)) throw new UserFacingError({ key: 'error.pay.blockedTheTransactionDoesNotTargetTheManifestRouter' });
  if (p.chainId !== inv.chainId) throw new UserFacingError({ key: 'error.pay.blockedChainDiffersFromTheInvoice' });
  if (p.token === 'native' ? inv.token !== 'native' : !same(p.token, inv.token)) throw new UserFacingError({ key: 'error.pay.blockedTokenDiffersFromTheInvoice' });
  if (p.gross !== ctx.request.grossAmount || p.fee !== ctx.request.feeAmount || p.net !== ctx.request.netAmount) {
    throw blockedAmounts();
  }
  const quote = builtBufferQuotes.get(built);
  if ((p.method === 'payERC20WithBuffer') !== (quote !== undefined)) throw blockedAmounts();
  if (quote !== undefined) {
    if (built.tx.value !== quote.bufferWei || p.maxBufferWei !== quote.bufferWei) throw blockedAmounts();
    assertBufferWithinPolicy(built.tx.value, inv);
  }
}

/** Independent decode of the final calldata (what the wallet will really receive), for display next to the preview. */
export function decodeForDisplay(built: BuiltPayment, chainId: number): ReturnType<typeof decodePaymentCalldata> {
  return decodePaymentCalldata(built.tx, chainId);
}

/* ---------------------------- allowance and permit ---------------------------- */

export function buildApproveTx(token: Address, spender: Address, amount: bigint): { to: Address; data: Hex; value: bigint } {
  return { to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] }), value: 0n };
}

/** Confirms approve calldata approves exactly `spender` for `amount` on `token`. */
export function assertApproveTx(tx: { to: Address; data: Hex; value: bigint }, token: Address, spender: Address, amount: bigint): void {
  let decoded: ReturnType<typeof decodeFunctionData<typeof erc20Abi>>;
  try {
    decoded = decodeFunctionData({ abi: erc20Abi, data: tx.data });
  } catch {
    throw new UserFacingError({ key: 'error.pay.blockedApprovalCalldataCouldNotBeDecoded' });
  }
  if (decoded.functionName !== 'approve' || tx.value !== 0n || tx.to.toLowerCase() !== token.toLowerCase()) {
    throw new UserFacingError({ key: 'error.pay.blockedUnexpectedApprovalTransaction' });
  }
  const [s, a] = decoded.args;
  if (s.toLowerCase() !== spender.toLowerCase() || a !== amount) throw new UserFacingError({ key: 'error.pay.blockedApprovalSpenderOrAmountDiffersFromThePreview' });
}

export async function readAllowance(rpc: Pick<RpcClient, 'request'>, token: Address, owner: Address, spender: Address): Promise<bigint> {
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'allowance', args: [owner, spender] });
  const r = await rpc.request('eth_call', [{ to: token, data }, 'latest']);
  if (typeof r !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(r)) throw new UserFacingError({ key: 'error.pay.yourRPCReturnedAnUnexpectedAllowance' });
  return BigInt(r);
}

export function permitReader(rpc: Pick<RpcClient, 'request'>, version: string): PermitReader {
  const call = async (to: Address, data: Hex): Promise<Hex> => {
    const r = await rpc.request('eth_call', [{ to, data }, 'latest']);
    if (typeof r !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(r)) throw new UserFacingError({ key: 'error.pay.yourRPCReturnedAnUnexpectedResult' });
    return r as Hex;
  };
  return {
    async name(token) {
      const data = encodeFunctionData({ abi: erc20MetadataAbi, functionName: 'name' });
      return decodeString(await call(token, data));
    },
    version() {
      return Promise.resolve(version);
    },
    async nonce(token, owner) {
      const data = encodeFunctionData({ abi: erc2612PermitAbi, functionName: 'nonces', args: [owner] });
      // `nonces` returns one uint256: exactly one ABI word. A short or empty reply is not a nonce to sign over.
      const result = await call(token, data);
      if (!/^0x[0-9a-fA-F]{64}$/.test(result)) throw new UserFacingError({ key: 'error.pay.yourRPCReturnedAnUnexpectedResult' });
      return BigInt(result);
    },
    async domainSeparator(token) {
      const data = encodeFunctionData({ abi: erc2612PermitAbi, functionName: 'DOMAIN_SEPARATOR' });
      const raw = await call(token, data);
      if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) {
        throw new UserFacingError({ key: 'error.pay.yourRPCReturnedAnUnexpectedDOMAINSEPARATOR' });
      }
      return raw;
    },
  };
}

/** Spec 04: one user-facing sentence per permit pre-flight state. Never suggests a silent retry. */
const PERMIT_STATE_KEYS: Readonly<Record<PermitState, MessageKey>> = {
  ok_to_permit: 'pay.permit.okToPermit',
  already_allowed: 'pay.permit.alreadyAllowed',
  nonce_consumed: 'pay.permit.nonceConsumed',
  sig_invalid: 'pay.permit.sigInvalid',
  expired: 'pay.permit.expired',
  unsupported_token: 'pay.permit.unsupportedToken',
};

export function permitStateDescriptor(state: PermitState): MessageDescriptor {
  return { key: PERMIT_STATE_KEYS[state] };
}

export function permitStateMessage(state: PermitState, t?: Translator['t']): string {
  return displayMessage(permitStateDescriptor(state), t);
}


/**
 * Reads for the spec 04 permit classifier over the user's RPC. `simulatePermit` is a static `permit(...)` call: only a
 * node-reported execution failure ({@link reportsRevert}) or a malformed result counts as "the token would not accept
 * it". Any other error (timeout, HTTP 429/5xx, dropped connection) rejects, so the payment stops with an RPC error and
 * the permit is not reported as rejected (R04-3; the {@link PermitPreflightReader} contract).
 */
export function permitPreflightReader(rpc: Pick<RpcClient, 'request'>): PermitPreflightReader {
  const base = permitReader(rpc, '1');
  return {
    allowance: (token, owner, spender) => readAllowance(rpc, token, owner, spender),
    nonce: (token, owner) => base.nonce(token, owner),
    async domainSeparator(token) {
      const data = encodeFunctionData({ abi: erc2612PermitAbi, functionName: 'DOMAIN_SEPARATOR' });
      const r = await rpc.request('eth_call', [{ to: token, data }, 'latest']);
      if (typeof r !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(r)) throw new UserFacingError({ key: 'error.pay.yourRPCReturnedAnUnexpectedDOMAINSEPARATOR' });
      return r as Hex;
    },
    async simulatePermit(token, a) {
      const data = encodeFunctionData({ abi: erc2612PermitAbi, functionName: 'permit', args: [a.owner, a.spender, a.value, a.deadline, a.v, a.r, a.s] });
      let r: unknown;
      try {
        r = await rpc.request('eth_call', [{ from: a.owner, to: token, data }, 'latest']);
      } catch (e) {
        if (reportsRevert(e)) return false;
        throw e;
      }
      return typeof r === 'string' && /^0x(?:[0-9a-fA-F]{2})*$/.test(r);
    },
  };
}

function decodeString(data: Hex): string {
  return decodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', data });
}

/** JSON for `eth_signTypedData_v4` with the EIP712Domain type made explicit and bigints as decimal strings. */
export function typedDataJson(td: PermitTypedData): string {
  return JSON.stringify(
    {
      types: {
        EIP712Domain: [
          { name: 'name', type: 'string' },
          { name: 'version', type: 'string' },
          { name: 'chainId', type: 'uint256' },
          { name: 'verifyingContract', type: 'address' },
        ],
        ...td.types,
      },
      primaryType: td.primaryType,
      domain: td.domain,
      message: td.message,
    },
    (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v),
  );
}

/** Verifies a wallet-returned permit signature really recovers to the payer account. */
export async function assertPermitSigner(td: PermitTypedData, signature: Hex, account: Address): Promise<void> {
  const recovered = await recoverAddress({ hash: permitDigest(td), signature });
  if (getAddress(recovered) !== getAddress(account)) throw new UserFacingError({ key: 'error.pay.blockedThePermitSignatureDoesNotMatchYourAccount' });
}

/**
 * Builds permit typed data. ERC-2612 tokens use domain version "1" or "2" (USDC uses "2"); each candidate is accepted
 * only if the domain separator computed locally equals the token's on-chain `DOMAIN_SEPARATOR`.
 */
export async function buildPermit(
  rpc: Pick<RpcClient, 'request'>,
  p: { readonly chainId: number; readonly token: Address; readonly owner: Address; readonly spender: Address; readonly value: bigint; readonly deadline: bigint },
): Promise<PermitTypedData> {
  let last: unknown;
  for (const version of ['2', '1']) {
    try {
      return await buildPermitTypedData({ ...p, reader: permitReader(rpc, version) });
    } catch (e) {
      last = e;
    }
  }
  throw last instanceof Error ? last : new UserFacingError({ key: 'error.pay.couldNotBuildThePermitRequest' });
}

// i18n-use: error.pay.aGasBufferAppliesToTokenPaymentsOnly error.pay.aGasBufferNeedsAnRPCForThisChainTo error.pay.blockedAmountsDifferFromTheReviewedAmounts error.pay.blockedApprovalCalldataCouldNotBeDecoded error.pay.blockedApprovalSpenderOrAmountDiffersFromThePreview error.pay.blockedChainDiffersFromTheInvoice error.pay.blockedThePaymentDeadlineWouldOutliveTheInvoicePrepareIt error.pay.blockedThePermitSignatureDoesNotMatchYourAccount error.pay.blockedThePreparedPaymentBelongsToADifferentReviewedInvoice error.pay.blockedTheTransactionDoesNotTargetTheManifestRouter error.pay.blockedTokenDiffersFromTheInvoice error.pay.blockedUnexpectedApprovalTransaction error.pay.couldNotBuildThePermitRequest error.pay.gasPricesRoseSinceTheBufferWasQuotedSoThe error.pay.missingPriceFeed error.pay.noRPCIsConfiguredForThisChain error.pay.theEstimatedGasBufferExceedsTheSafetyCapGasLooks error.pay.theGasBufferExceedsTheSafetyCap error.pay.theGasBufferIsBelowTheSellerSMinimumFor error.pay.theGasBufferQuoteExpiredBeforeSendingNothingWasSent error.pay.theGasBufferQuoteExpiredRefreshItAndReviewAgain error.pay.theGasBufferWouldExceedTheSellerSMaximumFor error.pay.theSellerDoesNotAcceptAGasBufferForThis error.pay.theSellerSMinimumGasBufferIsAboveThisApp error.pay.theSellerSPriceQuoteHasExpiredNothingWasSent error.pay.theSimulatedTokenTransferNeedsAnUnexpectedAmountOfGas error.pay.theTokenTransferCouldNotBeSimulatedSoASafe error.pay.thisInvoiceHasExpiredNothingWasSent error.pay.thisInvoiceIsPricedInFiatConfigureAnRPCFor error.pay.thisPaymentIsBlockedResolveTheItemsInTheReview error.pay.yourRPCReturnedAnUnexpectedAllowance error.pay.yourRPCReturnedAnUnexpectedDOMAINSEPARATOR error.pay.yourRPCReturnedAnUnexpectedResult pay.permit.alreadyAllowed pay.permit.expired pay.permit.nonceConsumed pay.permit.okToPermit pay.permit.sigInvalid pay.permit.unsupportedToken pay.review.disabledChain pay.review.disallowedToken pay.review.fixedAmountMismatch pay.review.invalidManifest pay.review.invalidSignature pay.review.invoiceExpired pay.review.missingManifest pay.review.pinnedSignature pay.review.quoteExpired pay.review.totalsMismatch pay.review.unknownChain pay.review.unpinnedSignature
