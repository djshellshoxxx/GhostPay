/**
 * Hardware signer request/response model: typed sign requests, the text a
 * user must compare on the device, timeouts and an error taxonomy.
 * No USB / BLE / transport code. Phase 2 (exporting stealth keys) is NOT here.
 *
 * UNVERIFIED: device status codes and message strings below are from memory of
 * common vendor behaviour and were never tested against a real device.
 */
import {
  cloneFrozenObjectGraph,
  err,
  formatUnits,
  isAddress,
  isHexData,
  isRecord,
  isSafeNonNegativeInt,
  isSafePositiveInt,
  ok,
  parseSafePositiveChainId,
  parseStrictUint256,
  sanitizeDisplayText,
  validateSignature,
  type Result,
} from './hex.js';

/** Signer boundary: only signatures cross it (HWSIG-2). */
export interface Signer {
  readonly address: string;
  signTransaction(req: TxSignRequest): Promise<string>;
  signTypedData(req: TypedDataSignRequest): Promise<string>;
}

export interface TxSignRequest {
  readonly kind: 'transaction';
  readonly chainId: number;
  readonly to: string;
  readonly value: bigint;
  readonly data: string;
  readonly nonce: number;
  readonly gasLimit: bigint;
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
}

export interface TypedDataSignRequest {
  readonly kind: 'typedData';
  readonly chainId: number;
  /** EIP-712 JSON (string or parsed object). */
  readonly typedData: unknown;
}

export type SignRequest = TxSignRequest | TypedDataSignRequest;

const U64 = 0xffff_ffff_ffff_ffffn;
const U256 = (1n << 256n) - 1n;
const MAX_DATA_BYTES = 128 * 1024;
const MAX_DATA_HEX_CHARS = 2 + MAX_DATA_BYTES * 2;
const MAX_TYPED_BYTES = 64 * 1024;
const MAX_ERROR_MSG_CHARS = 2048;
const MAX_ERROR_CODE_CHARS = 64;
const MAX_TYPED_FIELD_DISPLAY = 200;

const RESERVED_TYPED_LABELS = new Set([
  'Network chain id',
  'App / contract',
  'Verifying contract',
  'Message type',
]);

function readOwnDataProp(obj: Record<string, unknown>, key: string): Result<unknown> {
  try {
    if (!Object.hasOwn(obj, key)) return err(`missing ${key}`);
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (desc === undefined || 'get' in desc || 'set' in desc) return err(`accessor ${key}`);
    return ok(desc.value);
  } catch {
    return err(`hostile ${key}`);
  }
}

/** Validate and snapshot a transaction request into a frozen immutable copy (blocks TOCTOU mutation). */
export function validateTxRequest(r: TxSignRequest): Result<TxSignRequest> {
  if (!isRecord(r)) return err('bad tx request');
  const kindR = readOwnDataProp(r, 'kind');
  const chainR = readOwnDataProp(r, 'chainId');
  const toR = readOwnDataProp(r, 'to');
  const valueR = readOwnDataProp(r, 'value');
  const dataR = readOwnDataProp(r, 'data');
  const nonceR = readOwnDataProp(r, 'nonce');
  const gasR = readOwnDataProp(r, 'gasLimit');
  const maxFeeR = readOwnDataProp(r, 'maxFeePerGas');
  const maxPrioR = readOwnDataProp(r, 'maxPriorityFeePerGas');
  if (
    !kindR.ok ||
    !chainR.ok ||
    !toR.ok ||
    !valueR.ok ||
    !dataR.ok ||
    !nonceR.ok ||
    !gasR.ok ||
    !maxFeeR.ok ||
    !maxPrioR.ok
  ) {
    return err('bad tx request');
  }
  const kind = kindR.value;
  const chainId = chainR.value;
  const to = toR.value;
  const value = valueR.value;
  const data = dataR.value;
  const nonce = nonceR.value;
  const gasLimit = gasR.value;
  const maxFeePerGas = maxFeeR.value;
  const maxPriorityFeePerGas = maxPrioR.value;

  if (kind !== 'transaction') return err('bad tx request');
  if (!isSafePositiveInt(chainId)) return err('bad chainId');
  if (!isAddress(to)) return err('bad to');
  if (typeof data !== 'string' || data.length > MAX_DATA_HEX_CHARS || !isHexData(data)) return err('bad data');
  if (typeof value !== 'bigint' || value < 0n || value > U256) return err('bad value');
  if (!isSafeNonNegativeInt(nonce)) return err('bad nonce');
  if (typeof gasLimit !== 'bigint' || gasLimit <= 0n || gasLimit > U64) return err('bad gasLimit');
  if (typeof maxFeePerGas !== 'bigint' || maxFeePerGas < 0n || maxFeePerGas > U256) return err('bad maxFeePerGas');
  if (
    typeof maxPriorityFeePerGas !== 'bigint' ||
    maxPriorityFeePerGas < 0n ||
    maxPriorityFeePerGas > maxFeePerGas
  )
    return err('priority fee exceeds max fee');

  return ok(
    Object.freeze({
      kind: 'transaction',
      chainId,
      to,
      value,
      data,
      nonce,
      gasLimit,
      maxFeePerGas,
      maxPriorityFeePerGas,
    }),
  );
}

