import type { Address, Hex } from 'viem';
import { getAddress } from 'viem';
import { assertPoolChain } from './chain.js';
import { PoolSdkError, fail } from './errors.js';
import { parseAddress, proofToWire, withdrawalToWire, type WithdrawProofCalldata } from './wire.js';
import type { Withdrawal } from './withdrawal.js';

/** `GET /v1/info` response. */
export interface RelayerInfo {
  readonly chainIds: readonly number[];
  readonly pools: readonly { readonly chainId: number; readonly pool: Address }[];
  readonly relayer: Address;
  readonly feeTo: Address;
  readonly maxFeeBps: number;
  readonly version: string;
}

/** `POST /v1/quote` response. */
/** Relayer-reported outcome of `/v1/relay` (submission evidence, not settlement). */
export interface RelayResult {
  readonly txHash: Hex;
  readonly status: 'confirmed' | 'pending';
}

export interface RelayerQuote {
  readonly relayer: Address;
  readonly feeTo: Address;
  readonly relayerFee: bigint;
  readonly deadline: bigint;
}

const MAX_RESPONSE_BYTES = 64 * 1024;

/** Minimal fetch type. */
export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    redirect: 'error';
    credentials: 'omit';
    referrerPolicy: 'no-referrer';
    cache: 'no-store';
  },
) => Promise<{
  status: number;
  redirected?: boolean;
  body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}>;

async function readBoundedText(
  res: { body?: ReadableStream<Uint8Array> | null; text(): Promise<string> },
  maxBytes: number,
): Promise<string> {
  const stream = res.body;
  if (stream !== undefined && stream !== null) {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          return fail('RELAYER_ERROR', 'relayer response too large');
        }
        chunks.push(value);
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
    return new TextDecoder().decode(merged);
  }
  const text = await res.text();
  if (text.length > maxBytes || new TextEncoder().encode(text).byteLength > maxBytes) {
    return fail('RELAYER_ERROR', 'relayer response too large');
  }
  return text;
}

function parseUrl(s: string): URL {
  try {
    return new URL(s);
  } catch {
    return fail('INVALID_INPUT', 'relayer url is not a URL');
  }
}

const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/;

/**
 * HTTP client for `packages/pool-relayer`.
 *
 * @security Sends only chain, pool, the withdrawal struct and the proof (public data). It never
 *   accepts or sends notes, seeds, nullifiers or secrets: the types do not allow them (SP-SDK-2).
 *   Plain `http` is accepted only for loopback hosts.
 */
export class PoolRelayerClient {
  private readonly base: string;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;

