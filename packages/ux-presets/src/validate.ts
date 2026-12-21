import { err, ok, type AmountRule, type PaymentRecord, type Preset, type Result } from './types.js';

/** Amounts must stay below 10^78 (uint256 sized). */
export const MAX_AMOUNT = 10n ** 78n;
export const MAX_LABEL_CODEPOINTS = 64;
export const MAX_MEMO_CODEPOINTS = 140;
export const MAX_ADDRESS_LENGTH = 128;
export const MAX_TIMESTAMP = 8_640_000_000_000_000;

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const REF_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const CHAIN_RE = /^[a-z0-9-]{3,8}:[A-Za-z0-9_-]{1,32}$/;
const ASSET_RE = /^[a-z0-9-]{3,8}:[A-Za-z0-9_-]{1,32}\/[a-z0-9-]{3,8}:[A-Za-z0-9._%-]{1,128}$/;
const SLUG_RE = /^[a-z][a-z0-9-]{0,31}$/;
const BIDI_AND_SEPARATORS = new Set([0x2028, 0x2029, 0x200e, 0x200f, 0xfeff]);

function hasForbiddenChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return true;
    if (BIDI_AND_SEPARATORS.has(c) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069))
      return true;
  }
  return false;
}
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export const isId = (s: unknown): s is string => typeof s === 'string' && ID_RE.test(s);

/**
 * Validate user-visible text: NFC, no control/bidi-override chars, no lone
 * surrogates, bounded in code points.
 * @security Rejects (never silently rewrites) so what is stored is what was reviewed.
 */
export function isSafeText(s: unknown, maxCodePoints: number, allowEmpty: boolean): s is string {
  if (typeof s !== 'string') return false;
  if (s.length === 0) return allowEmpty;
  if (s.length > maxCodePoints * 2) return false;
  if (hasForbiddenChar(s) || LONE_SURROGATE_RE.test(s)) return false;
  if (s.normalize('NFC') !== s) return false;
  return [...s].length <= maxCodePoints;
}

export const isChain = (s: unknown): s is string => typeof s === 'string' && CHAIN_RE.test(s);

/** `native` or a CAIP-19 like id that belongs to `chain`. */
export function isAssetFor(chain: string, asset: unknown): asset is string {
  if (asset === 'native') return true;
  return typeof asset === 'string' && ASSET_RE.test(asset) && asset.startsWith(`${chain}/`);
}

export const isPositiveAmount = (n: unknown): n is bigint =>
  typeof n === 'bigint' && n > 0n && n < MAX_AMOUNT;
export const isNonNegativeAmount = (n: unknown): n is bigint =>
  typeof n === 'bigint' && n >= 0n && n < MAX_AMOUNT;
const isTimestamp = (n: unknown): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= MAX_TIMESTAMP;

/** Syntactic bound only; real address syntax is the injected, chain-specific validator's job. */
export function isAddressShape(s: unknown): s is string {
  return typeof s === 'string' && s.length >= 1 && s.length <= MAX_ADDRESS_LENGTH && /^[\x21-\x7E]+$/.test(s);
}

function plainOwnData(v: unknown): Record<string, unknown> | null {
  try {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
    const p = Object.getPrototypeOf(v) as unknown;
    if (p !== Object.prototype && p !== null) return null;
    if (Object.getOwnPropertySymbols(v).length !== 0) return null;
    const own = Object.keys(v);
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const k of own) {
      const desc = Object.getOwnPropertyDescriptor(v, k);
      if (!desc || !desc.enumerable || !('value' in desc)) return null;
      out[k] = desc.value;
    }
    return out;
  } catch {
    return null;
  }
}

function hasExactKeys(o: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(o);
  return own.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
}

export function validateAmountRule(v: unknown): Result<AmountRule> {
  const bad = () => err<AmountRule>('invalid-preset', 'invalid amount rule');
  const o = plainOwnData(v);
  if (o === null) return bad();
  if (o['kind'] === 'fixed') {
    const amt = o['amount'];
    if (!hasExactKeys(o, ['kind', 'amount']) || !isPositiveAmount(amt)) return bad();
    return ok({ kind: 'fixed', amount: amt });
  }
  if (o['kind'] === 'ask') {
    return hasExactKeys(o, ['kind']) ? ok({ kind: 'ask' }) : bad();
  }
  if (o['kind'] === 'up-to') {
    const max = o['max'];
    if (!hasExactKeys(o, ['kind', 'max']) || !isPositiveAmount(max)) return bad();
    return ok({ kind: 'up-to', max });
  }
  return bad();
}

const PRESET_KEYS = [
  'id',
  'label',
  'payeeRef',
  'chain',
  'asset',
  'amountRule',
  'privacyProfile',
  'memo',
  'createdAt',
  'updatedAt',
] as const;

/**
 * Strictly validate an untrusted value as a Preset. Unknown or missing fields,
 * wrong types and out-of-range values all fail; the result is a fresh object.
 * @security Input may come from storage after decryption or from imports.
 */
