/**
 * Pure view-models (no DOM, no SDK, no network) for a future RAILGUN settlement UI. Built only on
 * `@ghostpay/settlement-provider` types and validators. Dormant: nothing in the app imports this yet.
 *
 * Every function returns frozen, plain-language data that a component renders as summary + details. Amounts are
 * formatted from exact base units with `formatAmount` (bigint string arithmetic, never floating point).
 * Status views (progress, sync, eligibility, transaction, recovery, runtime) live in ./ui-model-status.ts and are
 * re-exported here.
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
  type ActivationDecision,
  type AssetEntry,
  type ChecksumValidator,
  type ExternalParty,
  type FeeAmount,
  type FeeAsset,
  type FeeDisclosure,
  type FeeKind,
  type NetworkPolicy,
  type Observer,
  type PreparedOperation,
  type PreparedStep,
  type ProviderAvailability,
  type ProviderDescriptor,
  type RuntimeReport,
  type SettlementErrorCode,
} from '@ghostpay/settlement-provider';
import {
  DATA_ITEM_TEXT,
  EXTERNAL_SERVICE_TEXT,
  FAMILY_NAMES,
  MATURITY_TEXT,
  OPERATION_TEXT,
  PARTY_TEXT,
  SUBMISSION_TEXT,
  disclosure,
  durationText,
  listText,
  networkName,
  say,
  sayAll,
  type DisclosureText,
  type Tone,
} from './ui-model-text.js';

export * from './ui-model-status.js';
export { NETWORK_NAMES, networkName, type DisclosureText, type Tone } from './ui-model-text.js';

const freeze = Object.freeze;
/** Error code of a SettlementError; anything else is treated as INVALID_INPUT (fail closed). */
const codeOf = (e: unknown): SettlementErrorCode => (isSettlementError(e) ? e.code : 'INVALID_INPUT');

// ---------------------------------------------------------------------------------------------------------------
// Provider selection

export interface ProviderOption {
  readonly descriptor: ProviderDescriptor;
  /** Output of `evaluateActivation` with a trusted clock and the approval record from a reviewed source. */
  readonly activation: ActivationDecision;
  /** Output of `detectRuntime()`; omit when not yet detected. */
  readonly runtime?: RuntimeReport;
  readonly availability?: ProviderAvailability;
}

export type ProviderBadge = 'dormant' | 'disabled' | 'unsupported-network' | 'unsupported-browser' | 'unavailable' | 'testnet-only';

export interface ProviderSelectionEntry {
  readonly id: string;
  readonly name: string;
  readonly maturityText: string;
  /** Only `testnet-only` entries can be chosen. */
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
  'testnet-only': 'Test networks only',
});
const BADGE_TONE: Readonly<Record<ProviderBadge, Tone>> = freeze({
  dormant: 'neutral', disabled: 'danger', 'unsupported-network': 'neutral', 'unsupported-browser': 'warning', unavailable: 'warning', 'testnet-only': 'info',
});

/** Family-specific facts shown under "Why?". Sources: docs/qualification/gp-railgun-01, GP-CS-001 rev3 D1. */
const FAMILY_NOTES: Readonly<Partial<Record<string, readonly string[]>>> = freeze({
  railgun: freeze([
    'Uses the RAILGUN smart contracts. Proofs are generated on this device, which needs WebAssembly and downloads proof files of several megabytes.',
    'Owner decision D1: activation stays blocked until the BN254 proof-system security question has an independently verified resolution.',
    'Shielding and unshielding are public transactions. A shielded transfer hides amounts and 0zk addresses from people reading the chain, but the timing and the sending address stay visible.',
  ]),
});

const ACTIVATION_TEXT: Readonly<Partial<Record<SettlementErrorCode, string>>> = freeze({
  PROVIDER_DISABLED: 'It is built but switched off by default. It stays off until the project owner approves it for a named test network, and every approval expires.',
  ACTIVATION_REFUSED: 'The approval record does not cover this provider and network, has expired, or is not valid.',
  MAINNET_REFUSED: 'Mainnet is never available for this feature.',
});

