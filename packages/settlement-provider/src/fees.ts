import { fail } from './errors.js';
import { denseArray } from './input.js';
import { sha256Digest, type DigestPort } from './lifecycle.js';
import { formatAmount } from './network.js';

export const FEE_KINDS = Object.freeze([
  'protocol-shield', 'protocol-unshield', 'protocol-transfer', 'network-gas', 'broadcaster', 'ghostpay-service',
] as const);
export type FeeKind = (typeof FEE_KINDS)[number];

/** Kinds every disclosure must list explicitly, even when the amount is an exact zero. */
export const REQUIRED_FEE_KINDS: readonly FeeKind[] = Object.freeze(['network-gas', 'ghostpay-service']);

/** `kind` is the exactness: exact value, bounded range, or unknown (which blocks authorization). */
export type FeeAmount =
  | { readonly kind: 'exact'; readonly value: bigint }
  | { readonly kind: 'bounded'; readonly min: bigint; readonly max: bigint }
  | { readonly kind: 'unknown' };

export interface FeeAsset {
  /** Lowercase 0x address or `'native'`. */
  readonly id: string;
  readonly symbol: string;
  readonly decimals: number;
}

export interface FeeComponent {
  readonly kind: FeeKind;
  /** Who bears the fee economically. */
  readonly payer: 'sender' | 'recipient';
  readonly asset: FeeAsset;
  readonly amount: FeeAmount;
  /** Rate in basis points, 0..10000, when the fee is rate-based. */
  readonly bps?: number;
  /** True: taken out of the settled value. False: paid on top (e.g. gas in the native coin). */
  readonly deductedFromAmount: boolean;
  readonly source: 'on-chain-read' | 'quote' | 'estimate';
}

export interface FeeDisclosure {
  /** Settlement asset. */
  readonly asset: FeeAsset;
  /** Value leaving the sender in the settlement asset, before deducted fees. */
  readonly grossAmount: bigint;
  /** Value credited to the recipient (or pool note) in the settlement asset. */
  readonly netAmount: bigint;
  readonly components: readonly FeeComponent[];
  /** Unix seconds; the disclosure is void at or after this time. */
  readonly expiresAt: number;
}

const PAYERS = ['sender', 'recipient'];
const SOURCES = ['on-chain-read', 'quote', 'estimate'];
const bad = (what: string): never => fail('INVALID_INPUT', `fee disclosure: ${what}`);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const nonNeg = (v: unknown): v is bigint => typeof v === 'bigint' && v >= 0n;

function asset(v: unknown): FeeAsset {
  if (!isObj(v)) return bad('asset must be an object');
  const { id, symbol, decimals } = v;
  if (typeof id !== 'string' || (id !== 'native' && !/^0x(?!0{40})[0-9a-f]{40}$/.test(id))) bad('asset id must be canonical');
  if (typeof symbol !== 'string' || !/^[A-Za-z0-9.-]{1,16}$/.test(symbol)) bad('asset symbol');
  if (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) bad('asset decimals');
  return Object.freeze({ id: id as string, symbol: symbol as string, decimals: decimals as number });
}

function amount(v: unknown): FeeAmount {
  if (!isObj(v)) return bad('amount must be an object');
  if (v['kind'] === 'unknown') return Object.freeze({ kind: 'unknown' });
  if (v['kind'] === 'exact' && nonNeg(v['value'])) return Object.freeze({ kind: 'exact', value: v['value'] });
  const { min, max } = v;
  if (v['kind'] === 'bounded' && nonNeg(min) && nonNeg(max) && min <= max) return Object.freeze({ kind: 'bounded', min, max });
  return bad('amount must be exact, bounded (0 <= min <= max) or unknown');
}

