/**
 * Opt-in WalletConnect v2 EIP-1193 provider adapter over an injected relay
 * transport (docs/remote/usability/specs/wallet-connect.md: WALLE-1..WALLE-4).
 *
 * Pure TypeScript with zero network or third-party SDK dependencies: the host
 * supplies the transport only after explicit opt-in and disclosure consent.
 */
import {
  err,
  isAddress,
  isHexQuantity,
  isRecord,
  isSafeNonNegativeInt,
  isSafePositiveInt,
  ok,
  type Result,
} from './hex.js';
import {
  acceptResponse,
  buildProposal,
  buildRequest,
  DEFAULT_REQUEST_TTL_MS,
  MAX_SESSION_TTL_SEC,
  parseOrigin,
  parsePairingUri,
  relayGate,
  RpcCodes,
  settleSession,
  sweepExpired,
  type Namespace,
  type PendingRequest,
  type PendingTable,
  type RelaySettings,
  type RpcError,
  type Session,
} from './wcsession.js';

export type WcProviderEvent = 'chainChanged' | 'accountsChanged' | 'disconnect';

const ALLOWED_PROVIDER_EVENTS = new Set<WcProviderEvent>(['chainChanged', 'accountsChanged', 'disconnect']);
const MAX_LISTENERS_PER_EVENT = 32;

/** Validated wallet-initiated lifecycle events delivered by an injected transport. */
export type WcTransportInboundEvent =
  | { readonly type: 'accountsChanged'; readonly accounts: readonly string[] }
  | { readonly type: 'chainChanged'; readonly chainId: string }
  | { readonly type: 'disconnect' };

export interface WcConnectResult {
  readonly uri: string;
  readonly topic: string;
  readonly settled: unknown;
  readonly expirySec: unknown;
  readonly peerUrl?: unknown;
}

export interface WcSendResult {
  readonly response: unknown;
  readonly peerUrl?: unknown;
}

/** Injected relay/session transport; never called unless `relayGate(settings) === 'ok'`. */
export interface WcRelayTransport {
  connect(args: {
    readonly relayUrl: string;
    readonly projectId: string;
    readonly proposal: { readonly eip155: Namespace };
    readonly signal?: AbortSignal;
  }): Promise<WcConnectResult>;
  send(args: {
    readonly topic: string;
    readonly chain: string;
    readonly request: PendingRequest;
    readonly signal?: AbortSignal;
  }): Promise<WcSendResult>;
  disconnect(topic: string): Promise<void>;
  /** Optional inbound wallet lifecycle event subscription (unsubscribed on `close()`). */
  onEvent?: (listener: (event: WcTransportInboundEvent) => void) => (() => void) | void;
}

export interface WcProviderOptions {
  readonly settings: RelaySettings;
  readonly origin: string;
  readonly chainId: number;
  readonly transport: WcRelayTransport;
  readonly nowMs?: () => number;
  readonly requestTtlMs?: number;
  readonly signal?: AbortSignal;
}

/** EIP-1193-compatible WalletConnect session provider (session-only, memory-only). */
export interface WcEip1193Provider {
  request(args: {
    readonly method: string;
    readonly params?: readonly unknown[] | object;
    readonly signal?: AbortSignal;
  }): Promise<unknown>;
  on(event: WcProviderEvent, listener: (payload: unknown) => void): void;
  removeListener(event: WcProviderEvent, listener: (payload: unknown) => void): void;
  readonly uri: string;
  readonly redactedUri: string;
  readonly activeChain: string;
  readonly session: Session;
  readonly closed: boolean;
  pendingCount(): number;
  sweepExpired(): readonly number[];
  close(): Promise<void>;
}

/** EIP-1193 Error subclass carrying a numeric JSON-RPC / WalletConnect error code. */
export class WcProviderError extends Error implements RpcError {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = 'WcProviderError';
    this.code = code;
  }
}

const noop = (): void => undefined;

function isValidAbortSignal(sig: unknown): sig is AbortSignal {
  return (
    isRecord(sig) &&
    typeof sig['aborted'] === 'boolean' &&
    typeof sig['addEventListener'] === 'function' &&
    typeof sig['removeEventListener'] === 'function'
  );
}

function rpcErr(code: number, message: string): RpcError {
  return { code, message };
}

function providerErr(error: RpcError): WcProviderError {
  return new WcProviderError(error.code, error.message);
}

function isUserRejectedError(e: unknown): boolean {
  if (!isRecord(e)) return false;
  try {
    return e['code'] === RpcCodes.userRejected;
  } catch {
    return false;
  }
}