function entry(id: string, name: string, maturityText: string, badge: ProviderBadge, summary: string, details: readonly string[]): ProviderSelectionEntry {
  return freeze({
    id, name: say(name), maturityText: say(maturityText), selectable: badge === 'testnet-only', badge, badgeText: say(BADGE_TEXT[badge]), tone: BADGE_TONE[badge],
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
    if (o.availability !== undefined && o.availability.status === 'unavailable') {
      return entry(d.id, name, maturity, 'unavailable', 'A service this provider depends on cannot be reached right now.', [o.availability.reason, ...notes]);
    }
    return entry(d.id, name, maturity, 'testnet-only', `Available on ${networkName(chainId)} with test tokens only.`, [
      'Experimental and pre-audit: no independent security review has been done.', ...notes,
    ]);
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
  readonly details: readonly string[];
}

const FEE_LABEL: Readonly<Record<FeeKind, string>> = freeze({
  'protocol-shield': 'RAILGUN shield fee', 'protocol-unshield': 'RAILGUN unshield fee', 'protocol-transfer': 'Protocol transfer fee',
  'network-gas': 'Network gas', broadcaster: 'Broadcaster fee', 'ghostpay-service': 'GhostPay service fee',
});
const SOURCE_TEXT: Readonly<Record<string, string>> = freeze({ 'on-chain-read': 'Read from the contract', quote: 'Quoted', estimate: 'Estimated' });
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
 * @param requiredKinds Kinds the provider requires for this operation (descriptor `requiredFeeKinds`, plus
 *   `broadcaster` when relayed).
 */
export function feeDisclosureView(raw: FeeDisclosure, opts: { readonly requiredKinds: readonly FeeKind[]; readonly nowSeconds: number }): FeeDisclosureView {
  let d: FeeDisclosure;
  try {
    d = validateFeeDisclosure(raw);
  } catch {
    const reason = say('The fee information is malformed, so nothing can be authorized.');
    return freeze({ status: 'blocked', summary: reason, totals: freeze([]), lines: freeze([]), blockingReasons: freeze([reason]), expiresText: null, details: freeze([]) });
  }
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
    sourceText: say(SOURCE_TEXT[c.source] ?? 'Unknown source'),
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
  /** External services the operation contacts (capability report `externalServices`). */
  readonly externalServices?: readonly ExternalParty[];
}

export interface AuthorizationObserver {
  readonly party: Observer | 'public-chain';
  readonly partyText: string;
  readonly sees: readonly string[];
}

export interface AcknowledgementItem {
  readonly id: string;
  readonly text: string;
}

export interface AuthorizationSummary {
  readonly headline: string;
  readonly operationText: string;
  readonly submissionText: string;
  readonly signs: readonly { readonly kind: PreparedStep['kind']; readonly kindText: string; readonly description: string }[];
  readonly gasPayer: { readonly address: string | null; readonly text: string; readonly linkWarning: string };
  readonly hiddenOnChain: readonly string[];
  readonly observers: readonly AuthorizationObserver[];
  readonly assumptions: readonly string[];
  /** Every item must be explicitly acknowledged before the UI enables Continue. */
  readonly acknowledgements: readonly AcknowledgementItem[];
  readonly details: readonly string[];
}

const STEP_KIND_TEXT: Readonly<Record<PreparedStep['kind'], string>> = freeze({
  'evm-transaction': 'Transaction you sign',
  proof: 'Proof generated on this device',
  signature: 'Message you sign',
  message: 'Message sent',
});

/**
 * What the user is about to authorize: what they sign, which public address pays gas and becomes linked, and what
 * the public chain and each outside party can observe (from the provider's per-operation guarantees).
 * @throws SettlementError INVALID_INPUT when provider text fails the wording check.
 */
export function authorizationSummary(i: AuthorizationInput): AuthorizationSummary {
  const p = i.prepared;
  const g = p.guarantees;
  const self = p.submission === 'self-submission';
  const address = self && i.gasPayerAddress !== undefined && /^0x[0-9a-fA-F]{40}$/.test(i.gasPayerAddress) ? i.gasPayerAddress : null;
  const who = address ?? 'your public wallet address';
  const items = (list: readonly (keyof typeof DATA_ITEM_TEXT)[]): readonly string[] => sayAll(list.map((x) => DATA_ITEM_TEXT[x]));
  const fees = p.fees;
  const headline = `${OPERATION_TEXT[p.operation].split(':')[0] ?? ''} of ${money(fees.grossAmount, fees.asset)} to ${i.recipient} on ${networkName(i.chainId)}.`;
  const gasPayer = self
    ? {
      address,
      text: `${who} signs this transaction and pays its network gas.`,
      linkWarning: `Anyone reading the chain sees that ${who} sent this transaction. That publicly links this address to this ${p.operation === 'deposit' ? 'shield' : 'transaction'}.`,
    }
    : {
      address: null,
      text: 'A broadcaster signs this transaction and pays its network gas, and takes a fee from the amount.',
      linkWarning: 'Your public address does not send this transaction, but the broadcaster and the peer-to-peer network see the details listed under "Who can see what".',
    };
  const observers: AuthorizationObserver[] = [
    { party: 'public-chain' as const, partyText: 'Anyone reading the blockchain', sees: items(g.publiclyObservable) },
    ...g.visibleTo.map((v): AuthorizationObserver => ({ party: v.party, partyText: PARTY_TEXT[v.party], sees: items(v.items) })),
  ].filter((o) => o.sees.length > 0).map((o): AuthorizationObserver => freeze({ party: o.party, partyText: say(o.partyText), sees: o.sees }));
  const services = [...new Set(i.externalServices ?? [])];
  const acks: AcknowledgementItem[] = [
    { id: 'fees', text: 'I checked the fees, including network gas paid on top.' },
    self
      ? { id: 'gas-payer-link', text: `I understand ${who} pays the gas and becomes publicly linked to this transaction.` }
      : { id: 'broadcaster', text: 'I understand the broadcaster sees this transaction and charges a fee.' },
    { id: 'observers', text: 'I understand what stays public on the chain and what each service can see.' },
    ...(services.length > 0 ? [{ id: 'external-services', text: `I agree that this contacts ${listText(services.map((s) => EXTERNAL_SERVICE_TEXT[s]))}.` }] : []),
    { id: 'testnet-experimental', text: 'I understand this is an experimental, pre-audit feature on a test network with test tokens only.' },
  ];
  return freeze({
    headline: say(headline),
    operationText: say(OPERATION_TEXT[p.operation]),
    submissionText: say(SUBMISSION_TEXT[p.submission]),
    signs: freeze(p.steps.map((s) => freeze({ kind: s.kind, kindText: say(STEP_KIND_TEXT[s.kind]), description: say(s.description) }))),
    gasPayer: freeze({ address: gasPayer.address, text: say(gasPayer.text), linkWarning: say(gasPayer.linkWarning) }),
    hiddenOnChain: items(g.hiddenOnChain),
    observers: freeze(observers),
    assumptions: sayAll(g.assumptions),
    acknowledgements: freeze(acks.map((a) => freeze({ id: a.id, text: say(a.text) }))),
    details: sayAll([
      'Hidden on chain means hidden from people reading the blockchain by the protocol cryptography. It does not hide anything from the services listed here.',
      'How much a shielded transfer hides depends on other people using the same pool, token and network. On a test network there are very few.',
      'Using Tor or a VPN can hide your IP address from services; it does not change what is public on the chain.',
      `Proof inputs are prepared from your keys on this device. Nothing is sent until you continue and the app records the attempt first.`,
    ]),
  });
}
