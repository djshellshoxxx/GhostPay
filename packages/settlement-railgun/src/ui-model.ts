/**
 * Pure view-models (no DOM, no SDK, no network) for a RAILGUN settlement UI. Built only on
 * `@ghostpay/settlement-provider` types and validators. In the web app only the flagged RAILGUN view uses them
 * (`apps/web/src/features/railgun`, off by default).
 *
 * Every function returns frozen, plain-language data that a component renders as summary + details. Amounts are
 * formatted from exact base units with `formatAmount` (bigint string arithmetic, never floating point).
 * Status, error, reconcile, restore and record views live in ./ui-model-status.ts, -errors.ts, -reconcile.ts, -restore.ts
 * and -records.ts; all are re-exported here.
 *
 * UI decisions (conservative defaults; the owner may revisit them). This list is the record; a section "UI model" of
 * DEVIATIONS.md, where present, has to name each of them (UI-V2-09, tested).
 * - R1-F-OBSERVER: settlement-provider `Observer` stays network-only; `atRest` (`local-device`) is its own section with
 *   its own text (`LOCAL_PARTY_TEXT`) and its own acknowledgement.
 * - R1-F-DEVICE-ACK: the `device-storage` acknowledgement is always required; a provider that states no `atRest` is shown
 *   as "does not say what it keeps", never as storing nothing.
 * - R1-F-CONSENT: the services consent names the union of the capability `externalServices` and every external party in
 *   the guarantees' `visibleTo` (the RPC provider included), in a fixed order.
 * - R1-F-AUTH: off the local chain a provider is selectable only with `activation.authenticated === true`.
 * - R1-F-RUNTIME: a synchronous runtime report is a hint; WebAssembly and workers count as supported only after the
 *   active probe, which runs in the page that runs the prover (`probeRuntimeSupport`).
 * - R1-F-WATCHED: `abandoned` with unknown `everSubmitted` is shown as still watched.
 * - R1-F-FEE-BLOCK: without a valid fee block the fee reads "when quoted"; the governance caveat is shown either way.
 * - R1-F-ERRORS: error views never show or copy the error message.
 * - UI-MATCHING-DEPOSIT: the consent for a matching deposit also covers a search that ends early, with its own item to
 *   confirm. `abandon` refuses without that flag when the deposit is outside the blocks it can search.
 * - UI-REVIEW-SUBJECT: a review names the payment or the recovery record it is about and refuses data of another one.
 * - UI-LOSS-INPUTS: the restore report and the review of a lost record read the inventory and the journal of the next
 *   restore, so that a loss already accepted, or a record that is there, is not offered again.
 * - UI-GIVE-UP: a payment of a lost record that may be made already can be given up alone, only as "may be paid".
 * - UI-UNKNOWN: a value this version does not know blocks the review of a payment, with a reason and nothing to confirm.
 * - UI-BACKUP-LIMIT: a backup limit that the spend gate refuses is shown as a setting error, never as a valid backup.
 */
import {
  assertChainAllowed,
  assertDisclosureComplete,
  formatAmount,
  isMainnet,
  isSettlementError,
  parseAmount,
  resolveAsset,
  assertAmountInBounds,
  validateDescriptor,
  validateFeeDisclosure,
  explainMissing,
  LOCAL_CHAIN_ID,
  type ActivationDecision,
  type AssetEntry,
  type ChecksumValidator,
  type ExternalParty,
  type FeeAmount,
  type FeeAsset,
  type FeeDisclosure,
  type FeeKind,
  type LocalObserver,
  type NetworkPolicy,
  type Observer,
  type PreparedOperation,
  type PreparedStep,
  type ProviderAvailability,
  type ProviderDescriptor,
  type RuntimeReport,
  type SettlementErrorCode,
} from '@ghostpay/settlement-provider';
import type { AuthorizeContext } from './provider.js';
import {
  DATA_ITEM_TEXT,
  EXTERNAL_SERVICE_TEXT,
  CONFIRMED_LABEL,
  FAMILY_NAMES,
  LOCAL_PARTY_TEXT,
  MATURITY_TEXT,
  OPERATION_TEXT,
  PARTY_TEXT,
  SUBMISSION_TEXT,
  disclosure,
  durationText,
  listText,
  networkName,
  orderedParties,
  say,
  sayAll,
  type DisclosureText,
  type Tone,
} from './ui-model-text.js';

export * from './ui-model-status.js';
export * from './ui-model-errors.js';
export * from './ui-model-reconcile.js';
export * from './ui-model-restore.js';
export * from './ui-model-records.js';
export { NETWORK_NAMES, networkName, type DisclosureText, type Tone } from './ui-model-text.js';

const freeze = Object.freeze;
/** Error code of a SettlementError; anything else is treated as INVALID_INPUT (fail closed). */
const codeOf = (e: unknown): SettlementErrorCode => (isSettlementError(e) ? e.code : 'INVALID_INPUT');

// ---------------------------------------------------------------------------------------------------------------
// Provider selection

