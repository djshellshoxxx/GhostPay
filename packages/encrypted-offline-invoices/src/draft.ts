/**
 * P04 draft validation: strict, closed, bounded parsing of an untrusted invoice draft into a normalized draft,
 * plus the pure mapping to an invoice-schema `NewInvoice`.
 *
 * Purpose: refuse everything that is not exactly the documented shape before any signing or encryption happens.
 * Pure: the clock is an argument. Licence: UNLICENSED (GhostPay).
 */
import type { NewInvoice } from '@ghostpay/invoice-schema';
import { applyMetadataPolicy, isMetadataPolicyId } from './policy.js';
import { epochMsToLegacySeconds, parseEpochMs } from './time.js';
import {
  fail,
  LIMITS,
  ok,
  PRIVATE_FIELD_KEYS,
  type FeePolicy,
  type ModuleResult,
  type NormalizedDraftV1,
  type PrivateFieldKey,
  type ProtectionMode,
} from './types.js';

const DRAFT_KEYS: readonly string[] = [
  'version',
  'chainId',
  'assetId',
  'amountAtomic',
  'expiresAt',
  'recipientMetaAddress',
  'metadataPolicyId',
  'feePolicy',
  'referenceCurrency',
  'protection',
  'privateFields',
];
const REQUIRED_KEYS = DRAFT_KEYS.slice(0, -1);
const MAX_UINT256 = (1n << 256n) - 1n;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const encoder = new TextEncoder();
const utf8Length = (s: string): number => encoder.encode(s).length;

type Plain = ReadonlyMap<string, unknown>;

/**
 * Reads an untrusted plain object into a Map using only own data-property descriptors.
 *
 * @security Getters and setters are never invoked; accessor, symbol-keyed, array and non-plain-prototype inputs are
 * refused. Exotic objects (Proxy) that throw while being inspected are refused, never rethrown.
 */
function readPlain(input: unknown): Plain | 'invalid' {
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return 'invalid';
    const proto: unknown = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return 'invalid';
    const out = new Map<string, unknown>();
    for (const key of Reflect.ownKeys(input)) {
      if (typeof key !== 'string') return 'invalid';
      const desc = Object.getOwnPropertyDescriptor(input, key);
      if (desc === undefined || !('value' in desc)) return 'invalid';
      out.set(key, desc.value as unknown);
    }
    return out;
  } catch {
    return 'invalid';
  }
}

/** Sums UTF-8 bytes of keys and string values; reports whether any single string is over the bound. */
function sizeOf(map: Plain): { total: number; tooLarge: boolean } {
  let total = 0;
  for (const [k, v] of map) {
    if (k.length > LIMITS.maxDraftBytes) return { total, tooLarge: true };
    total += utf8Length(k);
    if (typeof v === 'string') {
      if (v.length > LIMITS.maxDraftBytes) return { total, tooLarge: true };
      total += utf8Length(v);
    }
  }
  return { total, tooLarge: false };
}

/**
 * Validates an untrusted draft.
 *
 * @param input Untrusted draft (typically parsed JSON).
 * @param nowMs Injected clock, epoch milliseconds (safe integer >= 0, else `INTERNAL`).
 * @returns Frozen normalized draft or a coded failure. Error results never carry input text.
 * @security Closed key set, descriptor-only reads, size bound before field parsing, no silent normalization.
 */
