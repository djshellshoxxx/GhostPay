/**
 * Opt-in WalletConnect v2 EIP-1193 provider adapter over an injected relay
 * transport (docs/remote/usability/specs/wallet-connect.md: WALLE-1..WALLE-4).
 *
 * Pure TypeScript with zero network or third-party SDK dependencies: the host
 * supplies the transport only after explicit opt-in and disclosure consent.
 */
import {
  err,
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
  emptyPending,
  MAX_SESSION_TTL_SEC,
  parseOrigin,
  parsePairingUri,
  redactPairingUri,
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

function rpcErr(code: number, message: string): RpcError {
  return { code, message };
}

function providerErr(error: RpcError): WcProviderError {
  return new WcProviderError(error.code, error.message);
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
 * - WALLE-3 / WALLE-4: enforces `relayGate(settings) === 'ok'` before calling `transport.connect`.
 * - WALLE-1: rejects non-allowlisted methods with `{ code: 4200 }` without contacting the transport.
 * - WALLE-2: validates every request/response against session chains, accounts, topic, origin,
 *   expiry, replay, 32-byte hashes, and canonical 65-byte low-s signatures.
 * - Session-only: keeps state in memory and wipes pairing URI/secret on `close()`.
 */
export async function createWcProvider(
  opts: WcProviderOptions,
): Promise<Result<WcEip1193Provider, RpcError>> {
  if (!isRecord(opts)) return err(rpcErr(RpcCodes.invalidParams, 'bad provider options'));

  const gate = relayGate(opts.settings);
  if (gate !== 'ok') {
    return err(rpcErr(RpcCodes.invalidParams, `relay-gate:${gate}`));
  }
  const relayUrl = opts.settings.relayUrl as string;
  const projectId = opts.settings.projectId as string;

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
    const connectWork = transport.connect({
      relayUrl,
      projectId,
      proposal: proposal.value,
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });
    if (opts.signal !== undefined) {
      const sig = opts.signal;
      connected = await new Promise<WcConnectResult>((resolve, reject) => {
        let settled = false;
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          reject(new WcProviderError(RpcCodes.userRejected, 'connection cancelled'));
        };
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
            reject(e instanceof Error ? e : new Error('transport connect failed'));
          },
        );
      });
    } else {
      connected = await connectWork;
    }
  } catch (e: unknown) {
    if (isRecord(e) && e['code'] === RpcCodes.userRejected) {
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
  let redactedUri = redactPairingUri(connected.uri);
  let activeChain = session.chains[0] as string;
  let pending: PendingTable = emptyPending;
  let nextReqId = 1;
  let closed = false;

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

  const provider: WcEip1193Provider = {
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
      const signal = args.signal;
      if (signal?.aborted) throw new WcProviderError(RpcCodes.userRejected, 'request cancelled');

      const now = safeNow();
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

      const sendWork = Promise.resolve().then(() =>
        transport.send({
          topic: session.topic,
          chain: outgoing.chain,
          request: outgoing,
          ...(signal !== undefined ? { signal } : {}),
        }),
      );
      const raced = await raceSend(sendWork, signal);

      if (raced.kind === 'closed') {
        removePendingId(id);
        void sendWork.then(() => undefined, () => undefined);
        throw new WcProviderError(RpcCodes.disconnected, 'session closed');
      }
      if (raced.kind === 'aborted') {
        removePendingId(id);
        void sendWork.then(() => undefined, () => undefined);
        throw new WcProviderError(RpcCodes.userRejected, 'request cancelled');
      }
      if (raced.kind === 'error') {
        removePendingId(id);
        throw new WcProviderError(RpcCodes.disconnected, 'transport send failed');
      }

      const envelope = raced.value;
      if (!isRecord(envelope)) {
        removePendingId(id);
        throw new WcProviderError(RpcCodes.invalidParams, 'malformed response');
      }

      const accepted = acceptResponse({
        session,
        topic: session.topic,
        response: envelope.response,
        pending,
        nowMs: safeNow(),
        ...(envelope.peerUrl !== undefined ? { peerUrl: envelope.peerUrl } : {}),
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

      if (outgoing.method === 'wallet_switchEthereumChain') {
        const firstParam = outgoing.params[0];
        if (isRecord(firstParam) && isHexQuantity(firstParam['chainId'])) {
          const targetHex = firstParam['chainId'].toLowerCase();
          activeChain = `eip155:${BigInt(targetHex)}`;
          emit('chainChanged', targetHex);
        }
      }
      return outcome.value;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      pairingUri = '';
      redactedUri = '';
      pending = emptyPending;
      for (const fn of [...closeListeners]) {
        fn();
      }
      closeListeners.clear();
      emit('disconnect', rpcErr(RpcCodes.disconnected, 'session closed'));
      for (const bucket of listeners.values()) {
        bucket.clear();
      }
      await safeDisconnect(transport, session.topic);
    },
  };

  return ok(provider);
}