export interface ProviderOption {
  readonly descriptor: ProviderDescriptor;
  /**
   * Output of settlement-provider `evaluateBoundActivation` with a trusted clock, the approval record from a reviewed
   * source, the deployment digest and an approval verifier. R1 (W6S-10): off the local chain the entry is selectable
   * only when `authenticated` is literally true; a legacy `evaluateActivation` decision is shown as disabled there.
   * REG-INFO-2: a display hint. The view believes this object, so a forged one shows a selectable entry and nothing
   * more: `authorize` checks the provider's own approval record (`assertBoundActivation`) before anything else.
   */
  readonly activation: ActivationDecision;
  /**
   * Output of `detectRuntime()` (a hint) or `detectRuntimeAsync()`; omit when not yet detected. A hint cannot see a
   * Content-Security-Policy that blocks WebAssembly or blob: workers. {@link probeRuntimeSupport} can, but only for the page it
   * runs in: use it in the frame that runs the prover. On an app page whose policy forbids both it always answers
   * unsupported, also when the prover works in its own frame (W4-COMPLETE-08). There, ask the runtime itself.
   */
  readonly runtime?: RuntimeReport;
  readonly availability?: ProviderAvailability;
}

export type ProviderBadge = 'dormant' | 'disabled' | 'unsupported-network' | 'unsupported-browser' | 'unavailable' | 'limited' | 'testnet-only';

export interface ProviderSelectionEntry {
  readonly id: string;
  readonly name: string;
  readonly maturityText: string;
  /** Only `testnet-only` and `limited` entries can be chosen. Not a permission (REG-INFO-2). */
  readonly selectable: boolean;
  readonly badge: ProviderBadge;
  readonly badgeText: string;
  readonly tone: Tone;
  readonly why: DisclosureText;
}

const BADGE_TEXT: Readonly<Record<ProviderBadge, string>> = freeze({
  dormant: 'Dormant: off by default',
  disabled: 'Disabled',
  'unsupported-network': 'Not on this network',
  'unsupported-browser': 'Not supported in this browser',
  unavailable: 'Unavailable right now',
  limited: 'Works with limits right now',
  'testnet-only': 'Test networks only',
});
const BADGE_TONE: Readonly<Record<ProviderBadge, Tone>> = freeze({
  dormant: 'neutral', disabled: 'danger', 'unsupported-network': 'neutral', 'unsupported-browser': 'warning', unavailable: 'warning', limited: 'warning', 'testnet-only': 'info',
});

/** Family-specific facts shown under "Why?". Sources: docs/qualification/gp-railgun-01, GP-CS-001 rev3 D1. */
const FAMILY_NOTES: Readonly<Partial<Record<string, readonly string[]>>> = freeze({
  railgun: freeze([
    'Uses the RAILGUN smart contracts. Proofs are generated on this device, which needs WebAssembly and downloads proof files of several megabytes.',
    'Owner decision D1: activation stays blocked until the BN254 proof-system security question has an independently verified resolution.',
    'Shielding and unshielding are public transactions. A shielded transfer hides amounts and 0zk addresses from people reading the chain, but the timing and the sending address stay visible.',
    // R1 (RG-PRIV-01): disclosures.ts TXT.poi, TXT.indexer, TXT.artifactHost, TXT.broadcaster.
    'Outside the local test chain it contacts an RPC provider, the quick-sync indexer and the proof-file host. After every balance scan it sends the blinded commitments of your notes to a Proof of Innocence node, which sees them with your IP address.',
    'Sending through a broadcaster also joins the peer-to-peer broadcaster network.',
  ]),
});

const ACTIVATION_TEXT: Readonly<Partial<Record<SettlementErrorCode, string>>> = freeze({
  PROVIDER_DISABLED: 'It is built but switched off by default. It stays off until the project owner approves it for a named test network, and every approval expires.',
  ACTIVATION_REFUSED: 'The approval record does not cover this provider and network, has expired, or is not valid.',
  MAINNET_REFUSED: 'Mainnet is never available for this feature.',
});

function entry(id: string, name: string, maturityText: string, badge: ProviderBadge, summary: string, details: readonly string[]): ProviderSelectionEntry {
  return freeze({
    id, name: say(name), maturityText: say(maturityText), selectable: badge === 'testnet-only' || badge === 'limited', badge, badgeText: say(BADGE_TEXT[badge]), tone: BADGE_TONE[badge],
    why: disclosure(summary, details),
  });
}

/**
 * One entry per provider, in input order. Fails closed: an invalid descriptor, a disabled activation, an
 * unsupported network or browser, or an unavailable provider makes the entry unselectable and says why.
 */