interface ParsedTyped {
  readonly chainId: number;
  readonly domain: Record<string, unknown>;
  readonly primaryType: string;
  readonly types: Record<string, unknown>;
  readonly message: Record<string, unknown>;
  readonly frozenTypedData: Record<string, unknown>;
}

function validateEip712FieldList(arr: unknown): boolean {
  if (!Array.isArray(arr) || arr.length > 128) return false;
  for (const item of arr) {
    if (!isRecord(item)) return false;
    if (typeof item['name'] !== 'string' || item['name'].length === 0 || item['name'].length > 128) return false;
    if (typeof item['type'] !== 'string' || item['type'].length === 0 || item['type'].length > 128) return false;
  }
  return true;
}

/**
 * Parse, validate, and deep-freeze EIP-712 JSON; domain.chainId must equal request.chainId,
 * and if `types.EIP712Domain` is present it must declare `chainId` (and `verifyingContract`
 * whenever `domain.verifyingContract` is supplied).
 */
export function parseTypedData(r: TypedDataSignRequest): Result<ParsedTyped> {
  if (!isRecord(r)) return err('bad typed data request');
  const kindR = readOwnDataProp(r, 'kind');
  const chainR = readOwnDataProp(r, 'chainId');
  const tdR = readOwnDataProp(r, 'typedData');
  if (!kindR.ok || !chainR.ok || !tdR.ok || kindR.value !== 'typedData') return err('bad typed data request');
  const chainId = chainR.value;
  if (!isSafePositiveInt(chainId)) return err('bad chainId');

  let v: unknown = tdR.value;
  if (typeof v === 'string') {
    if (v.length > MAX_TYPED_BYTES) return err('typed data too large');
    try {
      v = JSON.parse(v);
    } catch {
      return err('typed data is not JSON');
    }
  }
  const cloned = cloneFrozenObjectGraph(v, 16, 2048, MAX_TYPED_BYTES);
  if (!cloned.ok) return err('typed data structure invalid');
  const root = cloned.value;
  if (!isRecord(root)) return err('typed data must be an object');
  const { domain, primaryType, types, message } = root;
  if (!isRecord(domain) || !isRecord(types) || !isRecord(message)) return err('missing domain/types/message');
  if (
    typeof primaryType !== 'string' ||
    primaryType.length === 0 ||
    primaryType.length > 128 ||
    !Object.hasOwn(types, primaryType)
  )
    return err('primaryType not in types');
  if (!validateEip712FieldList(types[primaryType])) return err('primaryType definition invalid');
  const vc = domain['verifyingContract'];
  if (vc !== undefined && !isAddress(vc)) return err('bad verifyingContract');

  // If EIP712Domain type is explicitly specified, it MUST bind chainId (and verifyingContract if present).
  if (Object.hasOwn(types, 'EIP712Domain')) {
    const domFields = types['EIP712Domain'];
    if (!validateEip712FieldList(domFields)) return err('bad EIP712Domain type');
    const fieldNames = new Set((domFields as readonly Record<string, unknown>[]).map((f) => f['name']));
    if (!fieldNames.has('chainId')) return err('EIP712Domain must declare chainId');
    if (vc !== undefined && !fieldNames.has('verifyingContract')) {
      return err('EIP712Domain must declare verifyingContract');
    }
  }

  const n = parseSafePositiveChainId(domain['chainId']);
  if (n !== chainId) return err('chain-mismatch');
  return ok({ chainId, domain, primaryType, types, message, frozenTypedData: root });
}

