import { fail, type ExitTransport } from '@ghostpay/external-pools';
import { type Address, type Hex } from 'viem';
import { RelayOutcomeUnknownError, RelayerHttpError } from './errors.js';
import { normaliseBaseUrl, readBoundedText } from './http.js';
import type { ProofBundle } from './types.js';
import {
  MAX_UINT256,
  SNARK_SCALAR_FIELD,
  assertDenseArray,
  assertNonZeroAddress,
  assertSafePlainObject,
  parseCanonicalUint,
  parseSafeJson,
} from './validate.js';

const MAX_BODY = 64 * 1024;
const HEX = /^0x(?:[0-9a-fA-F]{2})*$/;
const FORBIDDEN_DETAIL_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const RELAYER_CODE = /^[A-Z0-9_]{1,64}$/;
const PENDING_HASH = /"hash"\s*:\s*"(0x[0-9a-fA-F]{64})"/;
const DETAILS_TIMEOUT_MS = 15_000;
/** The relayer answers `/request` only after the receipt (viem waits up to 180 s), so this must be longer than that. */
const REQUEST_TIMEOUT_MS = 240_000;

/**
 * `success:false` codes of the upstream relayer that mean no withdrawal happened: rejected before broadcasting, rejected
 * by the node, or mined and reverted. Every other answer, known or not, leaves the outcome open.
 */
const NOTHING_SENT: ReadonlySet<string> = new Set([
  'INVALID_INPUT', 'INVALID_DATA', 'INVALID_ABI', 'PROCESSOOOR_MISMATCH', 'FEE_RECEIVER_MISMATCH', 'FEE_MISMATCH', 'FEE_TOO_LOW',
  'FEE_TOO_HIGH', 'CONTEXT_MISMATCH', 'RELAYER_COMMITMENT_REJECTED', 'RELAY_REVERT_LIMIT', 'RELAY_GAS_TOO_HIGH',
  'INSUFFICIENT_WITHDRAWN_VALUE', 'MISMATCHING_WITHDRAWN_VALUE', 'ASSET_NOT_SUPPORTED', 'INVALID_CONFIG', 'FEE_BPS_OUT_OF_BOUNDS',
  'CHAIN_NOT_SUPPORTED', 'MAX_GAS_PRICE', 'INVALID_PROOF', 'RELAYER_OUT_OF_FUNDS', 'TRANSACTION_REVERTED',
]);

/** `GET /relayer/details` response (upstream `DetailsMarshall`). */
export interface RelayerDetails {
  readonly feeBPS: bigint;
  readonly feeReceiverAddress: Address;
  readonly chainId?: number;
  readonly assetAddress?: Address;
  readonly minWithdrawAmount?: bigint;
  readonly maxGasPrice?: bigint | null;
}

/** Signed fee commitment inside a quote (upstream `FeeCommitment`). */
export interface FeeCommitment {
  readonly expiration: number;
  readonly withdrawalData: Hex;
  readonly asset: Address;
  readonly signedRelayerCommitment: Hex;
  readonly extraGas: boolean;
  readonly amount: bigint;
}

/** `POST /relayer/quote` response (upstream `QuoteMarshall`). */
export interface RelayerQuote {
  readonly baseFeeBPS: bigint;
  readonly feeBPS: bigint;
  readonly gasPrice: bigint;
  readonly feeCommitment?: FeeCommitment;
}

/** `POST /relayer/request` response (upstream `RelayerResponse`). */
export interface RelayerResult {
  readonly success: boolean;
  readonly timestamp?: number;
  readonly requestId?: string;
  readonly txHash?: Hex;
  readonly txSwap?: Hex;
  readonly swapError?: string;
  readonly error?: string;
}

/** Body of `POST /relayer/request` (upstream `zRelayRequest`, strict). */
export interface RelayRequestBody {
  readonly chainId: number;
  readonly scope: bigint;
  readonly withdrawal: { readonly processooor: Address; readonly data: Hex };
  readonly proof: ProofBundle['proof'];
  readonly publicSignals: readonly string[];
  readonly feeCommitment?: FeeCommitment;
}

