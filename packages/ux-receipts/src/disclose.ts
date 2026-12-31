import { redactAddress, TRUNCATED } from './address.js';
import { digestBody } from './digest.js';
import { ReceiptError } from './errors.js';
import { detectSecretLikeText } from './secrets.js';
import {
  REDACTABLE_FIELDS,
  RECEIPT_TYPE,
  RECEIPT_VERSION,
  type AddressForm,
  type DisclosurePolicy,
  type PaymentRecord,
  type Receipt,
  type RedactableField,
} from './types.js';
import {
  isAddress,
  isAmountBase,
  isAssetSymbol,
  isChainId,
  isDecimals,
  isForbiddenFieldName,
  isIsoInstant,
  isSafeMemo,
  isTxHash,
  memoForIssue,
} from './validate.js';

/**
 * Disclosure presets. None can reveal key material: the record type has none.
 * - minimal: proves only that a receipt exists (day, nothing else).
 * - standard: amount + chain + exact time, truncated addresses; no memo, no tx hash.
 * - full: everything in the record, full addresses.
 */
export const PRESETS: Readonly<Record<'minimal' | 'standard' | 'full', DisclosurePolicy>> = {
  minimal: {
    time: 'day',
    chain: false,
    amount: false,
    memo: false,
    txHash: false,
    sender: 'hidden',
    recipient: 'hidden',
  },
  standard: {
    time: 'exact',
    chain: true,
    amount: true,
    memo: false,
    txHash: false,
    sender: TRUNCATED,
    recipient: TRUNCATED,
  },
  full: {
    time: 'exact',
    chain: true,
    amount: true,
    memo: true,
    txHash: true,
    sender: 'full',
    recipient: 'full',
  },
};

const RECORD_KEYS = new Set([
  'createdAt',
  'chain',
  'asset',
  'amountBase',
  'memo',
  'txHash',
  'sender',
  'recipient',
  'recipientKind',
]);

const bad = (path: string, msg = 'invalid value'): ReceiptError =>
  new ReceiptError('INVALID_FIELD', path, msg);

/** Shallow detached copy of a plain object: own enumerable data props only (no getters, symbols, traps). */
function snapPlain(v: unknown): Record<string, unknown> | null {
  try {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
    const p = Object.getPrototypeOf(v) as unknown;
    if (p !== Object.prototype && p !== null) return null;
    const out = Object.create(null) as Record<string, unknown>;
    for (const k of Reflect.ownKeys(v)) {
      if (typeof k === 'symbol') return null;
      const d = Object.getOwnPropertyDescriptor(v, k);
      if (!d?.enumerable || !('value' in d)) return null;
      Object.defineProperty(out, k, { value: d.value, enumerable: true, writable: true, configurable: true });
    }
    return out;
  } catch {
    return null;
  }
}

const POLICY_KEYS = new Set(['time', 'chain', 'amount', 'memo', 'txHash', 'sender', 'recipient']);

/**
 * Strictly validate an untrusted/loosely typed record.
 * @security Rejects any unknown property; names resembling key material give FORBIDDEN_FIELD
 * so stealth/viewing/spending keys can never ride into a receipt.
 */
export function validateRecord(inputRaw: unknown): PaymentRecord {
  const input = snapPlain(inputRaw);
  if (!input) throw bad('record', 'record must be an object');
  for (const k of Object.keys(input)) {
    if (RECORD_KEYS.has(k)) continue;
    throw isForbiddenFieldName(k)
      ? new ReceiptError('FORBIDDEN_FIELD', k, 'key material must never enter a receipt')
      : new ReceiptError('UNKNOWN_FIELD', k, 'unknown field');
  }
  const r = input;
  if (!isIsoInstant(r['createdAt'])) throw bad('createdAt');
  if (!isChainId(r['chain'])) throw bad('chain');
  const asset = snapPlain(r['asset']);
  if (!asset || Object.keys(asset).some((k) => k !== 'symbol' && k !== 'decimals'))
    throw bad('asset');
  if (!isAssetSymbol(asset['symbol'])) throw bad('asset.symbol');
  if (!isDecimals(asset['decimals'])) throw bad('asset.decimals');
  if (!isAmountBase(r['amountBase'])) throw bad('amountBase');
  const txHash = r['txHash'];
  if (!isTxHash(txHash)) throw bad('txHash');
  if (!isAddress(r['sender'])) throw bad('sender');
  if (!isAddress(r['recipient'])) throw bad('recipient');
  const kind = r['recipientKind'];
  if (kind !== 'stealth' && kind !== 'public') throw bad('recipientKind');
  const memo = r['memo'];
  if (memo !== undefined && !isSafeMemo(memo)) throw bad('memo');
  return {
    createdAt: r['createdAt'],
    chain: r['chain'],
    asset: { symbol: asset['symbol'], decimals: asset['decimals'] },
    amountBase: r['amountBase'],
    ...(memo === undefined ? {} : { memo }),
    txHash,
    sender: r['sender'],
    recipient: r['recipient'],
    recipientKind: kind,
  };
}