export type DisplayWarning =
  | 'blind-signing'
  | 'unlimited-approval'
  | 'contract-creation'
  | 'unknown-contract-call'
  | 'nested-structure'
  | 'value-with-data';

export interface DisplayLine {
  readonly label: string;
  readonly value: string;
}

/** What GhostPay shows, and what the user must match against the device screen. */
export interface SigningDisplay {
  readonly title: string;
  readonly lines: readonly DisplayLine[];
  readonly warnings: readonly DisplayWarning[];
  /** True if the device will probably show an opaque hash only. */
  readonly blind: boolean;
  /** Plain text: lines joined, for copy / screen readers. */
  readonly text: string;
}

const SEL_TRANSFER = '0xa9059cbb';
const SEL_APPROVE = '0x095ea7b3';
const UNLIMITED = 1n << 255n;

function word(data: string, i: number): string {
  return data.slice(10 + i * 64, 10 + (i + 1) * 64);
}

function decodeAddrAmount(data: string): { addr: string; amount: bigint } | null {
  if (data.length !== 10 + 128) return null;
  const a = word(data, 0);
  if (!/^0{24}/.test(a)) return null;
  return { addr: '0x' + a.slice(24), amount: BigInt('0x' + word(data, 1)) };
}

function finish(title: string, lines: DisplayLine[], warnings: DisplayWarning[]): SigningDisplay {
  const frozenLines = Object.freeze(lines.map((l) => Object.freeze({ ...l })));
  const frozenWarnings = Object.freeze([...warnings]);
  const blind = frozenWarnings.includes('blind-signing');
  return Object.freeze({
    title,
    lines: frozenLines,
    warnings: frozenWarnings,
    blind,
    text: frozenLines.map((l) => `${l.label}: ${l.value}`).join('\n'),
  });
}

/**
 * Build the review text for a transaction. Decodes ERC-20 transfer/approve
 * calldata so the user can compare recipient and amount on the device; any
 * other calldata is flagged as blind signing.
 *
 * @security Addresses are printed in full, never truncated: truncation is how
 * address-poisoning works. Lowercase hex is shown; the device may show an
 * EIP-55 checksummed form, compare case-insensitively. Display symbols are
 * sanitized against newline and BiDi spoofing.
 */
