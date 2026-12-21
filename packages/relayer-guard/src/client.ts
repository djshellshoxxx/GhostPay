import { cidrContains, parseCidr, parseIp, readParsedIp, type Cidr, type ParsedIp } from './ip.js';
import { GuardError, requireConfig } from './errors.js';

const TRUSTED_PROXIES = new WeakSet<TrustedProxies>();
const MAX_FORWARDED_VALUES = 4096;
const MAX_HEADER_SCAN_CHARS = 65_536;
const MAX_SEGMENT_CHARS = 4096;

function ownProp(obj: object, key: string): unknown {
  return Object.hasOwn(obj, key) ? (obj as Readonly<Record<string, unknown>>)[key] : undefined;
}

/** Set of trusted reverse-proxy networks (operator configuration). */
export class TrustedProxies {
  private readonly blocks: readonly Cidr[];

  /**
   * @param cidrs Proxy addresses or CIDR blocks, e.g. `["127.0.0.1", "10.0.0.0/8", "::1"]`. Empty =
   *   no proxy is trusted, so forwarding headers are always ignored.
   * @throws GuardError INVALID_ADDRESS for a malformed entry (fail at startup, not per request).
   */
  public constructor(cidrs: readonly string[]) {
    const parsed: Cidr[] = [];
    try {
      requireConfig(Array.isArray(cidrs), 'cidrs must be an array');
      const len = cidrs.length;
      requireConfig(
        Number.isInteger(len) && len >= 0 && len <= MAX_FORWARDED_VALUES,
        'cidrs length out of range',
      );
      for (let i = 0; i < len; i++) {
        if (!Object.hasOwn(cidrs, i)) {
          throw new GuardError('INVALID_ADDRESS', 'invalid CIDR block');
        }
        parsed.push(parseCidr(cidrs[i] as string));
      }
    } catch (e) {
      if (e instanceof GuardError) throw e;
      throw new GuardError('INVALID_CONFIG', 'cidrs must be an array of CIDR strings');
    }
    this.blocks = parsed;
    TRUSTED_PROXIES.add(this);
  }

  /** @returns Whether `ip` is a trusted proxy. */
  public has(ip: ParsedIp): boolean {
    const safeIp = readParsedIp(ip);
    if (safeIp === null) return false;
    return this.blocks.some((b) => cidrContains(b, safeIp));
  }
}

/** How {@link resolveClientIp} chose the address. */
export type ClientSource = 'socket' | 'forwarded';

/** Result of {@link resolveClientIp}. */
export interface ResolvedClient {
  readonly ip: ParsedIp;
  readonly source: ClientSource;
}

/** Inputs to {@link resolveClientIp}. */
export interface ResolveInput {
  /** `req.socket.remoteAddress` (may be undefined after the socket closed). */
  readonly peer: string | undefined;
  /** Every `X-Forwarded-For` header value in order (Node gives a joined string or an array). */
  readonly forwardedFor: string | readonly string[] | undefined;
  readonly trusted: TrustedProxies;
  /** Most entries examined from the right, default 16; bounds work on hostile headers. */
  readonly maxEntries?: number;
}

function readForwardedValues(raw: unknown): readonly string[] | null {
  if (raw === undefined) return [];
  if (typeof raw === 'string') return [raw];
  try {
    if (!Array.isArray(raw)) return null;
    const len = raw.length;
    if (!Number.isInteger(len) || len < 0 || len > MAX_FORWARDED_VALUES) return null;
    const out: string[] = [];
    for (let i = 0; i < len; i++) {
      if (!Object.hasOwn(raw, i)) return null;
      const v: unknown = raw[i];
      if (typeof v !== 'string') return null;
      out.push(v);
    }
    return out;
  } catch {
    return null;
  }
}

function isTrustedProxies(value: unknown): value is TrustedProxies {
  try {
    return TRUSTED_PROXIES.has(value as TrustedProxies) && value instanceof TrustedProxies;
  } catch {
    return false;
  }
}

/**
 * Picks the client address for security decisions (rate limits, abuse budgets).
 *
 * Algorithm (trusted-proxy-list method, MDN "X-Forwarded-For", retrieved 2026-10-21): if the socket
 * peer is not a trusted proxy, the header is ignored and the peer is the client. Otherwise the
 * header list is walked from the rightmost entry, skipping trusted proxies; the first untrusted entry
 * is the client. If every examined entry is trusted, the leftmost examined entry is used. An
 * entry that is not a valid IP literal, met before an untrusted one, makes the chain unusable and the
 * function returns `null`.
 *
 * @returns The client, or `null` when the peer is missing/unparseable or the trusted chain is broken.
 * @security Fixes S3-07: a client that reaches the listener directly cannot choose its bucket with a
 *   forged header, and a wrong hop count cannot collapse everyone into the proxy's bucket. Callers
 *   must reject (HTTP 400) on `null` rather than fall back to a shared bucket.
 */
export function resolveClientIp(input: ResolveInput): ResolvedClient | null {
  let maxRaw: unknown;
  let peerRaw: unknown;
  let trustedRaw: unknown;
  let forwardedRaw: unknown;
  try {
    requireConfig(
      typeof input === 'object' && input !== null && !Array.isArray(input) && !ArrayBuffer.isView(input),
      'input must be an object',
    );
    maxRaw = ownProp(input, 'maxEntries');
    peerRaw = ownProp(input, 'peer');
    trustedRaw = ownProp(input, 'trusted');
    forwardedRaw = ownProp(input, 'forwardedFor');
  } catch (e) {
    if (e instanceof GuardError) throw e;
    throw new GuardError('INVALID_CONFIG', 'invalid resolve input');
  }
  const maxRawChecked = maxRaw === undefined ? 16 : maxRaw;
  requireConfig(
    typeof maxRawChecked === 'number' && Number.isInteger(maxRawChecked) && maxRawChecked >= 1 && maxRawChecked <= 256,
    'maxEntries must be 1..256',
  );
  const max = maxRawChecked as number;
  requireConfig(isTrustedProxies(trustedRaw), 'trusted must be a TrustedProxies instance');
  const trusted = trustedRaw as TrustedProxies;

  if (typeof peerRaw !== 'string') return null;
  const peer = parseIp(peerRaw);
  if (peer === null) return null;
  if (!trusted.has(peer)) return { ip: peer, source: 'socket' };

  const values = readForwardedValues(forwardedRaw);
  if (values === null) return null;
  if (values.length === 0) return { ip: peer, source: 'socket' };

  let examinedCount = 0;
  let scannedChars = 0;
  let last: ParsedIp | null = null;
  for (let vi = values.length - 1; vi >= 0 && examinedCount < max; vi--) {
    const str = values[vi] as string;
    let end = str.length;
    while (end > 0 && examinedCount < max) {
      const comma = str.lastIndexOf(',', end - 1);
      const start = comma + 1;
      const segLen = end - start;
      scannedChars += segLen + (comma >= 0 ? 1 : 0);
      if (scannedChars > MAX_HEADER_SCAN_CHARS || segLen > MAX_SEGMENT_CHARS) return null;
      const entry = str.slice(start, end).trim();
      if (entry.length > 0) {
        const ip = parseIp(entry);
        if (ip === null) return null;
        examinedCount++;
        if (!trusted.has(ip)) return { ip, source: 'forwarded' };
        last = ip;
      }
      end = comma;
    }
  }
  return last === null ? { ip: peer, source: 'socket' } : { ip: last, source: 'forwarded' };
}
