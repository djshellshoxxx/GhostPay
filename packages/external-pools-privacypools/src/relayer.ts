import { fail, type ExitTransport } from '@ghostpay/external-pools';
import { type Address, type Hex } from 'viem';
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

function parseFeeCommitment(raw: unknown): FeeCommitment {
  const o = obj(raw, 'feeCommitment');
  only(o, ['expiration', 'withdrawalData', 'asset', 'signedRelayerCommitment', 'extraGas', 'amount'], 'feeCommitment');
  const exp = o['expiration'];
  if (typeof exp !== 'number' || !Number.isSafeInteger(exp) || exp < 0) return drift('expiration is not a non-negative integer');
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
  only(o, ['success', 'timestamp', 'requestId', 'txHash', 'txSwap', 'error'], 'result');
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
  if (o['error'] !== undefined) {
    if (typeof o['error'] !== 'string') return drift('error is not a string');
    r.error = o['error'].slice(0, 200);
  }
  return r;
}

/** Options for {@link RelayerClient}. */
export interface RelayerClientOptions {
  readonly transport: ExitTransport;
  readonly baseUrl: string;
  /** Base URLs from the pinned manifest (EP-GEN-3). */
  readonly allowed: readonly string[];
  /** Developer flag (EP-PP-9); default false. */
  readonly allowCustomRelayer?: boolean;
  readonly timeoutMs?: number;
}

function stripTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === 0x2f) end -= 1;
  return end === path.length ? path : path.slice(0, end);
}

function normUrl(u: string): string {
  if (typeof u !== 'string') return fail('RELAYER_NOT_ALLOWED', 'relayer URL is not a URL');
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return fail('RELAYER_NOT_ALLOWED', 'relayer URL is not a URL');
  }
  if (url.hostname === '' || url.hostname.endsWith('.')) {
    return fail('RELAYER_NOT_ALLOWED', 'relayer URL hostname is invalid');
  }
  const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    return fail('RELAYER_NOT_ALLOWED', 'relayer URL must use https (http only for localhost)');
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    return fail('RELAYER_NOT_ALLOWED', 'relayer URL has credentials, query or fragment');
  }
  return `${url.origin}${stripTrailingSlashes(url.pathname)}`;
}

async function readBoundedText(res: Response): Promise<string> {
  if (res.body !== null && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const step = await reader.read();
        if (step.done) break;
        const val = step.value;
        total += val.byteLength;
        if (total > MAX_BODY) {
          await reader.cancel().catch(() => undefined);
          return drift('is too large');
        }
        chunks.push(val);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(merged);
    } catch {
      return drift('is not JSON');
    }
  }
  const text = await res.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY) return drift('is too large');
  return text;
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

  /** @throws ExternalPoolError RELAYER_NOT_ALLOWED when the URL is not a manifest relayer and custom relayers are off. */
  public constructor(private readonly o: RelayerClientOptions) {
    this.base = normUrl(o.baseUrl);
    if (o.allowCustomRelayer !== true) {
      const allowed = assertDenseArray<string>(o.allowed, 'allowed', 'RELAYER_NOT_ALLOWED').map(normUrl);
      if (!allowed.includes(this.base)) fail('RELAYER_NOT_ALLOWED', 'relayer is not in the pinned manifest');
    }
    const timeout = o.timeoutMs ?? 15_000;
    if (typeof timeout !== 'number' || !Number.isSafeInteger(timeout) || timeout <= 0) {
      fail('INVALID_INPUT', 'timeoutMs must be a positive integer');
    }
    this.timeout = timeout;
  }

  private async send(path: string, init: { method: 'GET' | 'POST'; body?: string }): Promise<unknown> {
    const res = await this.o.transport.fetch(`${this.base}${path}`, {
      method: init.method,
      headers: init.body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
      ...(init.body === undefined ? {} : { body: init.body }),
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeout),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return fail('RELAYER_REJECTED', `relayer answered HTTP ${String(res.status)}`);
    }
    const text = await readBoundedText(res);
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

  /** `POST /relayer/request`. */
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
    return parseResult(await this.send('/relayer/request', { method: 'POST', body }));
  }
}