export function describeTx(
  r: TxSignRequest,
  opts: { nativeSymbol?: string; tokenDecimals?: number; tokenSymbol?: string } = {},
): Result<SigningDisplay> {
  if (!isRecord(opts)) return err('bad display options');
  const v = validateTxRequest(r);
  if (!v.ok) return v;
  const tx = v.value;
  const tokenDecimals = opts.tokenDecimals;
  if (
    tokenDecimals !== undefined &&
    (!Number.isInteger(tokenDecimals) || tokenDecimals < 0 || tokenDecimals > 77)
  ) {
    return err('bad tokenDecimals');
  }
  const sym = sanitizeDisplayText(opts.nativeSymbol, 24).trim() || 'ETH';
  const data = tx.data.toLowerCase();
  const warnings: DisplayWarning[] = [];
  const lines: DisplayLine[] = [
    { label: 'Network chain id', value: String(tx.chainId) },
    { label: 'To', value: tx.to.toLowerCase() },
    { label: 'Amount', value: `${formatUnits(tx.value, 18)} ${sym}` },
  ];
  if (data !== '0x') {
    const sel = data.slice(0, 10);
    const dec = sel === SEL_TRANSFER || sel === SEL_APPROVE ? decodeAddrAmount(data) : null;
    if (dec !== null) {
      const tsym = sanitizeDisplayText(opts.tokenSymbol, 24).trim() || 'tokens';
      const amt =
        tokenDecimals !== undefined
          ? `${formatUnits(dec.amount, tokenDecimals)} ${tsym}`
          : `${dec.amount.toString()} (base units)`;
      if (sel === SEL_TRANSFER) {
        lines.push(
          { label: 'Action', value: 'Token transfer' },
          { label: 'Token recipient', value: dec.addr },
          { label: 'Token amount', value: amt },
        );
      } else {
        lines.push(
          { label: 'Action', value: 'Token approval' },
          { label: 'Spender', value: dec.addr },
          { label: 'Allowance', value: amt },
        );
        if (dec.amount >= UNLIMITED) warnings.push('unlimited-approval');
      }
    } else {
      warnings.push('blind-signing', 'unknown-contract-call');
      lines.push(
        { label: 'Calldata selector', value: sel },
        { label: 'Calldata bytes', value: String((data.length - 2) / 2) },
      );
    }
    if (tx.value > 0n) warnings.push('value-with-data');
  }
  lines.push(
    { label: 'Max fee per gas (wei)', value: tx.maxFeePerGas.toString() },
    { label: 'Gas limit', value: tx.gasLimit.toString() },
    { label: 'Nonce', value: String(tx.nonce) },
  );
  return ok(finish('Confirm transaction on your device', lines, warnings));
}

function scalar(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean') return String(v);
  return null;
}

/**
 * Build the review text for EIP-712 data. Permit gets a dedicated layout;
 * other primary types list top-level scalar fields and flag nesting.
 * All displayed text is sanitized against newline/BiDi spoofing, header-label
 * collisions are disambiguated, and truncated values flag `blind-signing`.
 */
export function describeTypedData(r: TypedDataSignRequest): Result<SigningDisplay> {
  const p = parseTypedData(r);
  if (!p.ok) return p;
  const { chainId, domain, primaryType, message } = p.value;
  const warnings: DisplayWarning[] = [];
  const rawName = scalar(domain['name']);
  const appName = rawName === null ? '(unnamed)' : sanitizeDisplayText(rawName, 120).trim() || '(unnamed)';
  const rawContract = scalar(domain['verifyingContract']);
  const contractValue = rawContract === null ? '(none)' : rawContract.toLowerCase();
  const safePrimaryType = sanitizeDisplayText(primaryType, 120).trim() || '(unknown)';
  const lines: DisplayLine[] = [
    { label: 'Network chain id', value: String(chainId) },
    { label: 'App / contract', value: appName },
    { label: 'Verifying contract', value: contractValue },
    { label: 'Message type', value: safePrimaryType },
  ];
  for (const [k, raw] of Object.entries(message)) {
    const cleanedKey = sanitizeDisplayText(k, 120).trim() || '(field)';
    const safeKey = RESERVED_TYPED_LABELS.has(cleanedKey) ? `Field: ${cleanedKey}` : cleanedKey;
    const s = scalar(raw);
    if (s === null) {
      warnings.push('nested-structure');
      lines.push({ label: safeKey, value: '(nested data, see device)' });
      continue;
    }
    let cleanVal: string;
    if (/^0x[0-9a-fA-F]{40}$/.test(s)) {
      cleanVal = s.toLowerCase();
    } else {
      const fullClean = sanitizeDisplayText(s, MAX_TYPED_FIELD_DISPLAY + 1);
      const paddedObfuscation = s.length > 4096;
      if (Array.from(fullClean).length > MAX_TYPED_FIELD_DISPLAY) {
        cleanVal = Array.from(fullClean).slice(0, MAX_TYPED_FIELD_DISPLAY - 1).join('') + '…';
        warnings.push('blind-signing');
      } else {
        cleanVal = fullClean;
        if (paddedObfuscation) warnings.push('blind-signing');
      }
    }
    lines.push({ label: safeKey, value: cleanVal });
    if (primaryType === 'Permit' && k === 'value') {
      const parsedVal = parseStrictUint256(raw);
      if (parsedVal === null) {
        // Non-canonical, float/scientific, padded, or unparseable Permit value fails closed.
        warnings.push('unlimited-approval', 'blind-signing');
      } else if (parsedVal >= UNLIMITED) {
        warnings.push('unlimited-approval');
      }
    }
    if (primaryType === 'Permit' && k === 'allowed' && raw !== false) {
      warnings.push('unlimited-approval');
    }
  }
  if (primaryType !== 'Permit' && warnings.includes('nested-structure')) warnings.push('blind-signing');
  return ok(finish('Confirm signature on your device', lines, [...new Set(warnings)]));
}