function drift(what: string): never {
  return fail('RELAYER_SCHEMA_DRIFT', `relayer response ${what}`);
}

function obj(v: unknown, what: string): Record<string, unknown> {
  return assertSafePlainObject(v, `relayer response ${what}`, 'RELAYER_SCHEMA_DRIFT');
}

function only(o: Record<string, unknown>, known: readonly string[], what: string): void {
  for (const k of Object.keys(o)) if (!known.includes(k)) drift(`${what} has unknown field ${k}`);
}

function uint(v: unknown, what: string, max: bigint = MAX_UINT256): bigint {
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v) || v < 0) return drift(`${what} is not an unsigned integer`);
    const b = BigInt(v);
    if (b > max) return drift(`${what} exceeds maximum`);
    return b;
  }
  return parseCanonicalUint(v, `relayer response ${what}`, 'RELAYER_SCHEMA_DRIFT', max);
}

function addr(v: unknown, what: string): Address {
  return assertNonZeroAddress(v, `relayer response ${what}`, 'RELAYER_SCHEMA_DRIFT');
}

function hex(v: unknown, what: string, nonEmpty = false): Hex {
  if (typeof v !== 'string' || v.length > MAX_BODY || !HEX.test(v) || (nonEmpty && v.length <= 2)) {
    return drift(`${what} is not hex`);
  }
  return v as Hex;
}

function assertSafeDetail(root: unknown): void {
  const stack: { val: unknown; depth: number }[] = [{ val: root, depth: 0 }];
  let nodes = 0;
  while (stack.length > 0) {
    const item = stack.pop()!;
    const v = item.val;
    if (v === null || typeof v === 'string' || typeof v === 'boolean') continue;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) drift('detail contains non-finite number');
      continue;
    }
    if (typeof v !== 'object') return drift('detail contains invalid value');
    nodes += 1;
    if (item.depth >= 16 || nodes > 1024) return drift('detail exceeds bounds');
    if (Array.isArray(v)) {
      const dense = assertDenseArray<unknown>(v, 'detail array', 'RELAYER_SCHEMA_DRIFT');
      for (const el of dense) stack.push({ val: el, depth: item.depth + 1 });
      continue;
    }
    const clean = assertSafePlainObject(v, 'detail', 'RELAYER_SCHEMA_DRIFT');
    for (const k of Object.keys(clean)) {
      if (FORBIDDEN_DETAIL_KEYS.has(k)) return drift(`detail contains forbidden key ${k}`);
      stack.push({ val: clean[k], depth: item.depth + 1 });
    }
  }
}

/**
 * Strict parser for `/relayer/details`.
 *
 * @throws ExternalPoolError RELAYER_SCHEMA_DRIFT on any shape difference, unknown top-level field included (EP-PP-8).
 */
export function parseDetails(raw: unknown): RelayerDetails {
  const o = obj(raw, 'details');
  only(o, ['feeBPS', 'feeReceiverAddress', 'chainId', 'assetAddress', 'minWithdrawAmount', 'maxGasPrice'], 'details');
  const out: { -readonly [K in keyof RelayerDetails]: RelayerDetails[K] } = {
    feeBPS: uint(o['feeBPS'], 'feeBPS', 10_000n),
    feeReceiverAddress: addr(o['feeReceiverAddress'], 'feeReceiverAddress'),
  };
  if (o['chainId'] !== undefined) {
    const cid = o['chainId'];
    if (typeof cid !== 'number' || !Number.isSafeInteger(cid) || cid < 1) return drift('chainId is not a positive integer');
    out.chainId = cid;
  }
  if (o['assetAddress'] !== undefined) out.assetAddress = addr(o['assetAddress'], 'assetAddress');
  if (o['minWithdrawAmount'] !== undefined) out.minWithdrawAmount = uint(o['minWithdrawAmount'], 'minWithdrawAmount');
  if (o['maxGasPrice'] !== undefined) out.maxGasPrice = o['maxGasPrice'] === null ? null : uint(o['maxGasPrice'], 'maxGasPrice');
  return out;
}