function checkForm(raw: unknown, path: string): AddressForm {
  if (raw === 'full' || raw === 'hidden') return raw;
  const f = snapPlain(raw);
  const keys = f ? Object.keys(f) : [];
  const head = f?.['head'];
  const tail = f?.['tail'];
  if (
    !f ||
    keys.length !== 2 ||
    typeof head !== 'number' ||
    typeof tail !== 'number' ||
    !Number.isInteger(head) ||
    !Number.isInteger(tail) ||
    head < 1 ||
    tail < 1 ||
    head > 16 ||
    tail > 16
  ) {
    throw new ReceiptError('INVALID_POLICY', path, 'invalid address form');
  }
  return { head, tail };
}

/** Validate a policy object (it may come from persisted settings). */
export function validatePolicy(pRaw: unknown): DisclosurePolicy {
  const p = snapPlain(pRaw);
  if (!p) throw new ReceiptError('INVALID_POLICY', 'policy', 'policy must be an object');
  for (const k of Object.keys(p)) {
    if (!POLICY_KEYS.has(k)) throw new ReceiptError('INVALID_POLICY', 'policy', 'unknown policy field');
  }
  const t = p['time'];
  if (t !== 'exact' && t !== 'day' && t !== 'hidden')
    throw new ReceiptError('INVALID_POLICY', 'time', 'invalid time form');
  for (const k of ['chain', 'amount', 'memo', 'txHash'] as const) {
    if (typeof p[k] !== 'boolean') throw new ReceiptError('INVALID_POLICY', k, 'must be boolean');
  }
  return {
    time: t,
    chain: p['chain'],
    amount: p['amount'],
    memo: p['memo'],
    txHash: p['txHash'],
    sender: checkForm(p['sender'], 'sender'),
    recipient: checkForm(p['recipient'], 'recipient'),
  } as DisclosurePolicy;
}

/**
 * @internal The memo is checked as held and as issued: leaving selectors out can join a key they split, and can also
 * run a marked-off key into the text before it.
 */
export function isSecretLikeMemo(memo: string): boolean {
  return [memo, memoForIssue(memo)].some((text) => detectSecretLikeText(text).length > 0);
}

/**
 * Build a shareable receipt from a private record by applying a disclosure policy.
 * Withheld values are absent from the output entirely (not masked), so they cannot be recovered.
 * @security Throws SECRET_LIKE_MEMO if a revealed memo looks like a key/seed. The digest is
 * integrity-only, not a signature.
 */
export async function createReceipt(recordInput: unknown, policyInput: unknown): Promise<Receipt> {
  const rec = validateRecord(recordInput);
  const pol = validatePolicy(policyInput);
  const redacted: RedactableField[] = [];
  const body: Record<string, unknown> = { v: RECEIPT_VERSION, type: RECEIPT_TYPE };

  if (pol.time === 'exact') body['createdAt'] = rec.createdAt;
  else if (pol.time === 'day') body['createdAt'] = rec.createdAt.slice(0, 10);
  else redacted.push('time');

  if (pol.chain) body['chain'] = rec.chain;
  else redacted.push('chain');

  if (pol.amount) {
    body['asset'] = { symbol: rec.asset.symbol, decimals: rec.asset.decimals };
    body['amount'] = rec.amountBase;
  } else redacted.push('amount');

  if (pol.memo) {
    if (rec.memo !== undefined) {
      if (isSecretLikeMemo(rec.memo)) {
        throw new ReceiptError(
          'SECRET_LIKE_MEMO',
          'memo',
          'memo looks like secret material and cannot be shared',
        );
      }
      body['memo'] = memoForIssue(rec.memo);
    }
  } else redacted.push('memo');

  if (pol.txHash) body['txHash'] = rec.txHash;
  else redacted.push('txHash');

  const addr = (name: 'sender' | 'recipient', form: AddressForm): void => {
    const shown = redactAddress(rec[name], form, name);
    if (shown === undefined) redacted.push(name);
    else body[name] = shown;
  };
  addr('sender', pol.sender);
  addr('recipient', pol.recipient);

  body['redacted'] = REDACTABLE_FIELDS.filter((f) => redacted.includes(f));
  const hex = await digestBody(body);
  return { ...body, digest: { alg: 'SHA-256', hex } } as unknown as Receipt;
}