/** Describe any request. */
export function describeRequest(
  r: SignRequest,
  opts?: Parameters<typeof describeTx>[1],
): Result<SigningDisplay> {
  if (!isRecord(r)) return err('bad sign request');
  const kindR = readOwnDataProp(r, 'kind');
  if (!kindR.ok) return err('bad sign request');
  return kindR.value === 'transaction'
    ? describeTx(r as TxSignRequest, opts)
    : describeTypedData(r as TypedDataSignRequest);
}

/** Short user-facing explanation of why a kind of signature is risky. */
export function describeSigningRisk(kind: DisplayWarning): string {
  switch (kind) {
    case 'blind-signing':
      return 'Your device may show only a hash. Check the details here, and enable blind signing only if you trust this app.';
    case 'unlimited-approval':
      return 'This lets the spender move any amount of this token later.';
    case 'contract-creation':
      return 'This deploys a new contract.';
    case 'unknown-contract-call':
      return 'This calls a contract method GhostPay cannot read.';
    case 'nested-structure':
      return 'Part of this message is nested; check it on the device.';
    case 'value-with-data':
      return 'This sends funds and also calls a contract.';
  }
}

/** Error taxonomy. */
export type HwErrorCode =
  | 'user-rejected'
  | 'device-locked'
  | 'app-not-open'
  | 'blind-signing-disabled'
  | 'device-disconnected'
  | 'timeout'
  | 'unsupported-method'
  | 'chain-mismatch'
  | 'wrong-account'
  | 'malformed-signature'
  | 'unknown';

export interface HwError {
  readonly code: HwErrorCode;
  readonly retryable: boolean;
  readonly message: string;
}

const HW_ERRORS: Record<HwErrorCode, HwError> = Object.freeze({
  'user-rejected': Object.freeze({
    code: 'user-rejected',
    retryable: true,
    message: 'You declined on the device. Nothing was signed.',
  }),
  'device-locked': Object.freeze({
    code: 'device-locked',
    retryable: true,
    message: 'Unlock the device, then try again.',
  }),
  'app-not-open': Object.freeze({
    code: 'app-not-open',
    retryable: true,
    message: 'Open the Ethereum app on the device, then try again.',
  }),
  'blind-signing-disabled': Object.freeze({
    code: 'blind-signing-disabled',
    retryable: true,
    message: 'The device needs blind signing enabled for this request.',
  }),
  'device-disconnected': Object.freeze({
    code: 'device-disconnected',
    retryable: true,
    message: 'The device disconnected. Reconnect and try again.',
  }),
  timeout: Object.freeze({
    code: 'timeout',
    retryable: true,
    message: 'No answer from the device in time. Nothing was signed.',
  }),
  'unsupported-method': Object.freeze({
    code: 'unsupported-method',
    retryable: false,
    message: 'This wallet does not support this kind of signature.',
  }),
  'chain-mismatch': Object.freeze({
    code: 'chain-mismatch',
    retryable: false,
    message: 'The wallet is on a different network than this request.',
  }),
  'wrong-account': Object.freeze({
    code: 'wrong-account',
    retryable: false,
    message: 'The signature came from a different account than expected.',
  }),
  'malformed-signature': Object.freeze({
    code: 'malformed-signature',
    retryable: false,
    message: 'The wallet returned an invalid signature. It was discarded.',
  }),
  unknown: Object.freeze({
    code: 'unknown',
    retryable: false,
    message: 'The wallet reported an error GhostPay does not recognise.',
  }),
});