export function validatePreset(v: unknown): Result<Preset> {
  const bad = (m: string) => err<Preset>('invalid-preset', m);
  const o = plainOwnData(v);
  if (o === null || !hasExactKeys(o, PRESET_KEYS)) return bad('preset shape');
  const id = o['id'];
  const label = o['label'];
  const payeeRef = o['payeeRef'];
  const chain = o['chain'];
  const asset = o['asset'];
  const privacyProfile = o['privacyProfile'];
  const memo = o['memo'];
  const createdAt = o['createdAt'];
  const updatedAt = o['updatedAt'];
  if (!isId(id)) return bad('id');
  if (!isSafeText(label, MAX_LABEL_CODEPOINTS, false)) return bad('label');
  if (typeof payeeRef !== 'string' || !REF_RE.test(payeeRef)) return bad('payeeRef');
  if (!isChain(chain)) return bad('chain');
  if (!isAssetFor(chain, asset)) return bad('asset');
  const rule = validateAmountRule(o['amountRule']);
  if (!rule.ok) return bad('amountRule');
  if (typeof privacyProfile !== 'string' || !SLUG_RE.test(privacyProfile)) return bad('privacyProfile');
  if (!isSafeText(memo, MAX_MEMO_CODEPOINTS, true)) return bad('memo');
  if (!isTimestamp(createdAt) || !isTimestamp(updatedAt) || updatedAt < createdAt)
    return bad('timestamps');
  return ok({
    id,
    label,
    payeeRef,
    chain,
    asset,
    amountRule: rule.value,
    privacyProfile,
    memo,
    createdAt,
    updatedAt,
  });
}

const RISKS = ['none', 'low', 'medium', 'high', 'unknown'] as const;
export const isRisk = (v: unknown): v is (typeof RISKS)[number] => RISKS.includes(v as never);

const RECORD_KEYS = [
  'id',
  'payeeRef',
  'address',
  'chain',
  'asset',
  'amount',
  'fee',
  'privacyProfile',
  'memo',
  'addressRisk',
  'paidAt',
] as const;

/** Strictly validate an untrusted value as a PaymentRecord. */
export function validateRecord(v: unknown): Result<PaymentRecord> {
  const bad = (m: string) => err<PaymentRecord>('invalid-record', m);
  const o = plainOwnData(v);
  if (o === null || !hasExactKeys(o, RECORD_KEYS)) return bad('record shape');
  const id = o['id'];
  const payeeRef = o['payeeRef'];
  const address = o['address'];
  const chain = o['chain'];
  const asset = o['asset'];
  const amount = o['amount'];
  const fee = o['fee'];
  const privacyProfile = o['privacyProfile'];
  const memo = o['memo'];
  const addressRisk = o['addressRisk'];
  const paidAt = o['paidAt'];
  if (!isId(id)) return bad('id');
  if (typeof payeeRef !== 'string' || !REF_RE.test(payeeRef)) return bad('payeeRef');
  if (!isAddressShape(address)) return bad('address');
  if (!isChain(chain)) return bad('chain');
  if (!isAssetFor(chain, asset)) return bad('asset');
  if (!isPositiveAmount(amount)) return bad('amount');
  if (!isNonNegativeAmount(fee)) return bad('fee');
  if (typeof privacyProfile !== 'string' || !SLUG_RE.test(privacyProfile)) return bad('privacyProfile');
  if (!isSafeText(memo, MAX_MEMO_CODEPOINTS, true)) return bad('memo');
  if (!isRisk(addressRisk)) return bad('addressRisk');
  if (!isTimestamp(paidAt)) return bad('paidAt');
  return ok({
    id,
    payeeRef,
    address,
    chain,
    asset,
    amount,
    fee,
    privacyProfile,
    memo,
    addressRisk,
    paidAt,
  });
}

/** JSON-safe form of a preset (bigint -> decimal string). */
export function presetToJson(p: Preset): Record<string, unknown> {
  const r = p.amountRule;
  const amountRule =
    r.kind === 'fixed'
      ? { kind: 'fixed', amount: r.amount.toString() }
      : r.kind === 'up-to'
        ? { kind: 'up-to', max: r.max.toString() }
        : { kind: 'ask' };
  return { ...p, amountRule };
}

const DEC_RE = /^(0|[1-9][0-9]{0,77})$/;

/** Inverse of {@link presetToJson}, strictly validating. */
export function presetFromJson(v: unknown): Result<Preset> {
  const o = plainOwnData(v);
  if (o === null) return err('invalid-preset', 'preset shape');
  const r = plainOwnData(o['amountRule']);
  if (r === null) return err('invalid-preset', 'preset shape');
  const conv = (x: unknown): unknown => (typeof x === 'string' && DEC_RE.test(x) ? BigInt(x) : x);
  const rule: Record<string, unknown> = { ...r };
  if (Object.prototype.hasOwnProperty.call(rule, 'amount')) rule['amount'] = conv(rule['amount']);
  if (Object.prototype.hasOwnProperty.call(rule, 'max')) rule['max'] = conv(rule['max']);
  return validatePreset({ ...o, amountRule: rule });
}