  public constructor(baseUrl: string, opts: { fetch?: FetchLike; timeoutMs?: number } = {}) {
    if (typeof opts !== 'object' || opts === null || Array.isArray(opts)) fail('INVALID_INPUT', 'invalid client options');
    const u = parseUrl(baseUrl);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOCAL.test(u.hostname))) fail('INVALID_INPUT', 'relayer url must be https (or http on loopback)');
    if (u.username !== '' || u.password !== '') fail('INVALID_INPUT', 'relayer url must not contain credentials');
    const timeoutMs = opts.timeoutMs ?? 30_000;
    if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
      fail('INVALID_INPUT', 'timeoutMs must be an integer between 1 and 300000');
    }
    this.base = u.origin;
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = timeoutMs;
  }

  private async call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      const init = {
        method,
        headers: { 'content-type': 'application/json' },
        signal: ctl.signal,
        redirect: 'error' as const,
        credentials: 'omit' as const,
        referrerPolicy: 'no-referrer' as const,
        cache: 'no-store' as const,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      };
      const res = await this.fetchFn(this.base + path, init);
      if (res.redirected === true) return fail('RELAYER_ERROR', 'relayer response was redirected');
      const text = await readBoundedText(res, MAX_RESPONSE_BYTES);
      let j: unknown;
      try {
        j = JSON.parse(text);
      } catch {
        return fail('RELAYER_ERROR', `relayer returned non-JSON (status ${String(res.status)})`);
      }
      if (res.status !== 200) {
        const e = typeof j === 'object' && j !== null ? (j as { error?: unknown }).error : undefined;
        const inner = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : e;
        const code = typeof inner === 'string' ? inner : 'error';
        return fail('RELAYER_ERROR', `relayer refused: ${code.slice(0, 64)}`);
      }
      if (typeof j !== 'object' || j === null || Array.isArray(j)) {
        return fail('RELAYER_ERROR', 'relayer returned non-object JSON');
      }
      return j;
    } catch (e) {
      if (e instanceof PoolSdkError) throw e;
      return fail('RELAYER_ERROR', 'relayer request failed');
    } finally {
      clearTimeout(t);
    }
  }

  /** Fetches relayer parameters. */
  public async info(): Promise<RelayerInfo> {
    const o = (await this.call('GET', '/v1/info')) as Record<string, unknown>;
    const pools = o['pools'];
    if (!Array.isArray(pools) || !Array.isArray(o['chainIds']) || typeof o['maxFeeBps'] !== 'number' || typeof o['version'] !== 'string') return fail('RELAYER_ERROR', 'bad /v1/info');
    const chainIds = Array.from(o['chainIds'] as unknown[], (c) => {
      if (typeof c !== 'number') return fail('RELAYER_ERROR', 'bad chain id');
      assertPoolChain(c);
      return c;
    });
    return {
      chainIds,
      pools: Array.from(pools as unknown[], (p) => {
        if (typeof p !== 'object' || p === null || Array.isArray(p)) return fail('RELAYER_ERROR', 'bad pool entry');
        const entry = p as Record<string, unknown>;
        if (typeof entry['chainId'] !== 'number') return fail('RELAYER_ERROR', 'bad pool entry');
        assertPoolChain(entry['chainId']);
        return { chainId: entry['chainId'], pool: parseAddress(entry['pool'], 'pool') };
      }),
      relayer: parseAddress(o['relayer'], 'relayer'),
      feeTo: parseAddress(o['feeTo'], 'feeTo'),
      maxFeeBps: o['maxFeeBps'],
      version: o['version'],
    };
  }

  /** Requests a fee quote. */
  public async quote(chainId: number, pool: Address, withdrawnValue: bigint): Promise<RelayerQuote> {
    assertPoolChain(chainId);
    const o = (await this.call('POST', '/v1/quote', { chainId, pool: getAddress(pool), withdrawnValue: withdrawnValue.toString() })) as Record<string, unknown>;
    if (typeof o['relayerFee'] !== 'string' || typeof o['deadline'] !== 'string' || !/^[0-9]{1,78}$/.test(o['relayerFee']) || !/^[0-9]{1,20}$/.test(o['deadline'])) return fail('RELAYER_ERROR', 'bad quote');
    return { relayer: parseAddress(o['relayer'], 'relayer'), feeTo: parseAddress(o['feeTo'], 'feeTo'), relayerFee: BigInt(o['relayerFee']), deadline: BigInt(o['deadline']) };
  }

  /**
   * Submits a withdrawal for relaying.
   *
   * @returns The transaction hash: submission evidence only, never settlement (GPZK-05). Prefer {@link relayWithStatus},
   * and treat the payment as settled only once `findSettledWithdrawal` finds the `Withdrawn` event.
   */
  public async relay(chainId: number, pool: Address, withdrawal: Withdrawal, proof: WithdrawProofCalldata): Promise<Hex> {
    return (await this.post(chainId, pool, withdrawal, proof)).txHash;
  }

  /**
   * Submits a withdrawal and keeps the relayer's own outcome: `confirmed` (it saw a successful receipt) or `pending`
   * (sent, no receipt before its timeout; it may still mine or fail). Neither is settlement evidence: check the chain
   * with `findSettledWithdrawal`.
   *
   * @throws PoolSdkError `RELAYER_ERROR` for a missing or unknown status (fail closed).
   */
  public async relayWithStatus(chainId: number, pool: Address, withdrawal: Withdrawal, proof: WithdrawProofCalldata): Promise<RelayResult> {
    const { txHash, status } = await this.post(chainId, pool, withdrawal, proof);
    if (status !== 'confirmed' && status !== 'pending') return fail('RELAYER_ERROR', 'bad relay status');
    return { txHash, status };
  }

  private async post(chainId: number, pool: Address, withdrawal: Withdrawal, proof: WithdrawProofCalldata): Promise<{ txHash: Hex; status: unknown }> {
    assertPoolChain(chainId);
    const o = (await this.call('POST', '/v1/relay', { chainId, pool: getAddress(pool), withdrawal: withdrawalToWire(withdrawal), proof: proofToWire(proof) })) as Record<string, unknown>;
    const h = o['txHash'];
    if (typeof h !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(h)) return fail('RELAYER_ERROR', 'bad txHash');
    return { txHash: h as Hex, status: o['status'] };
  }
}