function component(v: unknown): FeeComponent {
  if (!isObj(v)) return bad('component must be an object');
  const { kind, payer, bps, deductedFromAmount, source } = v;
  if (!FEE_KINDS.includes(kind as FeeKind)) bad('unknown component kind');
  if (!PAYERS.includes(payer as string)) bad('unknown payer');
  if (!SOURCES.includes(source as string)) bad('unknown source');
  if (bps !== undefined && (typeof bps !== 'number' || !Number.isInteger(bps) || bps < 0 || bps > 10_000)) bad('bps must be an integer 0..10000');
  if (typeof deductedFromAmount !== 'boolean') bad('deductedFromAmount must be boolean');
  return Object.freeze({
    kind: kind as FeeKind, payer: payer as 'sender', asset: asset(v['asset']), amount: amount(v['amount']),
    ...(bps === undefined ? {} : { bps: bps as number }), deductedFromAmount: deductedFromAmount as boolean, source: source as 'quote',
  });
}

/**
 * Shape validation only (no completeness or conservation). Each kind may appear once.
 * @returns A frozen copy.
 * @throws SettlementError INVALID_INPUT.
 */
export function validateFeeDisclosure(d: unknown): FeeDisclosure {
  if (!isObj(d)) return bad('must be an object');
  const { grossAmount, netAmount, components, expiresAt } = d;
  if (typeof grossAmount !== 'bigint' || grossAmount <= 0n) bad('grossAmount must be a positive bigint');
  if (!nonNeg(netAmount) || netAmount > (grossAmount as bigint)) bad('netAmount must be 0..grossAmount');
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) bad('expiresAt must be unix seconds');
  const list = denseArray(components, 'fee components').map(component);
  if (new Set(list.map((c) => c.kind)).size !== list.length) bad('duplicate component kind');
  return Object.freeze({ asset: asset(d['asset']), grossAmount: grossAmount as bigint, netAmount: netAmount as bigint, components: Object.freeze(list), expiresAt: expiresAt as number });
}

/**
 * @returns `amount * bps / 10000`, rounded as stated.
 * @throws SettlementError INVALID_INPUT.
 */
export function feeFromBps(value: bigint, bps: number, rounding: 'floor' | 'ceil'): bigint {
  if (!nonNeg(value) || !Number.isInteger(bps) || bps < 0 || bps > 10_000) return bad('feeFromBps needs amount >= 0 and bps 0..10000');
  const num = value * BigInt(bps);
  return rounding === 'floor' ? num / 10_000n : (num + 9_999n) / 10_000n;
}

/**
 * Exact conservation in the settlement asset: every deducted component must be exact and in that asset, and
 * `grossAmount = netAmount + sum(deducted)`. A deducted rate-based fee must lie between floor and ceil of its bps.
 * @throws SettlementError INVALID_INPUT (shape), FEE_CONSERVATION.
 */
export function assertFeeConservation(raw: FeeDisclosure): void {
  const d = validateFeeDisclosure(raw);
  let deducted = 0n;
  for (const c of d.components.filter((x) => x.deductedFromAmount)) {
    if (c.amount.kind !== 'exact' || c.asset.id !== d.asset.id) fail('FEE_CONSERVATION', `deducted ${c.kind} fee must be exact and in the settlement asset`);
    const v = c.amount.value;
    if (c.bps !== undefined && (v < feeFromBps(d.grossAmount, c.bps, 'floor') || v > feeFromBps(d.grossAmount, c.bps, 'ceil'))) {
      fail('FEE_CONSERVATION', `${c.kind} fee does not match its bps`);
    }
    deducted += v;
  }
  if (d.netAmount + deducted !== d.grossAmount) fail('FEE_CONSERVATION', 'gross amount is not net amount plus deducted fees');
}

/**
 * Authorization gate: shape, no `unknown` component, every kind in {@link REQUIRED_FEE_KINDS} and `required`
 * present, conservation, not expired.
 * @param nowSeconds Trusted Unix seconds.
 * @returns The validated, frozen disclosure.
 * @throws SettlementError INVALID_INPUT, FEE_DISCLOSURE_INCOMPLETE, FEE_CONSERVATION, QUOTE_EXPIRED.
 */