/** The latest time a `Date` can hold. */
const MAX_DATE_MS = 8_640_000_000_000_000;

function parseFeeCommitment(raw: unknown): FeeCommitment {
  const o = obj(raw, 'feeCommitment');
  only(o, ['expiration', 'withdrawalData', 'asset', 'signedRelayerCommitment', 'extraGas', 'amount'], 'feeCommitment');
  const exp = o['expiration'];
  // Milliseconds. A later one than the last `Date` passes every expiry check and throws where it is shown.
  if (typeof exp !== 'number' || !Number.isSafeInteger(exp) || exp < 0 || exp > MAX_DATE_MS) return drift('expiration is not a time');
  if (typeof o['extraGas'] !== 'boolean') return drift('extraGas is not a boolean');
  return {
    expiration: exp,
    withdrawalData: hex(o['withdrawalData'], 'withdrawalData', true),
    asset: addr(o['asset'], 'asset'),
    signedRelayerCommitment: hex(o['signedRelayerCommitment'], 'signedRelayerCommitment', true),
    extraGas: o['extraGas'],
    amount: uint(o['amount'], 'amount'),
  };
}

/**
 * Strict parser for `/relayer/quote`.
 *
 * @throws ExternalPoolError RELAYER_SCHEMA_DRIFT.
 */
export function parseQuote(raw: unknown): RelayerQuote {
  const o = obj(raw, 'quote');
  only(o, ['baseFeeBPS', 'feeBPS', 'gasPrice', 'feeCommitment', 'detail'], 'quote');
  if (o['detail'] !== undefined) {
    obj(o['detail'], 'detail');
    assertSafeDetail(o['detail']);
  }
  const q: RelayerQuote = {
    baseFeeBPS: uint(o['baseFeeBPS'], 'baseFeeBPS', 10_000n),
    feeBPS: uint(o['feeBPS'], 'feeBPS', 10_000n),
    gasPrice: uint(o['gasPrice'], 'gasPrice'),
  };
  return o['feeCommitment'] === undefined ? q : { ...q, feeCommitment: parseFeeCommitment(o['feeCommitment']) };
}

/**
 * Strict parser for `/relayer/request`.
 *
 * @throws ExternalPoolError RELAYER_SCHEMA_DRIFT.
 */
export function parseResult(raw: unknown): RelayerResult {
  const o = obj(raw, 'result');
  only(o, ['success', 'timestamp', 'requestId', 'txHash', 'txSwap', 'swapError', 'error'], 'result');
  if (typeof o['success'] !== 'boolean') return drift('success is not a boolean');
  const r: { -readonly [K in keyof RelayerResult]: RelayerResult[K] } = { success: o['success'] };
  if (o['timestamp'] !== undefined) {
    const ts = o['timestamp'];
    if (typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts < 0) return drift('timestamp is not a non-negative integer');
    r.timestamp = ts;
  }
  if (o['requestId'] !== undefined) {
    if (typeof o['requestId'] !== 'string' || o['requestId'].length > 100) return drift('requestId is not a short string');
    r.requestId = o['requestId'];
  }
  if (o['txHash'] !== undefined) {
    const h = hex(o['txHash'], 'txHash', true);
    if (h.length !== 66) return drift('txHash is not 32 bytes');
    r.txHash = h;
  }
  if (o['txSwap'] !== undefined) r.txSwap = hex(o['txSwap'], 'txSwap', true);
  for (const k of ['error', 'swapError'] as const) {
    const v = o[k];
    if (v === undefined) continue;
    if (typeof v !== 'string') return drift(`${k} is not a string`);
    r[k] = v.slice(0, 200);
  }
  return r;
}