/** Look up a taxonomy entry. */
export const hwError = (code: HwErrorCode): HwError => HW_ERRORS[code];

/** Preserve the same-line app-message match without backtracking over wallet text. */
function isAppNotOpenMessage(message: string): boolean {
  if (message.includes('open the')) return true;
  return message.split(/[\n\r\u2028\u2029]/).some((line) => {
    const app = line.indexOf('app');
    return app !== -1 && (line.indexOf('not', app + 3) !== -1 || line.indexOf('closed', app + 3) !== -1);
  });
}

/**
 * Map a raw wallet/transport error ({code, message}) to the taxonomy.
 * Recognizes structured {@link HwErrorCode} codes first so internal `HwSignerError`
 * instances are never downgraded to `'unknown'`.
 * Codes: EIP-1193 4001 rejected, 4200 unsupported, 4900/4901 disconnected;
 * Ledger-style status words as hex strings. UNVERIFIED against devices.
 */
export function classifyHwError(raw: unknown): HwError {
  let rawCode: unknown;
  let rawMessage: unknown;
  if (isRecord(raw)) {
    try {
      rawCode = raw['code'];
    } catch {
      rawCode = undefined;
    }
    try {
      rawMessage = raw['message'];
    } catch {
      rawMessage = undefined;
    }
  }
  const code =
    typeof rawCode === 'number' || typeof rawCode === 'string'
      ? String(rawCode).slice(0, MAX_ERROR_CODE_CHARS).toLowerCase()
      : '';
  if (code !== '' && Object.hasOwn(HW_ERRORS, code)) {
    return HW_ERRORS[code as HwErrorCode];
  }
  const msg =
    typeof rawMessage === 'string' ? rawMessage.slice(0, MAX_ERROR_MSG_CHARS).toLowerCase() : '';
  if (code === '4001' || code === '5000' || code === '0x6985' || /reject|denied|declin|cancel/.test(msg))
    return HW_ERRORS['user-rejected'];
  if (code === '0x5515' || /locked/.test(msg)) return HW_ERRORS['device-locked'];
  if (code === '0x6a80' || /blind/.test(msg)) return HW_ERRORS['blind-signing-disabled'];
  if (code === '0x6e00' || code === '0x6d00' || code === '0x6511' || isAppNotOpenMessage(msg))
    return HW_ERRORS['app-not-open'];
  if (code === '4900' || code === '4901' || /disconnect|no device|not connected/.test(msg))
    return HW_ERRORS['device-disconnected'];
  if (code === '4200' || code === '-32601' || /not supported|unsupported/.test(msg))
    return HW_ERRORS['unsupported-method'];
  if (/timeout|timed out/.test(msg)) return HW_ERRORS['timeout'];
  return HW_ERRORS['unknown'];
}

export type SignStatus = 'awaiting-device' | 'signed' | 'failed' | 'expired';

/** Immutable sign session. */
export interface SignSession {
  readonly id: string;
  readonly request: SignRequest;
  readonly display: SigningDisplay;
  readonly createdAtMs: number;
  readonly deadlineMs: number;
  readonly status: SignStatus;
  readonly signature?: string;
  readonly error?: HwError;
  /** A signature arrived after the session ended and was discarded. */
  readonly lateSignatureDiscarded?: boolean;
}