export function assertDisclosureComplete(raw: FeeDisclosure, required: readonly FeeKind[], nowSeconds: number): FeeDisclosure {
  const d = validateFeeDisclosure(raw);
  if (denseArray(required, 'required fee kinds').some((k) => !FEE_KINDS.includes(k as FeeKind))) bad('unknown required kind');
  if (!Number.isSafeInteger(nowSeconds)) bad('now must be unix seconds');
  if (d.components.some((c) => c.amount.kind === 'unknown')) fail('FEE_DISCLOSURE_INCOMPLETE', 'a fee component is unknown');
  for (const k of [...REQUIRED_FEE_KINDS, ...required]) {
    if (!d.components.some((c) => c.kind === k)) fail('FEE_DISCLOSURE_INCOMPLETE', `fee component ${k} is not disclosed`);
  }
  assertFeeConservation(d);
  if (nowSeconds >= d.expiresAt) fail('QUOTE_EXPIRED', 'fee disclosure has expired');
  return d;
}

const amountFields = (a: FeeAmount): string[] => (a.kind === 'exact' ? ['exact', a.value.toString()] : a.kind === 'bounded' ? ['bounded', a.min.toString(), a.max.toString()] : ['unknown']);
const assetFields = (a: FeeAsset): string[] => [a.id, a.symbol, String(a.decimals)];

/**
 * Canonical encoding v1 of a validated disclosure (R1, W6-08): UTF-8 of `JSON.stringify` of
 * `["ghostpay.fee-disclosure/v1", asset, grossAmount, netAmount, expiresAt, components...]`, components ordered by
 * {@link FEE_KINDS}, amounts and integers in base 10. Lets an adapter bind authorization to the quote the user reviewed.
 * @throws SettlementError INVALID_INPUT (shape).
 */
export function encodeFeeDisclosure(raw: FeeDisclosure): Uint8Array {
  const d = validateFeeDisclosure(raw);
  const comps = [...d.components].sort((a, b) => FEE_KINDS.indexOf(a.kind) - FEE_KINDS.indexOf(b.kind)).map((c) => [
    c.kind, c.payer, ...assetFields(c.asset), ...amountFields(c.amount), c.bps === undefined ? '' : String(c.bps), c.deductedFromAmount ? '1' : '0', c.source,
  ]);
  return new TextEncoder().encode(JSON.stringify(['ghostpay.fee-disclosure/v1', assetFields(d.asset), d.grossAmount.toString(), d.netAmount.toString(), String(d.expiresAt), comps]));
}

/**
 * @returns `sha256:` + 64 hex over {@link encodeFeeDisclosure}.
 * @throws SettlementError INVALID_INPUT, RUNTIME_UNSUPPORTED.
 */
export async function feeDisclosureDigest(raw: FeeDisclosure, subtle?: DigestPort | null): Promise<string> {
  return subtle === undefined ? sha256Digest(encodeFeeDisclosure(raw)) : sha256Digest(encodeFeeDisclosure(raw), subtle);
}

const sameAsset = (a: FeeAsset, b: FeeAsset): boolean => a.id === b.id && a.symbol === b.symbol && a.decimals === b.decimals;
function covered(reviewed: FeeAmount, current: FeeAmount): boolean {
  if (reviewed.kind === 'exact') return current.kind === 'exact' && current.value === reviewed.value;
  if (reviewed.kind === 'bounded') {
    if (current.kind === 'exact') return current.value >= reviewed.min && current.value <= reviewed.max;
    return current.kind === 'bounded' && current.min >= reviewed.min && current.max <= reviewed.max;
  }
  return false;
}