export function providerSelectionEntries(options: readonly ProviderOption[], chainId: number): readonly ProviderSelectionEntry[] {
  return freeze(options.map((o) => {
    let d: ProviderDescriptor;
    try {
      d = validateDescriptor(o.descriptor);
    } catch {
      const rawId = typeof o.descriptor?.id === 'string' && /^[a-z0-9-]{1,63}$/.test(o.descriptor.id) ? o.descriptor.id : 'invalid-provider';
      return entry(rawId, 'Unknown provider', 'Unknown', 'disabled', 'This provider failed its self-description checks and cannot be used.', []);
    }
    const name = FAMILY_NAMES[d.family];
    const maturity = MATURITY_TEXT[d.maturity];
    const notes = FAMILY_NOTES[d.family] ?? [];
    if (isMainnet(chainId)) return entry(d.id, name, maturity, 'disabled', 'Mainnet is never available for this feature.', notes);
    if (!o.activation.enabled) {
      const code = o.activation.code ?? 'ACTIVATION_REFUSED';
      const badge: ProviderBadge = code === 'PROVIDER_DISABLED' ? 'dormant' : 'disabled';
      return entry(d.id, name, maturity, badge, ACTIVATION_TEXT[code] ?? ACTIVATION_TEXT.ACTIVATION_REFUSED ?? '', notes);
    }
    if (chainId !== LOCAL_CHAIN_ID && o.activation.authenticated !== true) {
      return entry(d.id, name, maturity, 'disabled', 'The owner approval is not authenticated, so this provider stays off on this network.', [
        'Off the local test chain an approval must name this deployment and be checked by an approval verifier before the provider can be used.', ...notes,
      ]);
    }
    if (!d.chainIds.includes(chainId)) {
      return entry(d.id, name, maturity, 'unsupported-network', `This provider does not support ${networkName(chainId)}.`, [
        `Supported: ${listText(d.chainIds.map(networkName))}.`, ...notes,
      ]);
    }
    if (o.runtime !== undefined) {
      let missing: readonly string[];
      try {
        missing = explainMissing(d.runtime, o.runtime);
      } catch {
        missing = ['The browser feature check returned malformed data.'];
      }
      if (missing.length > 0) return entry(d.id, name, maturity, 'unsupported-browser', 'This browser lacks features this provider needs.', [...missing, ...notes]);
    }
    const experimental = ['Experimental and pre-audit: no independent security review has been done.', ...notes];
    if (o.availability !== undefined) {
      const status: unknown = (o.availability as ProviderAvailability | null)?.status;
      if (status === 'unavailable') return entry(d.id, name, maturity, 'unavailable', 'A service this provider depends on cannot be reached right now.', [o.availability.reason, ...notes]);
      if (status === 'degraded') return entry(d.id, name, maturity, 'limited', `Available on ${networkName(chainId)} with test tokens only, but a service it depends on cannot be reached right now.`, [o.availability.reason, ...experimental]);
      if (status !== 'available') return entry(d.id, name, maturity, 'unavailable', 'The availability check returned an answer this app version does not know.', notes);
    }
    return entry(d.id, name, maturity, 'testnet-only', `Available on ${networkName(chainId)} with test tokens only.`, experimental);
  }));
}

// ---------------------------------------------------------------------------------------------------------------
// Network and asset selection

export interface SelectionInput {
  readonly policy: NetworkPolicy;
  readonly descriptor: ProviderDescriptor;
  readonly chainId?: number | undefined;
  /** Token address as typed or chosen. */
  readonly asset?: string | undefined;
  /** Decimal amount text as typed, for example `12.5`. */
  readonly amountText?: string | undefined;
  readonly checksum?: ChecksumValidator;
}

export interface SelectionErrors {
  readonly network?: string;
  readonly asset?: string;
  readonly amount?: string;
}

export interface SelectionResult {
  readonly ok: boolean;
  readonly errors: SelectionErrors;
  readonly network?: string;
  readonly asset?: AssetEntry;
  /** Exact base units. */
  readonly amount?: bigint;
  /** The parsed amount as canonical text, for a confirmation line. */
  readonly amountDisplay?: string;
}

const NETWORK_ERRORS: Readonly<Partial<Record<SettlementErrorCode, string>>> = freeze({
  MAINNET_REFUSED: 'Mainnet is not available. This feature works only on test networks.',
  CHAIN_NOT_ALLOWED: 'This network is not on the list of allowed test networks.',
  PROVIDER_CHAIN_UNSUPPORTED: 'The selected provider does not support this network.',
});
const ASSET_ERRORS: Readonly<Partial<Record<SettlementErrorCode, string>>> = freeze({
  ASSET_INVALID: 'This is not a valid token address. Check for typos; mixed-case addresses must have a valid checksum.',
  ASSET_UNKNOWN: 'This token is not on the allowed list for this network.',
  ASSET_CHAIN_MISMATCH: 'This token belongs to a different network. Check that the network and token match.',
  ASSET_NOT_APPROVED: 'This token has not been approved for this network yet.',
});

/**
 * Validates network, then token, then amount, and reports one plain message per field. A later field is only checked
 * when the earlier ones are valid, so the user fixes one thing at a time. Never throws for bad user input.
 */