/** Error body of a refused call, `{code, details}` or `{error: {code}}`; anything unexpected is simply omitted. */
async function httpError(res: Response): Promise<RelayerHttpError> {
  let code: string | undefined;
  let min: bigint | undefined;
  try {
    // The relayer writes JSON; anything else (a proxy page, an endless stream) is dropped unread.
    if (!(res.headers.get('content-type') ?? '').startsWith('application/json')) throw new Error('not JSON');
    const text = await readBoundedText(res, MAX_BODY, drift);
    const body = assertSafePlainObject(parseSafeJson(text, 'RELAYER_SCHEMA_DRIFT', 'not JSON'), 'error body');
    const inner = body['error'] === undefined ? body : assertSafePlainObject(body['error'], 'error');
    if (typeof inner['code'] === 'string' && RELAYER_CODE.test(inner['code'])) code = inner['code'];
    if (inner['details'] !== undefined) {
      const details = assertSafePlainObject(inner['details'], 'details');
      if (details['suggestedMinAmount'] !== undefined) min = uint(details['suggestedMinAmount'], 'suggestedMinAmount');
    }
  } catch {
    // The status alone is still a usable answer.
    await res.body?.cancel().catch(() => undefined);
  }
  return new RelayerHttpError(res.status, code, min);
}

/** A 4xx (except 408/409) is a refusal by definition; a 503 only when its relayer code is in NOTHING_SENT. */
function nothingWasSent(e: RelayerHttpError): boolean {
  if (e.status === 503) return e.relayerCode !== undefined && NOTHING_SENT.has(e.relayerCode);
  return e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 409;
}

/** Options for {@link RelayerClient}. */
export interface RelayerClientOptions {
  readonly transport: ExitTransport;
  readonly baseUrl: string;
  /** Base URLs from the pinned manifest (EP-GEN-3). */
  readonly allowed: readonly string[];
  /** Developer flag (EP-PP-9); default false. */
  readonly allowCustomRelayer?: boolean;
  /** Timeout of `/details` and `/quote`. Default 15 s. */
  readonly timeoutMs?: number;
  /** Timeout of `/request`. Default 240 s. */
  readonly requestTimeoutMs?: number;
}

/**
 * HTTP client for the Privacy Pools reference relayer API (`packages/relayer`, retrieved 2026-10-21).
 *
 * @security Contacts only manifest hosts (EP-PP-9), uses only the injected `fetch` (EP-GEN-2), caps response size,
 *   and parses every response with a strict schema (EP-PP-8). Error bodies are never echoed.
 */
export class RelayerClient {
  private readonly base: string;
  private readonly timeout: number;
  private readonly requestTimeout: number;

  /** @throws ExternalPoolError RELAYER_NOT_ALLOWED when the URL is not a manifest relayer and custom relayers are off. */
  public constructor(private readonly o: RelayerClientOptions) {
    const norm = (u: unknown): string => normaliseBaseUrl(u, 'relayer', 'RELAYER_NOT_ALLOWED');
    this.base = norm(o.baseUrl);
    if (o.allowCustomRelayer !== true) {
      const allowed = assertDenseArray<string>(o.allowed, 'allowed', 'RELAYER_NOT_ALLOWED').map(norm);
      if (!allowed.includes(this.base)) fail('RELAYER_NOT_ALLOWED', 'relayer is not in the pinned manifest');
    }
    const positive = (v: unknown, what: string): number =>
      typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : fail('INVALID_INPUT', `${what} must be a positive integer`);
    this.timeout = positive(o.timeoutMs ?? DETAILS_TIMEOUT_MS, 'timeoutMs');
    this.requestTimeout = positive(o.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, 'requestTimeoutMs');
  }