/**
 * Quote binding (R1, W6-08): the fee terms about to be authorized must be covered by the terms the user reviewed.
 * Same settlement asset, gross and net amounts, and the same component kinds; per kind the same payer, asset, bps,
 * deduction and source; an exact amount unchanged; a bounded amount (for example network gas) inside the reviewed
 * bounds; and an expiry no later than the reviewed one. Call it before any journal write.
 * @param nowSeconds Trusted Unix seconds; the reviewed quote must still be valid.
 * @returns The validated, frozen current disclosure.
 * @throws SettlementError QUOTE_CHANGED, QUOTE_EXPIRED, INVALID_INPUT (shape).
 */
export function assertQuoteUnchanged(reviewedRaw: FeeDisclosure, currentRaw: FeeDisclosure, nowSeconds: number): FeeDisclosure {
  const reviewed = validateFeeDisclosure(reviewedRaw);
  const current = validateFeeDisclosure(currentRaw);
  if (!Number.isSafeInteger(nowSeconds)) bad('now must be unix seconds');
  if (nowSeconds >= reviewed.expiresAt) fail('QUOTE_EXPIRED', 'the reviewed quote has expired');
  const changed = (what: string): never => fail('QUOTE_CHANGED', `fee terms changed since review: ${what}`);
  if (!sameAsset(reviewed.asset, current.asset) || reviewed.grossAmount !== current.grossAmount || reviewed.netAmount !== current.netAmount) changed('asset or amount');
  if (current.expiresAt > reviewed.expiresAt) changed('expiry extended');
  if (reviewed.components.length !== current.components.length) changed('component list');
  for (const r of reviewed.components) {
    const c = current.components.find((x) => x.kind === r.kind) ?? changed(`${r.kind} missing`);
    if (c.payer !== r.payer || !sameAsset(c.asset, r.asset) || c.bps !== r.bps || c.deductedFromAmount !== r.deductedFromAmount || c.source !== r.source) changed(`${r.kind} terms`);
    if (!covered(r.amount, c.amount)) changed(`${r.kind} amount`);
  }
  return current;
}

const LABEL: Readonly<Record<FeeKind, string>> = {
  'protocol-shield': 'Protocol shield fee', 'protocol-unshield': 'Protocol unshield fee', 'protocol-transfer': 'Protocol transfer fee',
  'network-gas': 'Network gas', broadcaster: 'Broadcaster fee', 'ghostpay-service': 'GhostPay service fee',
};
const SOURCE_TEXT: Readonly<Record<string, string>> = { 'on-chain-read': 'read on-chain', quote: 'quoted', estimate: 'estimated' };

function percent(bps: number): string {
  const b = BigInt(bps);
  return `${(b / 100n).toString()}.${(b % 100n).toString().padStart(2, '0')}%`;
}

/**
 * Plain-language lines (English; callers localise). `grossAmount` is the settlement amount the sender commits;
 * deducted fees come out of it, fees paid on top are additional. Uses exact base-unit formatting, never floating point.
 * @throws SettlementError INVALID_INPUT (shape).
 */
export function renderFeeSummary(raw: FeeDisclosure): readonly string[] {
  const d = validateFeeDisclosure(raw);
  const fmt = (v: bigint, a: FeeAsset): string => `${formatAmount(v, a.decimals)} ${a.symbol}`;
  const lines = [`Amount: ${fmt(d.grossAmount, d.asset)}; credited after deducted fees: ${fmt(d.netAmount, d.asset)}; fees paid on top are listed separately.`];
  for (const c of d.components) {
    const a = c.amount;
    const value = a.kind === 'exact' ? fmt(a.value, c.asset) : a.kind === 'bounded' ? `between ${formatAmount(a.min, c.asset.decimals)} and ${fmt(a.max, c.asset)}` : 'UNKNOWN';
    const rate = c.bps === undefined ? '' : ` (${percent(c.bps)})`;
    const how = c.deductedFromAmount ? 'deducted from the amount' : 'paid on top';
    lines.push(`${LABEL[c.kind]}: ${value}${rate}, ${how}, paid by the ${c.payer}, ${SOURCE_TEXT[c.source] ?? ''}, ${a.kind}.`);
  }
  return Object.freeze(lines);
}
