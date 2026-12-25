/** Stable error codes thrown by this package. */
export type NetTransportErrorCode =
  | 'PROXY_LOCAL_DNS'
  | 'PROXY_CONNECT'
  | 'PROXY_AUTH'
  | 'SOCKS_REPLY'
  | 'HTTP_PROXY'
  | 'ONION_URL'
  | 'URL_REJECTED'
  | 'OHTTP_KEYCONFIG'
  | 'OHTTP_FRAMING'
  | 'OHTTP_DECAP'
  | 'PROFILE_SELFTEST'
  | 'UNSUPPORTED_ENV'
  | 'INVALID_CONFIG'
  | 'NETWORK_NOT_ALLOWED';

/**
 * Error carrying a stable {@link NetTransportErrorCode}.
 *
 * @security Messages are fixed strings. They never contain URLs, hostnames, `.onion` addresses,
 * proxy credentials, purpose/session ids or request data (NP-T-6, PO-RPC-6). Do not add caller data.
 */
export class NetTransportError extends Error {
  /** Machine-readable code. */
  public readonly code: NetTransportErrorCode;

  /**
   * Raw SOCKS5 reply byte (REP, 0x01..0xFF) the proxy returned to a CONNECT, set only on a
   * `SOCKS_REPLY` error for a non-zero reply. Absent for handshake violations (wrong version, bad
   * framing) and for every other code. It is a single byte chosen by the proxy, never caller data.
   */
  public readonly socksReply?: number;

  /**
   * @param code Stable code.
   * @param message Fixed text (no caller data).
   * @param socksReply Raw SOCKS5 CONNECT reply byte for `SOCKS_REPLY` errors.
   */
  public constructor(code: NetTransportErrorCode, message: string, socksReply?: number) {
    super(message);
    this.name = 'NetTransportError';
    this.code = code;
    if (socksReply !== undefined) this.socksReply = socksReply;
  }
}

/** @internal Throws INVALID_CONFIG unless `ok`. */
export function requireConfig(ok: boolean, message: string): void {
  if (!ok) throw new NetTransportError('INVALID_CONFIG', message);
}