  private async send(path: string, init: { method: 'GET' | 'POST'; body?: string }, timeoutMs: number = this.timeout): Promise<unknown> {
    const res = await this.o.transport.fetch(`${this.base}${path}`, {
      method: init.method,
      headers: init.body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
      ...(init.body === undefined ? {} : { body: init.body }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw await httpError(res);
    const text = await readBoundedText(res, MAX_BODY, drift);
    return parseSafeJson(text, 'RELAYER_SCHEMA_DRIFT', 'relayer response is not JSON');
  }

  /** `GET /relayer/details?chainId&assetAddress`. */
  public async details(chainId: number, asset: Address): Promise<RelayerDetails> {
    if (!Number.isSafeInteger(chainId) || chainId < 1) return fail('INVALID_INPUT', 'chainId must be a positive integer');
    const cleanAsset = assertNonZeroAddress(asset, 'asset');
    return parseDetails(await this.send(`/relayer/details?chainId=${String(chainId)}&assetAddress=${cleanAsset}`, { method: 'GET' }));
  }

  /** `POST /relayer/quote` with a recipient, so the relayer returns a signed fee commitment. */
  public async quote(chainId: number, amount: bigint, asset: Address, recipient: Address): Promise<RelayerQuote> {
    if (!Number.isSafeInteger(chainId) || chainId < 1) return fail('INVALID_INPUT', 'chainId must be a positive integer');
    if (typeof amount !== 'bigint' || amount <= 0n || amount > MAX_UINT256) return fail('INVALID_INPUT', 'amount out of range');
    const cleanAsset = assertNonZeroAddress(asset, 'asset');
    const cleanRecipient = assertNonZeroAddress(recipient, 'recipient');
    const body = JSON.stringify({ chainId, amount: amount.toString(), asset: cleanAsset, recipient: cleanRecipient, extraGas: false });
    return parseQuote(await this.send('/relayer/quote', { method: 'POST', body }));
  }

  /**
   * `POST /relayer/request`.
   *
   * @returns The relayer's answer: a success with a hash, or a refusal that is known to have sent nothing.
   * @throws RelayerHttpError when the relayer refused over HTTP.
   * @throws RelayOutcomeUnknownError for every other failure: the proof left the device and may be used. Never retried.
   */
  public async request(b: RelayRequestBody): Promise<RelayerResult> {
    if (!Number.isSafeInteger(b.chainId) || b.chainId < 1) return fail('INVALID_INPUT', 'chainId must be a positive integer');
    if (typeof b.scope !== 'bigint' || b.scope < 0n || b.scope >= SNARK_SCALAR_FIELD) return fail('INVALID_INPUT', 'scope out of range');
    const processooor = assertNonZeroAddress(b.withdrawal.processooor, 'withdrawal.processooor');
    if (typeof b.withdrawal.data !== 'string' || !HEX.test(b.withdrawal.data) || b.withdrawal.data.length <= 2) {
      return fail('INVALID_INPUT', 'withdrawal.data must be non-empty hex');
    }
    const body = JSON.stringify({
      chainId: b.chainId,
      scope: b.scope.toString(),
      withdrawal: { processooor, data: b.withdrawal.data },
      proof: b.proof,
      publicSignals: b.publicSignals,
      ...(b.feeCommitment === undefined ? {} : { feeCommitment: { ...b.feeCommitment, amount: b.feeCommitment.amount.toString() } }),
    });
    let out: RelayerResult;
    try {
      out = parseResult(await this.send('/relayer/request', { method: 'POST', body }, this.requestTimeout));
    } catch (e) {
      if (e instanceof RelayerHttpError && nothingWasSent(e)) throw e;
      if (e instanceof RelayerHttpError) throw new RelayOutcomeUnknownError(`HTTP ${String(e.status)}`);
      const unreadable = (e as { code?: unknown }).code === 'RELAYER_SCHEMA_DRIFT';
      throw new RelayOutcomeUnknownError(unreadable ? 'unreadable relayer answer' : 'connection lost or timed out');
    }
    if (out.success) {
      if (out.txHash === undefined) throw new RelayOutcomeUnknownError('success without a transaction hash');
      return out;
    }
    const code = /::([A-Z0-9_]{1,64})\(/.exec(out.error ?? '')?.[1];
    if (code !== undefined && NOTHING_SENT.has(code)) return out;
    throw new RelayOutcomeUnknownError(code ?? 'unrecognised refusal', PENDING_HASH.exec(out.error ?? '')?.[1] as Hex | undefined);
  }
}