export const MIN_TIMEOUT_MS = 10_000;
export const MAX_TIMEOUT_MS = 600_000;
export const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Start a session. The request is snapshotted & frozen and the display is built
 * (and validated) up front, so a user can never be asked to sign something that
 * was not reviewed or mutated after review (HWSIG-4).
 */
export function createSignSession(input: {
  id: string;
  request: SignRequest;
  nowMs: number;
  timeoutMs?: number;
  displayOpts?: Parameters<typeof describeTx>[1];
}): Result<SignSession> {
  if (!isRecord(input)) return err('bad session input');
  const t = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(t) || t < MIN_TIMEOUT_MS || t > MAX_TIMEOUT_MS)
    return err('timeout out of range');
  if (typeof input.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(input.id)) return err('bad id');
  if (!isSafeNonNegativeInt(input.nowMs) || !Number.isSafeInteger(input.nowMs + t)) return err('bad clock');
  if (!isRecord(input.request)) return err('bad sign request');

  const kindR = readOwnDataProp(input.request, 'kind');
  if (!kindR.ok) return err('bad sign request');

  let frozenRequest: SignRequest;
  let displayRes: Result<SigningDisplay>;
  if (kindR.value === 'transaction') {
    const v = validateTxRequest(input.request as TxSignRequest);
    if (!v.ok) return v;
    frozenRequest = v.value;
    displayRes = describeTx(frozenRequest, input.displayOpts);
  } else {
    const p = parseTypedData(input.request as TypedDataSignRequest);
    if (!p.ok) return p;
    frozenRequest = Object.freeze({
      kind: 'typedData' as const,
      chainId: p.value.chainId,
      typedData: p.value.frozenTypedData,
    });
    displayRes = describeTypedData(frozenRequest);
  }
  if (!displayRes.ok) return displayRes;
  return ok(
    Object.freeze({
      id: input.id,
      request: frozenRequest,
      display: displayRes.value,
      createdAtMs: input.nowMs,
      deadlineMs: input.nowMs + t,
      status: 'awaiting-device',
    }),
  );
}

export type SignEvent =
  | { readonly type: 'signature'; readonly signature: unknown; readonly from?: string }
  | { readonly type: 'error'; readonly raw: unknown }
  | { readonly type: 'tick' };

/**
 * Advance a session. Terminal states are sticky. A signature arriving after
 * the deadline (or under a corrupted/rolled-back clock) is discarded, so a
 * user who walked away cannot be surprised by a stale approval being used.
 *
 * @security The signature is shape-checked (65 bytes, low-s) and, whenever
 * `expectedAddress` is supplied, `ev.from` must be a matching 20-byte address.
 */
export function advance(s: SignSession, ev: SignEvent, nowMs: number, expectedAddress?: string): SignSession {
  if (s.status !== 'awaiting-device') {
    return ev.type === 'signature' && !s.lateSignatureDiscarded && s.status !== 'signed'
      ? Object.freeze({ ...s, lateSignatureDiscarded: true })
      : s;
  }
  const expired = !isSafeNonNegativeInt(nowMs) || nowMs < s.createdAtMs || nowMs >= s.deadlineMs;
  if (expired) {
    return Object.freeze({
      ...s,
      status: 'expired',
      error: HW_ERRORS['timeout'],
      ...(ev.type === 'signature' ? { lateSignatureDiscarded: true } : {}),
    });
  }
  if (ev.type === 'tick') return s;
  if (ev.type === 'error') return Object.freeze({ ...s, status: 'failed', error: classifyHwError(ev.raw) });
  const v = validateSignature(ev.signature);
  if (!v.ok) return Object.freeze({ ...s, status: 'failed', error: HW_ERRORS['malformed-signature'] });
  if (expectedAddress !== undefined) {
    if (
      !isAddress(expectedAddress) ||
      !isAddress(ev.from) ||
      ev.from.toLowerCase() !== expectedAddress.toLowerCase()
    ) {
      return Object.freeze({ ...s, status: 'failed', error: HW_ERRORS['wrong-account'] });
    }
  }
  return Object.freeze({ ...s, status: 'signed', signature: v.value });
}