export function validateSelection(i: SelectionInput): SelectionResult {
  if (i.chainId === undefined) return freeze({ ok: false, errors: freeze({ network: say('Choose a test network.') }) });
  const network = networkName(i.chainId);
  const networkError = networkErrorFor(i.policy, i.descriptor, i.chainId);
  if (networkError !== undefined) return freeze({ ok: false, network, errors: freeze({ network: networkError }) });
  if (i.asset === undefined || i.asset.trim() === '') return freeze({ ok: false, network, errors: freeze({ asset: say('Choose a token.') }) });
  let asset: AssetEntry;
  try {
    asset = resolveAsset(i.policy, i.descriptor, i.chainId, i.asset.trim(), i.checksum);
  } catch (e) {
    return freeze({ ok: false, network, errors: freeze({ asset: say(ASSET_ERRORS[codeOf(e)] ?? 'This token cannot be used.') }) });
  }
  const text = (i.amountText ?? '').trim();
  if (text === '') return freeze({ ok: false, network, asset, errors: freeze({ amount: say('Enter an amount.') }) });
  let amount: bigint;
  try {
    amount = assertAmountInBounds(parseAmount(text, asset.decimals), i.descriptor.maxAmount);
  } catch (e) {
    const frac = /^\d+\.(\d+)$/.exec(text)?.[1];
    const msg = codeOf(e) === 'AMOUNT_OUT_OF_BOUNDS'
      ? `Enter an amount above zero and no more than ${formatAmount(i.descriptor.maxAmount, asset.decimals)} ${asset.symbol}.`
      : frac !== undefined && frac.length > asset.decimals
        ? `${asset.symbol} allows at most ${String(asset.decimals)} decimal places.`
        : 'Enter a number such as 12.5: digits and at most one dot, no commas, spaces or signs.';
    return freeze({ ok: false, network, asset, errors: freeze({ amount: say(msg) }) });
  }
  return freeze({ ok: true, network, asset, amount, amountDisplay: `${formatAmount(amount, asset.decimals)} ${asset.symbol}`, errors: freeze({}) });
}