type SendRace<T> =
  | { readonly kind: 'value'; readonly value: T }
  | { readonly kind: 'error'; readonly error: unknown }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'closed' };

async function safeDisconnect(transport: WcRelayTransport, topic: unknown): Promise<void> {
  if (typeof topic !== 'string' || topic.length === 0) return;
  try {
    await transport.disconnect(topic);
  } catch {
    // Best-effort cleanup on failed or closed sessions.
  }
}

/**
 * Establish a validated opt-in WalletConnect v2 EIP-1193 provider session.
 *
 * @security
 * - WALLE-3 / WALLE-4: snapshots settings once and enforces `relayGate(settings) === 'ok'`
 *   before calling `transport.connect`.
 * - WALLE-1: rejects non-allowlisted methods with `{ code: 4200 }` without contacting the transport.
 * - WALLE-2: enforces strict per-request response-ID binding, snapshots/freezes params, and validates
 *   every response against session chains, accounts, topic, origin, expiry, replay, 32-byte hashes,
 *   and canonical 65-byte low-s signatures.
 * - Session-only: keeps state in memory and performs best-effort reference clearing of pairing URI on `close()`.
 */
export async function createWcProvider(
  opts: WcProviderOptions,
): Promise<Result<WcEip1193Provider, RpcError>> {
  if (!isRecord(opts) || !isRecord(opts.settings))
    return err(rpcErr(RpcCodes.invalidParams, 'bad provider options'));

  // Snapshot settings fields once to avoid getter TOCTOU between relayGate and connect.
  const settingsSnapshot: RelaySettings = {
    optedIn: opts.settings.optedIn,
    disclosureAcked: opts.settings.disclosureAcked,
    relayUrl: opts.settings.relayUrl,
    projectId: opts.settings.projectId,
  };
  const gate = relayGate(settingsSnapshot);
  if (gate !== 'ok') {
    return err(rpcErr(RpcCodes.invalidParams, `relay-gate:${gate}`));
  }
  const relayUrl = settingsSnapshot.relayUrl as string;
  const projectId = settingsSnapshot.projectId as string;

  if (parseOrigin(opts.origin, { allowInsecureLocalhost: true }) !== opts.origin) {
    return err(rpcErr(RpcCodes.invalidParams, 'bad origin'));
  }
  const proposal = buildProposal(opts.chainId);
  if (!proposal.ok) {
    return err(rpcErr(RpcCodes.wcUnsupportedChains, proposal.error));
  }
  if (
    !isRecord(opts.transport) ||
    typeof opts.transport.connect !== 'function' ||
    typeof opts.transport.send !== 'function' ||
    typeof opts.transport.disconnect !== 'function'
  ) {
    return err(rpcErr(RpcCodes.invalidParams, 'bad transport'));
  }
  const requestTtlMs = opts.requestTtlMs ?? DEFAULT_REQUEST_TTL_MS;
  if (!isSafePositiveInt(requestTtlMs) || requestTtlMs > MAX_SESSION_TTL_SEC * 1000) {
    return err(rpcErr(RpcCodes.invalidParams, 'bad ttl'));
  }
  const nowFn = opts.nowMs ?? (() => Date.now());
  if (typeof nowFn !== 'function') {
    return err(rpcErr(RpcCodes.invalidParams, 'bad clock'));
  }
  if (opts.signal !== undefined && !isValidAbortSignal(opts.signal)) {
    return err(rpcErr(RpcCodes.invalidParams, 'bad signal'));
  }
  if (opts.signal?.aborted) {
    return err(rpcErr(RpcCodes.userRejected, 'connection cancelled'));
  }

  const transport = opts.transport;
  const origin = opts.origin;
  const safeNow = (): number => {
    try {
      return nowFn();
    } catch {
      return NaN;
    }
  };

  let connected: WcConnectResult;
  try {
    const connectWork = Promise.resolve(
      transport.connect({
        relayUrl,
        projectId,
        proposal: proposal.value,
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      }),
    );
    if (opts.signal !== undefined) {
      const sig = opts.signal;
      connected = await new Promise<WcConnectResult>((resolve, reject) => {
        let settled = false;
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          reject(new WcProviderError(RpcCodes.userRejected, 'connection cancelled'));
        };
        if (sig.aborted) {
          onAbort();
          void connectWork.then(
            (val) => safeDisconnect(transport, isRecord(val) ? val.topic : undefined),
            noop,
          );
          return;
        }
        sig.addEventListener('abort', onAbort, { once: true });
        connectWork.then(
          (val) => {
            sig.removeEventListener('abort', onAbort);
            if (settled) {
              void safeDisconnect(transport, isRecord(val) ? val.topic : undefined);
              return;
            }
            settled = true;
            resolve(val);
          },
          (e: unknown) => {
            sig.removeEventListener('abort', onAbort);
            if (settled) return;
            settled = true;
            if (isUserRejectedError(e)) {
              reject(new WcProviderError(RpcCodes.userRejected, 'connection cancelled'));
              return;
            }
            reject(e instanceof Error ? e : new Error('transport connect failed'));
          },
        );
      });
    } else {
      connected = await connectWork;
    }
  } catch (e: unknown) {
    if (isUserRejectedError(e)) {
      return err(rpcErr(RpcCodes.userRejected, 'connection cancelled'));
    }
    return err(rpcErr(RpcCodes.disconnected, 'relay connection failed'));
  }

  if (!isRecord(connected)) {
    return err(rpcErr(RpcCodes.invalidParams, 'malformed connect result'));
  }
  const parsedUri = parsePairingUri(connected.uri);
  if (!parsedUri.ok) {
    await safeDisconnect(transport, connected.topic);
    return err(rpcErr(RpcCodes.invalidParams, parsedUri.error));
  }
  const connectNowMs = safeNow();
  if (!isSafeNonNegativeInt(connectNowMs)) {
    await safeDisconnect(transport, connected.topic);
    return err(rpcErr(RpcCodes.invalidParams, 'bad clock'));
  }
  const settled = settleSession({
    topic: connected.topic,
    origin,
    requested: proposal.value,
    settled: connected.settled,
    ...(connected.peerUrl !== undefined ? { peerUrl: connected.peerUrl } : {}),
    nowSec: Math.floor(connectNowMs / 1000),
    expirySec: connected.expirySec,
  });
  if (!settled.ok) {
    await safeDisconnect(transport, connected.topic);
    return settled;
  }

  const session = settled.value;
  let pairingUri = connected.uri;
  // Build canonical redacted URI from parsed components rather than raw untrusted string.
  let redactedUri =
    `wc:${parsedUri.value.topic}@2?relay-protocol=${parsedUri.value.relayProtocol}&symKey=REDACTED` +
    (parsedUri.value.expiryTimestamp !== null ? `&expiryTimestamp=${parsedUri.value.expiryTimestamp}` : '');
  let activeChain = session.chains[0] as string;
  let pending: PendingTable = new Map<number, PendingRequest>();
  let nextReqId = 1;
  let closed = false;
  let closePromise: Promise<void> | null = null;
  let unsubscribeInbound: (() => void) | undefined;

  const closeListeners = new Set<() => void>();
  const listeners = new Map<WcProviderEvent, Set<(payload: unknown) => void>>([
    ['chainChanged', new Set()],
    ['accountsChanged', new Set()],
    ['disconnect', new Set()],
  ]);

  function emit(event: WcProviderEvent, payload: unknown): void {
    const bucket = listeners.get(event);
    if (bucket === undefined) return;
    for (const fn of [...bucket]) {
      try {
        fn(payload);
      } catch {
        // Isolate listener exceptions so provider state stays consistent.
      }
    }
  }

  function removePendingId(id: number): void {
    if (!pending.has(id)) return;
    const next = new Map(pending);
    next.delete(id);
    pending = next;
  }

  function raceSend(
    work: Promise<WcSendResult>,
    signal: AbortSignal | undefined,
  ): Promise<SendRace<WcSendResult>> {
    if (closed) return Promise.resolve({ kind: 'closed' });
    if (signal?.aborted) return Promise.resolve({ kind: 'aborted' });

    return new Promise<SendRace<WcSendResult>>((resolve) => {
      let settledRace = false;
      const finish = (outcome: SendRace<WcSendResult>): void => {
        if (settledRace) return;
        settledRace = true;
        closeListeners.delete(onClose);
        if (signal !== undefined) signal.removeEventListener('abort', onAbort);
        resolve(outcome);
      };
      const onAbort = (): void => finish({ kind: 'aborted' });
      const onClose = (): void => finish({ kind: 'closed' });

      closeListeners.add(onClose);
      if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true });

      work.then(
        (value) => finish({ kind: 'value', value }),
        (error: unknown) => finish({ kind: 'error', error }),
      );
    });
  }

  function closeSession(): Promise<void> {
    if (closePromise !== null) return closePromise;
    closed = true;
    pairingUri = '';
    redactedUri = '';
    pending = new Map<number, PendingRequest>();
    let resolveClose!: () => void;
    // Assign closePromise BEFORE invoking teardown hooks or disconnect listeners to block re-entrancy.
    closePromise = new Promise<void>((resolve) => {
      resolveClose = resolve;
    });
    if (unsubscribeInbound !== undefined) {
      try {
        unsubscribeInbound();
      } catch {
        // Best-effort unsubscribe.
      }
      unsubscribeInbound = undefined;
    }
    for (const fn of [...closeListeners]) {
      fn();
    }
    closeListeners.clear();
    emit('disconnect', rpcErr(RpcCodes.disconnected, 'session closed'));
    for (const bucket of listeners.values()) {
      bucket.clear();
    }
    void safeDisconnect(transport, session.topic).then(resolveClose);
    return closePromise;
  }

  if (typeof transport.onEvent === 'function') {
    try {
      const unsub = transport.onEvent((event) => {
        if (closed || !isRecord(event)) return;
        if (event.type === 'disconnect') {
          void closeSession();
          return;
        }
        if (event.type === 'chainChanged' && isHexQuantity(event.chainId)) {
          const hex = event.chainId.toLowerCase();
          const caip = `eip155:${BigInt(hex)}`;
          if (session.chains.includes(caip)) {
            activeChain = caip;
            emit('chainChanged', hex);
          }
          return;
        }
        if (event.type === 'accountsChanged' && Array.isArray(event.accounts) && event.accounts.length <= 128) {
          const allowed = new Set(
            session.accounts
              .filter((a) => a.startsWith(activeChain + ':'))
              .map((a) => a.slice(activeChain.length + 1)),
          );
          const valid: string[] = [];
          const seen = new Set<string>();
          for (const a of event.accounts) {
            if (isAddress(a)) {
              const low = a.toLowerCase();
              if (allowed.has(low) && !seen.has(low)) {
                seen.add(low);
                valid.push(low);
              }
            }
          }
          if (valid.length > 0) emit('accountsChanged', valid);
        }
      });
      if (typeof unsub === 'function') {
        if (closed) {
          try {
            unsub();
          } catch {
            // Best-effort unsubscribe when disconnect fired synchronously during registration.
          }
        } else {
          unsubscribeInbound = unsub;
        }
      }
    } catch {
      // Optional event subscription failure does not corrupt established session.
    }
  }

  const provider: WcEip1193Provider = Object.freeze({
    get uri(): string {
      return closed ? '' : pairingUri;
    },
    get redactedUri(): string {
      return closed ? '' : redactedUri;
    },
    get activeChain(): string {
      return activeChain;
    },
    get session(): Session {
      return session;
    },
    get closed(): boolean {
      return closed;
    },
    pendingCount(): number {
      return pending.size;
    },
    sweepExpired(): readonly number[] {
      const swept = sweepExpired(pending, safeNow());
      pending = swept.pending;
      return swept.expired;
    },
    on(event: WcProviderEvent, listener: (payload: unknown) => void): void {
      if (closed || !ALLOWED_PROVIDER_EVENTS.has(event) || typeof listener !== 'function') return;
      const bucket = listeners.get(event);
      if (bucket === undefined || bucket.size >= MAX_LISTENERS_PER_EVENT) return;
      bucket.add(listener);
    },
    removeListener(event: WcProviderEvent, listener: (payload: unknown) => void): void {
      if (!ALLOWED_PROVIDER_EVENTS.has(event)) return;
      listeners.get(event)?.delete(listener);
    },
    async request(args: {
      readonly method: string;
      readonly params?: readonly unknown[] | object;
      readonly signal?: AbortSignal;
    }): Promise<unknown> {
      if (closed) throw new WcProviderError(RpcCodes.disconnected, 'session closed');
      if (!isRecord(args)) throw new WcProviderError(RpcCodes.invalidParams, 'malformed request');
      const rawSignal = args.signal;
      if (rawSignal !== undefined && !isValidAbortSignal(rawSignal)) {
        throw new WcProviderError(RpcCodes.invalidParams, 'bad signal');
      }
      const signal = rawSignal;
      if (signal?.aborted) throw new WcProviderError(RpcCodes.userRejected, 'request cancelled');

      // Validate clock BEFORE sweeping so a transient NaN clock never wipes healthy in-flight requests.
      const now = safeNow();
      if (!isSafeNonNegativeInt(now)) {
        throw new WcProviderError(RpcCodes.invalidParams, 'bad request clock');
      }
      const swept = sweepExpired(pending, now);
      pending = swept.pending;

      const id = nextReqId;
      if (!Number.isSafeInteger(id) || id <= 0) {
        throw new WcProviderError(RpcCodes.disconnected, 'request id space exhausted');
      }
      const built = buildRequest({
        session,
        origin,
        chain: activeChain,
        method: args.method,
        params: args.params,
        id,
        nowMs: now,
        pending,
        ttlMs: requestTtlMs,
      });
      if (!built.ok) throw providerErr(built.error);

      nextReqId += 1;
      pending = built.value.pending;
      const outgoing = built.value.request;

      // Capture validated switch-chain target up front from frozen outgoing params.
      let switchTargetHex: string | null = null;
      let switchTargetChain: string | null = null;
      if (outgoing.method === 'wallet_switchEthereumChain') {
        const firstParam = outgoing.params[0];
        if (isRecord(firstParam) && isHexQuantity(firstParam['chainId'])) {
          switchTargetHex = firstParam['chainId'].toLowerCase();
          switchTargetChain = `eip155:${BigInt(switchTargetHex)}`;
        }
      }

      const sendWork = Promise.resolve().then(() =>
        transport.send({
          topic: session.topic,
          chain: outgoing.chain,
          request: outgoing,
          ...(signal !== undefined ? { signal } : {}),
        }),
      );
      const raced = await raceSend(sendWork, signal);

      if (raced.kind === 'closed' || closed) {
        removePendingId(id);
        void sendWork.then(noop, noop);
        throw new WcProviderError(RpcCodes.disconnected, 'session closed');
      }
      if (raced.kind === 'aborted') {
        removePendingId(id);
        void sendWork.then(noop, noop);
        throw new WcProviderError(RpcCodes.userRejected, 'request cancelled');
      }
      if (raced.kind === 'error') {
        removePendingId(id);
        if (isUserRejectedError(raced.error)) {
          throw new WcProviderError(RpcCodes.userRejected, 'request rejected');
        }
        throw new WcProviderError(RpcCodes.disconnected, 'transport send failed');
      }

      const envelope = raced.value;
      if (!isRecord(envelope)) {
        removePendingId(id);
        throw new WcProviderError(RpcCodes.invalidParams, 'malformed response');
      }
      // Enforce strict per-request ID binding BEFORE touching shared pending table (blocks SEC-01/BUG-01).
      let respObj: unknown;
      let respId: unknown;
      let peerUrl: unknown;
      try {
        respObj = envelope.response;
        respId = isRecord(respObj) ? respObj['id'] : undefined;
        peerUrl = envelope.peerUrl;
      } catch {
        removePendingId(id);
        throw new WcProviderError(RpcCodes.invalidParams, 'malformed response');
      }
      if (!isRecord(respObj) || respId !== id) {
        removePendingId(id);
        throw new WcProviderError(RpcCodes.invalidParams, 'response id mismatch');
      }

      const responseNow = safeNow();
      if (!pending.has(id)) {
        if (!isSafeNonNegativeInt(responseNow) || responseNow >= outgoing.expiresAtMs) {
          throw new WcProviderError(RpcCodes.invalidParams, 'request expired');
        }
        throw new WcProviderError(RpcCodes.invalidParams, 'no such pending request');
      }

      const accepted = acceptResponse({
        session,
        topic: session.topic,
        response: respObj,
        pending,
        nowMs: responseNow,
        expectedId: id,
        ...(peerUrl !== undefined ? { peerUrl } : {}),
      });
      if (!accepted.ok) {
        removePendingId(id);
        throw providerErr(accepted.error);
      }

      pending = accepted.value.pending;
      const { outcome } = accepted.value;
      if (outcome.kind === 'expired') {
        throw new WcProviderError(RpcCodes.invalidParams, 'request expired');
      }
      if (outcome.kind === 'rejected') {
        throw providerErr(outcome.error);
      }
      if (outcome.id !== id || outcome.method !== outgoing.method) {
        throw new WcProviderError(RpcCodes.invalidParams, 'response id mismatch');
      }

      if (
        outgoing.method === 'wallet_switchEthereumChain' &&
        switchTargetHex !== null &&
        switchTargetChain !== null &&
        session.chains.includes(switchTargetChain)
      ) {
        activeChain = switchTargetChain;
        emit('chainChanged', switchTargetHex);
      }
      return outcome.value;
    },
    close(): Promise<void> {
      return closeSession();
    },
  });

  return ok(provider);
}