export function validateDraft(input: unknown, nowMs: number): ModuleResult<NormalizedDraftV1> {
  if (typeof nowMs !== 'number' || !Number.isSafeInteger(nowMs) || nowMs < 0) return fail('INTERNAL');
  const top = readPlain(input);
  if (top === 'invalid') return fail('DRAFT_INVALID');
  for (const key of top.keys()) if (!DRAFT_KEYS.includes(key)) return fail('UNSUPPORTED_FIELD');
  for (const key of REQUIRED_KEYS) if (!top.has(key)) return fail('DRAFT_INVALID');

  let privateMap: Plain | undefined;
  const rawPrivate = top.get('privateFields');
  if (top.has('privateFields')) {
    const p = readPlain(rawPrivate);
    if (p === 'invalid') return fail('DRAFT_INVALID');
    privateMap = p;
  }

  const topSize = sizeOf(top);
  const privSize = privateMap === undefined ? { total: 0, tooLarge: false } : sizeOf(privateMap);
  if (topSize.tooLarge || privSize.tooLarge || topSize.total + privSize.total > LIMITS.maxDraftBytes) {
    return fail('DRAFT_TOO_LARGE');
  }

  const version = top.get('version');
  if (typeof version !== 'number') return fail('DRAFT_INVALID');
  if (version !== 1) return fail('UNSUPPORTED_VERSION');

  const str = (key: string, re: RegExp): string | undefined => {
    const v = top.get(key);
    return typeof v === 'string' && re.test(v) ? v : undefined;
  };

  const chainRaw = str('chainId', /^[1-9][0-9]{0,15}$/);
  if (chainRaw === undefined) return fail('DRAFT_INVALID');
  const chainId = Number(chainRaw);
  if (!Number.isSafeInteger(chainId)) return fail('DRAFT_INVALID');

  const token = str('assetId', /^(?:native|0x[0-9a-f]{40})$/);
  if (token === undefined || token === `0x${'0'.repeat(40)}`) return fail('DRAFT_INVALID');

  const tokenAmount = str('amountAtomic', /^[1-9][0-9]{0,77}$/);
  if (tokenAmount === undefined || BigInt(tokenAmount) > MAX_UINT256) return fail('DRAFT_INVALID');

  const ms = parseEpochMs(top.get('expiresAt'));
  if (!ms.ok) return fail(ms.code);
  const seconds = epochMsToLegacySeconds(ms.value);
  if (!seconds.ok) return fail(seconds.code);
  if (ms.value <= nowMs) return fail('EXPIRED');

  const metaAddress = str('recipientMetaAddress', /^st:eth:0x[0-9a-f]{132}$/);
  if (metaAddress === undefined) return fail('DRAFT_INVALID');

  const policyId = top.get('metadataPolicyId');
  if (typeof policyId !== 'string') return fail('DRAFT_INVALID');
  if (!isMetadataPolicyId(policyId)) return fail('UNSUPPORTED_POLICY');

  const feePolicy = str('feePolicy', /^(?:payer_pays|seller_pays)$/) as FeePolicy | undefined;
  if (feePolicy === undefined) return fail('DRAFT_INVALID');
  const currency = str('referenceCurrency', /^[A-Z]{3}$/);
  if (currency === undefined) return fail('DRAFT_INVALID');
  const protection = str('protection', /^(?:none|bearer-key|separate-secret)$/) as ProtectionMode | undefined;
  if (protection === undefined) return fail('DRAFT_INVALID');

  const fields: Partial<Record<PrivateFieldKey, string>> = {};
  if (privateMap !== undefined) {
    let total = 0;
    for (const key of privateMap.keys()) {
      if (!(PRIVATE_FIELD_KEYS as readonly string[]).includes(key)) return fail('UNSUPPORTED_FIELD');
    }
    for (const key of PRIVATE_FIELD_KEYS) {
      if (!privateMap.has(key)) continue;
      const v = privateMap.get(key);
      if (typeof v !== 'string' || v === '' || v !== v.normalize('NFC') || LONE_SURROGATE.test(v)) {
        return fail('DRAFT_INVALID');
      }
      const bytes = utf8Length(v);
      total += bytes;
      if (bytes > LIMITS.maxPrivateFieldBytes || total > LIMITS.maxPrivateTotalBytes)
        return fail('DRAFT_TOO_LARGE');
      fields[key] = v;
    }
  }

  const applied = applyMetadataPolicy(policyId, fields);
  if (protection === 'none' && Object.keys(applied.retained).length > 0) return fail('PROTECTION_REQUIRED');

  const draft: NormalizedDraftV1 = Object.freeze({
    chainId,
    token,
    tokenAmount,
    expiresAtMs: ms.value,
    expiresAtSeconds: seconds.value,
    metaAddress,
    metadataPolicyId: policyId,
    feePolicy,
    currency,
    protection,
    privateFields: applied.retained,
    removedPrivateFields: applied.removed,
  });
  return ok(draft);
}

/**
 * Splits a validated meta-address into its two compressed public keys (66 hex each).
 *
 * @param meta A meta-address already validated by {@link validateDraft}; no checking is done here.
 */
export function metaAddressKeys(meta: string): { spendPub: string; viewPub: string } {
  const hex = meta.slice('st:eth:0x'.length);
  return { spendPub: hex.slice(0, 66), viewPub: hex.slice(66, 132) };
}

/**
 * Builds the invoice-schema input for a fixed-token invoice with no fiat breakdown (version 1, no buffer policy).
 *
 * @param d Normalized draft.
 * @param nowMs Injected clock; the quote timestamp is its whole-second floor.
 * @param signerPublicKey Compressed invoice-authentication key (66 hex).
 * @security The fiat amount is always "0"; the quote source is the fixed seller marker, never a price feed.
 */
export function buildNewInvoice(d: NormalizedDraftV1, nowMs: number, signerPublicKey: string): NewInvoice {
  const memo = d.privateFields.memo;
  return {
    chainId: d.chainId,
    metaAddress: d.metaAddress,
    fiat: { currency: d.currency, minorUnits: '0' },
    token: d.token,
    amountPolicy: { mode: 'fixed_token', tokenAmount: d.tokenAmount },
    quote: {
      source: 'seller:fixed',
      timestamp: Math.floor(nowMs / 1000),
      expiresAt: d.expiresAtSeconds,
      maxSlippageBps: 0,
    },
    expiresAt: d.expiresAtSeconds,
    lineItems: [],
    tax: { rateBps: 0, minorUnits: '0' },
    feePolicy: d.feePolicy,
    ...(memo === undefined ? {} : { memo }),
    signer: signerPublicKey,
  };
}