/** Network problems, found before any token is looked at (mainnet, not allowlisted, not supported by the provider). */
function networkErrorFor(policy: NetworkPolicy, descriptor: ProviderDescriptor, chainId: number): string | undefined {
  try {
    assertChainAllowed(chainId, policy.chainIds);
    if (!descriptor.chainIds.includes(chainId)) return say(NETWORK_ERRORS.PROVIDER_CHAIN_UNSUPPORTED ?? '');
  } catch (e) {
    return say(NETWORK_ERRORS[codeOf(e)] ?? NETWORK_ERRORS.CHAIN_NOT_ALLOWED ?? '');
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Fee disclosure

export interface FeeLineView {
  readonly kind: FeeKind;
  readonly label: string;
  readonly amountText: string;
  readonly rateText: string | null;
  readonly howText: string;
  readonly payerText: string;
  readonly sourceText: string;
  readonly exactness: FeeAmount['kind'];
  /** True when this line alone blocks authorization (unknown amount). */
  readonly blocking: boolean;
}

export interface FeeDisclosureView {
  readonly status: 'ready' | 'blocked';
  readonly summary: string;
  readonly totals: readonly { readonly label: string; readonly value: string }[];
  readonly lines: readonly FeeLineView[];
  readonly blockingReasons: readonly string[];
  readonly expiresText: string | null;
  /**
   * R1 (W6-CRYPTO-04): "Contract fees as of block N." when a component was read from a contract; null otherwise. Without
   * a valid block it says the block was not given (fail closed: never implies the fee is current).
   */
  readonly asOfText: string | null;
  /** R1 (W6-CRYPTO-04): governance caveat for fees read from a contract (owner can change them; no deadline). */
  readonly caveats: readonly string[];
  readonly details: readonly string[];
}

export interface FeeDisclosureOptions {
  /**
   * Kinds the provider requires for this operation (descriptor `requiredFeeKinds`, plus `broadcaster` when relayed).
   */
  readonly requiredKinds: readonly FeeKind[];
  readonly nowSeconds: number;
  /**
   * R1 (W6-CRYPTO-04): block at which contract fees were read (RAILGUN `providerData.feeAsOfBlock`, a decimal string).
   * Anything but a safe non-negative integer (or its canonical decimal text) counts as not given.
   */
  readonly asOfBlock?: number | string | undefined;
}

/**
 * Governance caveat (W6-CRYPTO-04; disclosures.ts TXT.governance). The 50% bound and the missing deadline are the
 * RAILGUN contract facts recorded in the W6 finding; the fee difference is reported by reconcile (`fee-discrepancy`).
 */
const FEE_CAVEATS: readonly string[] = freeze([
  'Contract fees can change before your transaction is included: the RAILGUN contract owner can change them, up to 50%, or upgrade the contract.',
  'A signed RAILGUN transaction has no deadline, so it can be included much later, at the fees in force then.',
  'If the fee taken on the chain differs from this quote, the status check reports a fee difference.',
]);

/** A safe non-negative integer block number from a number or canonical decimal text; null otherwise. */
function blockNumber(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(v) ? Number(v) : Number.NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

const FEE_LABEL: Readonly<Record<FeeKind, string>> = freeze({
  'protocol-shield': 'RAILGUN shield fee', 'protocol-unshield': 'RAILGUN unshield fee', 'protocol-transfer': 'Protocol transfer fee',
  'network-gas': 'Network gas', broadcaster: 'Broadcaster fee', 'ghostpay-service': 'GhostPay service fee',
});
const SOURCE_TEXT: Readonly<Record<string, string>> = freeze({ quote: 'Quoted', estimate: 'Estimated' });
const FEE_BLOCK_TEXT: Readonly<Partial<Record<SettlementErrorCode, string>>> = freeze({
  FEE_DISCLOSURE_INCOMPLETE: 'A fee is unknown or not listed, so this cannot be authorized.',
  FEE_CONSERVATION: 'The fees do not add up exactly: the amount sent must equal the amount credited plus the deducted fees.',
  QUOTE_EXPIRED: 'This fee quote has expired. Get a new quote before continuing.',
});

const money = (v: bigint, a: FeeAsset): string => `${formatAmount(v, a.decimals)} ${a.symbol}`;
function amountText(a: FeeAmount, asset: FeeAsset): string {
  if (a.kind === 'exact') return money(a.value, asset);
  if (a.kind === 'bounded') return a.min === a.max ? money(a.min, asset) : `between ${formatAmount(a.min, asset.decimals)} and ${money(a.max, asset)}`;
  return 'Unknown';
}
const percent = (bps: number): string => `${String(Math.floor(bps / 100))}.${String(bps % 100).padStart(2, '0')}%`;

/**
 * Fee lines and totals for review. Status is `blocked` (with reasons) whenever settlement-provider's
 * `assertDisclosureComplete` would refuse: unknown or missing components, non-conservation, expiry, bad shape.
 * Fees read from a contract are labelled with their block and the governance caveat (R1, W6-CRYPTO-04).
 */
export function feeDisclosureView(raw: FeeDisclosure, opts: FeeDisclosureOptions): FeeDisclosureView {
  let d: FeeDisclosure;
  try {
    d = validateFeeDisclosure(raw);
  } catch {
    const reason = say('The fee information is malformed, so nothing can be authorized.');
    return freeze({
      status: 'blocked', summary: reason, totals: freeze([]), lines: freeze([]), blockingReasons: freeze([reason]), expiresText: null, asOfText: null, caveats: freeze([]),
      details: freeze([]),
    });
  }
  const block = blockNumber(opts.asOfBlock);
  const onChain = d.components.some((c) => c.source === 'on-chain-read');
  const readText = block === null ? 'Read from the contract when quoted' : `Read from the contract at block ${String(block)}`;
  const reasons: string[] = [];
  try {
    assertDisclosureComplete(d, opts.requiredKinds, opts.nowSeconds);
  } catch (e) {
    reasons.push(FEE_BLOCK_TEXT[codeOf(e)] ?? 'The fee information failed its checks, so nothing can be authorized.');
  }
  const lines = d.components.map((c): FeeLineView => freeze({
    kind: c.kind,
    label: say(FEE_LABEL[c.kind]),
    amountText: say(amountText(c.amount, c.asset)),
    rateText: c.bps === undefined ? null : say(percent(c.bps)),
    howText: say(c.deductedFromAmount ? 'Deducted from the amount' : 'Paid on top of the amount'),
    payerText: say(c.payer === 'sender' ? 'Paid by you' : 'Paid by the recipient'),
    sourceText: say(c.source === 'on-chain-read' ? readText : SOURCE_TEXT[c.source] ?? 'Unknown source'),
    exactness: c.amount.kind,
    blocking: c.amount.kind === 'unknown',
  }));
  const deducted = d.components.filter((c) => c.deductedFromAmount && c.amount.kind === 'exact' && c.asset.id === d.asset.id)
    .reduce((sum, c) => sum + (c.amount.kind === 'exact' ? c.amount.value : 0n), 0n);
  // Fees on top, summed per asset; a bounded component makes the total a range; an unknown one makes it unknown.
  const onTop = new Map<string, { asset: FeeAsset; min: bigint; max: bigint; unknown: boolean }>();
  for (const c of d.components.filter((x) => !x.deductedFromAmount)) {
    const t = onTop.get(c.asset.id) ?? { asset: c.asset, min: 0n, max: 0n, unknown: false };
    if (c.amount.kind === 'exact') {
      t.min += c.amount.value;
      t.max += c.amount.value;
    } else if (c.amount.kind === 'bounded') {
      t.min += c.amount.min;
      t.max += c.amount.max;
    } else t.unknown = true;
    onTop.set(c.asset.id, t);
  }
  const onTopText = [...onTop.values()].map((t) => (t.unknown ? `an unknown amount of ${t.asset.symbol}` : amountText(t.min === t.max ? { kind: 'exact', value: t.min } : { kind: 'bounded', min: t.min, max: t.max }, t.asset)));
  const totals = [
    { label: 'You send', value: money(d.grossAmount, d.asset) },
    { label: 'Fees deducted from it', value: money(deducted, d.asset) },
    { label: 'Credited after deducted fees', value: money(d.netAmount, d.asset) },
    ...onTopText.map((v) => ({ label: 'Also paid on top', value: v })),
  ].map((t) => freeze({ label: say(t.label), value: say(t.value) }));
  const left = d.expiresAt - opts.nowSeconds;
  const expiresText = Number.isSafeInteger(opts.nowSeconds) ? say(left > 0 ? `This quote expires in ${durationText(left)}.` : 'This quote has expired.') : null;
  const summary = `You send ${money(d.grossAmount, d.asset)}; ${money(d.netAmount, d.asset)} is credited after deducted fees${onTopText.length > 0 ? `; you also pay ${listText(onTopText)} on top` : ''}.`;
  return freeze({
    status: reasons.length === 0 ? 'ready' : 'blocked',
    summary: say(summary),
    totals: freeze(totals),
    lines: freeze(lines),
    blockingReasons: sayAll(reasons),
    expiresText,
    asOfText: onChain ? say(block === null ? 'Contract fees as of the quote; its block was not given.' : `Contract fees as of block ${String(block)}.`) : null,
    caveats: onChain ? sayAll(FEE_CAVEATS) : freeze([]),
    details: sayAll([
      'Amounts are exact base units shown in token units; nothing is rounded.',
      'Network gas is set by the network when the transaction is included; an estimate can change before then.',
      'Gas is paid in the native coin of the network, separately from the token amount.',
    ]),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Authorization summary

export interface AuthorizationInput {
  /** Output of `assertPreparedOperation` (already bound to the reviewed intent). */
  readonly prepared: PreparedOperation;
  readonly chainId: number;
  /** Recipient as entered (0x or 0zk), shown verbatim. */
  readonly recipient: string;
  /** Public 0x address that signs and pays gas when the operation is self-submitted. */
  readonly gasPayerAddress?: string;
  /**
   * External services the operation contacts (capability report `externalServices`). R1 (RG-PRIV-01): every external
   * party named in the guarantees' `visibleTo` is added, so a service is never contacted without being named.
   */
  readonly externalServices?: readonly ExternalParty[];
  /**
   * REG-09: `true` after `authorize` refused this payment with `REPEAT_PAYMENT` (the same payment is already confirmed)
   * and the user came back to the review to pay it again.
   */
  readonly repeatPayment?: boolean;
  /** REG-2: `SpendSafeguardResult.journalLossAccepted`: a lost payment record was accepted on this wallet. */
  readonly journalLossAccepted?: boolean;
}

/** Extra `authorize` context flags, valid only after every acknowledgement of the summary. */
export type AuthorizationConsent = Pick<AuthorizeContext, 'repeatPayment'>;

export interface AuthorizationObserver {
  readonly party: Observer | 'public-chain';
  readonly partyText: string;
  readonly sees: readonly string[];
}

/** R1-INT (RG-PRIV-02): what an observer outside the network path (this device's storage) can read. */
export interface AuthorizationAtRest {
  readonly party: LocalObserver;
  readonly partyText: string;
  readonly sees: readonly string[];
}

export interface AcknowledgementItem {
  readonly id: string;
  readonly text: string;
}

export interface AuthorizationSummary {
  /** UI-V2-07: the payment that is reviewed; null when it could not be read. Drop every tick when it changes. */
  readonly intentDigest: string | null;
  /**
   * UI-V2-06: why this payment cannot be reviewed, or null. When it is set, there is nothing to confirm: show the reason
   * and no way to continue.
   */
  readonly blockedReason: string | null;
  readonly headline: string;
  readonly operationText: string;
  readonly submissionText: string;
  readonly signs: readonly { readonly kind: PreparedStep['kind']; readonly kindText: string; readonly description: string }[];
  /** REG-09, REG-2: warnings to show above the review; empty when there are none. */
  readonly warnings: readonly string[];
  readonly gasPayer: {
    readonly address: string | null;
    readonly text: string;
    readonly linkWarning: string;
    /** DOC-4: what the payee of a self-submitted shielded transfer can learn; null for every other operation. */
    readonly payeeText: string | null;
  };
  readonly hiddenOnChain: readonly string[];
  readonly observers: readonly AuthorizationObserver[];
  /**
   * R1 (RG-PRIV-01): every outside service this operation contacts, in settlement-provider `EXTERNAL_PARTIES` order: the
   * capability `externalServices` plus the external parties in `visibleTo`. The `external-services` acknowledgement
   * names each one; pass this list as the authorization `acknowledged` consent only after it was acknowledged.
   */
  readonly contacts: readonly ExternalParty[];
  /** R1-INT (RG-PRIV-02): the guarantees' `atRest` entries, shown apart from the network observers. */
  readonly atRest: readonly AuthorizationAtRest[];
  /** What `atRest` means, or that the provider does not say what it keeps (never "nothing is stored"). */
  readonly atRestNote: string;
  readonly assumptions: readonly string[];
  /** Every item must be explicitly acknowledged before the UI enables Continue. */
  readonly acknowledgements: readonly AcknowledgementItem[];
  /** REG-09: spread into the `authorize` context only after every acknowledgement; empty for a first payment. */
  readonly consent: AuthorizationConsent;
  readonly details: readonly string[];
}

const STEP_KIND_TEXT: Readonly<Record<PreparedStep['kind'], string>> = freeze({
  'evm-transaction': 'Transaction you sign',
  proof: 'Proof generated on this device',
  signature: 'Message you sign',
  message: 'Message sent',
});

const W_REPEAT = 'A payment with the same recipient, token and amount is already confirmed on the chain, or may already have been made. If you continue, you pay it again: this pays twice.';
const W_JOURNAL_LOSS = 'A payment record was lost on this wallet. Payments made after your last recovery record are not known here, and one of them may still go through. If this repeats such a payment, it can be paid twice.';

const INTENT_DIGEST = /^sha256:[0-9a-f]{64}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const knownIn = (texts: object) => (v: unknown): boolean => typeof v === 'string' && Object.hasOwn(texts, v);
const listOf = (v: unknown, ok: (x: unknown) => boolean): boolean => Array.isArray(v) && Array.from<unknown>(v).every(ok);

/** UI-V2-06: whether every value of the input has a text, so the review can name everything that it must name. */
function canReview(i: unknown): i is AuthorizationInput {
  if (!isObj(i) || !isObj(i['prepared']) || !isObj(i['prepared']['guarantees'])) return false;
  const p = i['prepared'];
  const g = i['prepared']['guarantees'];
  const item = knownIn(DATA_ITEM_TEXT);
  const seenBy = (parties: object) => (v: unknown): boolean => isObj(v) && knownIn(parties)(v['party']) && listOf(v['items'], item);
  try {
    validateFeeDisclosure(p['fees']);
  } catch {
    return false;
  }
  return typeof p['intentDigest'] === 'string' && INTENT_DIGEST.test(p['intentDigest']) && Number.isSafeInteger(i['chainId']) && typeof i['recipient'] === 'string' && knownIn(OPERATION_TEXT)(p['operation']) &&
    knownIn(SUBMISSION_TEXT)(p['submission']) && listOf(p['steps'], (s) => isObj(s) && knownIn(STEP_KIND_TEXT)(s['kind'])) && (p['steps'] as readonly unknown[]).length > 0 &&
    listOf(g['hiddenOnChain'], item) && listOf(g['publiclyObservable'], item) && listOf(g['visibleTo'], seenBy(PARTY_TEXT)) && listOf(g['assumptions'], (x) => typeof x === 'string') &&
    (g['atRest'] === undefined || listOf(g['atRest'], seenBy(LOCAL_PARTY_TEXT))) && (i['externalServices'] === undefined || listOf(i['externalServices'], knownIn(EXTERNAL_SERVICE_TEXT)));
}

const CANNOT_REVIEW = 'This payment holds something that this app version does not know, so it cannot be shown in full and cannot be approved. Nothing was sent. Use a newer app version.';
const NOT_KNOWN = 'Not known';
const cannotReview = (): AuthorizationSummary => freeze({
  intentDigest: null, blockedReason: say(CANNOT_REVIEW), headline: say('This payment cannot be reviewed.'), operationText: say(NOT_KNOWN), submissionText: say(NOT_KNOWN), signs: freeze([]), warnings: freeze([]),
  gasPayer: freeze({ address: null, text: say('Who pays the network gas is not known.'), linkWarning: say('Assume that your public address would be linked to this payment.'), payeeText: null }),
  hiddenOnChain: freeze([]), observers: freeze([]), contacts: freeze([]), atRest: freeze([]), atRestNote: say('What this device would keep is not known.'), assumptions: freeze([]), acknowledgements: freeze([]),
  consent: freeze({}), details: freeze([]),
});

/**
 * What the user is about to authorize: what they sign, which public address pays gas and becomes linked, and what
 * the public chain and each outside party can observe (from the provider's per-operation guarantees).
 * UI-V2-06: a value without a text (an unknown operation, step, party, service or data item) or a malformed input gives a
 * summary with `blockedReason` and nothing to confirm.
 * @throws SettlementError INVALID_INPUT when provider text fails the wording check.
 */
export function authorizationSummary(i: AuthorizationInput): AuthorizationSummary {
  if (!canReview(i)) return cannotReview();
  const p = i.prepared;
  const g = p.guarantees;
  const self = p.submission === 'self-submission';
  const address = self && i.gasPayerAddress !== undefined && /^0x[0-9a-fA-F]{40}$/.test(i.gasPayerAddress) ? i.gasPayerAddress : null;
  const who = address ?? 'your public wallet address';
  const items = (list: readonly (keyof typeof DATA_ITEM_TEXT)[]): readonly string[] => sayAll(list.map((x) => DATA_ITEM_TEXT[x]));
  const fees = p.fees;
  const payeeSees = self && p.operation === 'private-transfer';
  // Anything but absent or false counts as a repeat for the warning; only the literal true gives the flag.
  const repeat = i.repeatPayment !== undefined && i.repeatPayment !== false;
  const loss = i.journalLossAccepted !== undefined && i.journalLossAccepted !== false;
  const headline = `${OPERATION_TEXT[p.operation].split(':')[0] ?? ''} of ${money(fees.grossAmount, fees.asset)} to ${i.recipient} on ${networkName(i.chainId)}.`;
  const gasPayer = self
    ? {
      address,
      text: `${who} signs this transaction and pays its network gas.`,
      linkWarning: `Anyone reading the chain sees that ${who} sent this transaction. That publicly links this address to this ${p.operation === 'deposit' ? 'shield' : 'transaction'}.`,
      // DOC-4 (disclosures.ts TXT.payeeSees).
      payeeText: payeeSees ? `The payee can look up the transaction that carries this payment and read the address that sent it, so the payee can likely learn ${who}.` : null,
    }
    : {
      address: null,
      text: 'A broadcaster signs this transaction and pays its network gas, and takes a fee from the amount.',
      linkWarning: 'Your public address does not send this transaction, but the broadcaster and the peer-to-peer network see the details listed under "Who can see what".',
      payeeText: null,
    };
  const observers: AuthorizationObserver[] = [
    { party: 'public-chain' as const, partyText: 'Anyone reading the blockchain', sees: items(g.publiclyObservable) },
    ...g.visibleTo.map((v): AuthorizationObserver => ({ party: v.party, partyText: PARTY_TEXT[v.party], sees: items(v.items) })),
  ].filter((o) => o.sees.length > 0).map((o): AuthorizationObserver => freeze({ party: o.party, partyText: say(o.partyText), sees: o.sees }));
  const contacts = orderedParties([i.externalServices, g.visibleTo.map((v) => v.party)]);
  // R1-INT (RG-PRIV-02): `atRest` omitted means the provider does not say what it keeps, never "nothing is stored".
  const stated = Array.isArray(g.atRest);
  const atRest = (g.atRest ?? []).map((r): AuthorizationAtRest => freeze({ party: r.party, partyText: say(LOCAL_PARTY_TEXT[r.party]), sees: items(r.items) }));
  const atRestNote = stated
    ? "The wallet keeps these items readable in this device's storage. Anyone with access to the device storage can read them."
    : "This provider does not say what it keeps on this device. Assume details of this payment can be read from this device's storage.";
  const acks: AcknowledgementItem[] = [
    ...(repeat ? [{ id: 'repeat-payment', text: 'I know this same payment is already confirmed on the chain or may already have been made, and I want to pay it again.' }] : []),
    ...(loss ? [{ id: 'journal-loss', text: 'I checked that this does not repeat a payment that is missing from my records.' }] : []),
    { id: 'fees', text: 'I checked the fees, including network gas paid on top.' },
    self
      ? { id: 'gas-payer-link', text: `I understand ${who} pays the gas and becomes publicly linked to this transaction${payeeSees ? ', and the payee can likely see it too' : ''}.` }
      : { id: 'broadcaster', text: 'I understand the broadcaster sees this transaction and charges a fee.' },
    { id: 'observers', text: 'I understand what stays public on the chain and what each service can see.' },
    ...(contacts.length > 0 ? [{ id: 'external-services', text: `I agree that this contacts ${listText(contacts.map((c) => EXTERNAL_SERVICE_TEXT[c]))}.` }] : []),
    stated
      ? { id: 'device-storage', text: `I understand the items listed under "Kept on this device" are readable in this device's storage.` }
      : { id: 'device-storage', text: "I understand this provider does not say what it keeps in this device's storage." },
    { id: 'testnet-experimental', text: 'I understand this is an experimental, pre-audit feature on a test network with test tokens only.' },
  ];
  return freeze({
    intentDigest: p.intentDigest,
    blockedReason: null,
    headline: say(headline),
    operationText: say(OPERATION_TEXT[p.operation]),
    submissionText: say(SUBMISSION_TEXT[p.submission]),
    signs: freeze(p.steps.map((s) => freeze({ kind: s.kind, kindText: say(STEP_KIND_TEXT[s.kind]), description: say(s.description) }))),
    warnings: sayAll([...(repeat ? [W_REPEAT] : []), ...(loss ? [W_JOURNAL_LOSS] : [])]),
    gasPayer: freeze({ address: gasPayer.address, text: say(gasPayer.text), linkWarning: say(gasPayer.linkWarning), payeeText: gasPayer.payeeText === null ? null : say(gasPayer.payeeText) }),
    hiddenOnChain: items(g.hiddenOnChain),
    observers: freeze(observers),
    contacts,
    atRest: freeze(atRest),
    atRestNote: say(atRestNote),
    assumptions: sayAll(g.assumptions),
    acknowledgements: freeze(acks.map((a) => freeze({ id: a.id, text: say(a.text) }))),
    consent: freeze(i.repeatPayment === true ? { repeatPayment: true } : {}),
    details: sayAll([
      'Hidden on chain means hidden from people reading the blockchain by the protocol cryptography. It does not hide anything from the services listed here.',
      'How much a shielded transfer hides depends on other people using the same pool, token and network. On a test network there are very few.',
      'Using Tor or a VPN can hide your IP address from services; it does not change what is public on the chain.',
      `Proof inputs are prepared from your keys on this device. Nothing is sent until you continue and the app records the attempt first.`,
      // W6-CRYPTO-01: inclusion at depth, not delivery.
      `"${CONFIRMED_LABEL}" means the transaction was included in a block and reached the required number of confirmations. It does not show that the recipient has seen it in their wallet.`,
      ...(self ? [] : ['A relayed quote uses broadcaster fee offers that your peer-to-peer client has already received; starting that client joins the broadcaster network.']),
    ]),
  });
}
