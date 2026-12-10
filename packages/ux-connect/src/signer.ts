/**
 * Reviewed signer orchestration and closure-isolated in-memory signer boundary
 * (docs/remote/usability/specs/hw-signer.md: HWSIG-1, HWSIG-2, HWSIG-4).
 *
 * Pure TypeScript with zero external dependencies: cryptographic signing
 * primitives are injected by the caller so no third-party network or vendor
 * SDK surface enters `@ghostpay/ux-connect`.
 */
import {
  err,
  isAddress,
  isRecord,
  isValidSecp256k1PrivateKey,
  ok,
  validateSignature,
  type Result,
} from './hex.js';
import {
  advance,
  classifyHwError,
  createSignSession,
  DEFAULT_TIMEOUT_MS,
  hwError,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  parseTypedData,
  validateTxRequest,
  type describeTx,
  type HwError,
  type Signer,
  type SigningDisplay,
  type SignRequest,
  type SignSession,
  type TxSignRequest,
  type TypedDataSignRequest,
} from './hwsigner.js';

/** Error subclass carrying a structured {@link HwError} taxonomy payload. */
export class HwSignerError extends Error implements HwError {
  readonly code: HwError['code'];
  readonly retryable: boolean;

  constructor(detail: HwError) {
    super(detail.message);
    this.name = 'HwSignerError';
    this.code = detail.code;
    this.retryable = detail.retryable;
  }
}

/** Signer with explicit lifecycle revocation and best-effort key zeroization. */
export interface ManagedSigner extends Signer {
  isDestroyed(): boolean;
  destroy(): void;
}

export interface InMemorySignerOptions {
  readonly address: string;
  readonly privateKey: Uint8Array;
  readonly signTransactionWithKey: (req: TxSignRequest, key: Uint8Array) => Promise<string> | string;
  readonly signTypedDataWithKey: (req: TypedDataSignRequest, key: Uint8Array) => Promise<string> | string;
}

/**
 * Create a closure-isolated in-memory signer (HWSIG-1, HWSIG-2).
 *
 * @security
 * - Copies the 32-byte secret first, then validates `1 <= key < secp256k1.n` on the copy
 *   (preventing TOCTOU against SharedArrayBuffer-backed inputs).
 * - Passes only a fresh ephemeral key copy to each signing call and performs best-effort
 *   `Uint8Array.fill(0)` zeroization in `finally`.
 * - Rejects any output that is not a valid canonical 65-byte low-s signature, preventing
 *   accidental 32-byte secret disclosure across the `Signer` boundary.
 * - Maps callback exceptions into `HwSignerError` so raw internal errors never leak.
 * - `destroy()` performs best-effort `fill(0)` on the closure buffer and fails future calls closed.
 */
export function createInMemorySigner(opts: InMemorySignerOptions): Result<ManagedSigner> {
  if (!isRecord(opts)) return err('bad signer options');
  if (!isAddress(opts.address)) return err('bad signer address');
  if (!(opts.privateKey instanceof Uint8Array) || opts.privateKey.length !== 32)
    return err('privateKey must be 32 bytes');
  if (typeof opts.signTransactionWithKey !== 'function' || typeof opts.signTypedDataWithKey !== 'function')
    return err('signing callbacks are required');

  const secret = new Uint8Array(opts.privateKey);
  if (!isValidSecp256k1PrivateKey(secret)) {
    secret.fill(0);
    return err('privateKey out of secp256k1 range');
  }

  const address = opts.address.toLowerCase();
  const signTxFn = opts.signTransactionWithKey;
  const signTdFn = opts.signTypedDataWithKey;
  let destroyed = false;

  async function runWithSecret<TReq>(
    req: TReq,
    fn: (r: TReq, key: Uint8Array) => Promise<string> | string,
  ): Promise<string> {
    if (destroyed) throw new HwSignerError(hwError('device-disconnected'));
    const ephemeral = new Uint8Array(secret);
    let rawSig: unknown;
    try {
      rawSig = await fn(req, ephemeral);
    } catch (e: unknown) {
      throw e instanceof HwSignerError ? e : new HwSignerError(classifyHwError(e));
    } finally {
      ephemeral.fill(0);
    }
    if (destroyed) throw new HwSignerError(hwError('device-disconnected'));
    const checked = validateSignature(rawSig);
    if (!checked.ok) throw new HwSignerError(hwError('malformed-signature'));
    return checked.value;
  }

  const signer: ManagedSigner = Object.freeze({
    address,
    async signTransaction(req: TxSignRequest): Promise<string> {
      if (destroyed) throw new HwSignerError(hwError('device-disconnected'));
      const v = validateTxRequest(req);
      if (!v.ok) throw new HwSignerError(hwError('unknown'));
      return runWithSecret(v.value, signTxFn);
    },
    async signTypedData(req: TypedDataSignRequest): Promise<string> {
      if (destroyed) throw new HwSignerError(hwError('device-disconnected'));
      const v = parseTypedData(req);
      if (!v.ok) {
        throw new HwSignerError(hwError(v.error === 'chain-mismatch' ? 'chain-mismatch' : 'unknown'));
      }
      const frozenReq: TypedDataSignRequest = Object.freeze({
        kind: 'typedData',
        chainId: v.value.chainId,
        typedData: v.value.frozenTypedData,
      });
      return runWithSecret(frozenReq, signTdFn);
    },
    isDestroyed(): boolean {
      return destroyed;
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      secret.fill(0);
    },
  });

  return ok(signer);
}

/** Explicit user decision returned after reviewing {@link SigningDisplay}. */
export type ReviewDecision =
  | { readonly approved: true; readonly blindSigningAcked?: boolean }
  | { readonly approved: false };

export type GuardedSignResult =
  | { readonly ok: true; readonly signature: string; readonly session: SignSession }
  | { readonly ok: false; readonly error: HwError; readonly session?: SignSession };

export interface GuardedSignerOptions {
  readonly signer: Signer;
  /** Called with the validated on-device comparison display BEFORE the signer is ever invoked (HWSIG-4). */
  readonly review: (display: SigningDisplay, request: SignRequest) => Promise<ReviewDecision> | ReviewDecision;
  readonly nowMs: () => number;
  readonly nextId?: () => string;
  readonly timeoutMs?: number;
  /** Optional host-provided ecrecover check binding the signature to `signer.address`. */
  readonly recoverAddress?: (request: SignRequest, signature: string) => Promise<string> | string;
}

export interface GuardedSigner {
  readonly address: string;
  sign(
    request: SignRequest,
    opts?: {
      readonly displayOpts?: Parameters<typeof describeTx>[1];
      readonly signal?: AbortSignal;
    },
  ): Promise<GuardedSignResult>;
  isDestroyed(): boolean;
  destroy(): void;
}

type RaceOutcome<T> =
  | { readonly kind: 'value'; readonly value: T }
  | { readonly kind: 'error'; readonly error: unknown }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'destroyed' };

function isValidAbortSignal(s: unknown): s is AbortSignal {
  return (
    isRecord(s) &&
    typeof s['aborted'] === 'boolean' &&
    typeof s['addEventListener'] === 'function' &&
    typeof s['removeEventListener'] === 'function'
  );
}

/**
 * Wrap any {@link Signer} with mandatory upfront display validation, immutable
 * request snapshotting, user review, blind-signing/nested-structure confirmation
 * gating, session timeout enforcement, cancellation, late-signature discard,
 * and low-s / account verification (HWSIG-2, HWSIG-4).
 */
const noop = (): void => undefined;

export function createGuardedSigner(opts: GuardedSignerOptions): Result<GuardedSigner> {
  if (!isRecord(opts)) return err('bad guarded signer options');
  if (
    !isRecord(opts.signer) ||
    !isAddress(opts.signer.address) ||
    typeof opts.signer.signTransaction !== 'function' ||
    typeof opts.signer.signTypedData !== 'function'
  ) {
    return err('bad signer');
  }
  if (typeof opts.review !== 'function') return err('review callback required');
  if (typeof opts.nowMs !== 'function') return err('clock function required');
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS)
    return err('timeout out of range');
  if (opts.nextId !== undefined && typeof opts.nextId !== 'function') return err('bad nextId');
  if (opts.recoverAddress !== undefined && typeof opts.recoverAddress !== 'function')
    return err('bad recoverAddress');

  const signer = opts.signer;
  const address = signer.address.toLowerCase();
  const review = opts.review;
  const nowMs = opts.nowMs;
  const recoverAddress = opts.recoverAddress;
  let seq = 0;
  const nextId = opts.nextId ?? (() => `sign-${++seq}`);
  let destroyed = false;
  const destroyListeners = new Set<() => void>();

  function raceCancellation<T>(
    work: Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<RaceOutcome<T>> {
    if (destroyed) {
      void work.then(noop, noop);
      return Promise.resolve({ kind: 'destroyed' });
    }
    if (signal?.aborted) {
      void work.then(noop, noop);
      return Promise.resolve({ kind: 'aborted' });
    }

    return new Promise<RaceOutcome<T>>((resolve) => {
      let settled = false;
      const finish = (outcome: RaceOutcome<T>): void => {
        if (settled) return;
        settled = true;
        destroyListeners.delete(onDestroy);
        if (signal !== undefined) signal.removeEventListener('abort', onAbort);
        resolve(outcome);
      };
      const onAbort = (): void => finish({ kind: 'aborted' });
      const onDestroy = (): void => finish({ kind: 'destroyed' });

      destroyListeners.add(onDestroy);
      if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true });

      work.then(
        (value) => finish({ kind: 'value', value }),
        (error: unknown) => finish({ kind: 'error', error }),
      );
    });
  }

  function safeNow(): number {
    try {
      return nowMs();
    } catch {
      return NaN;
    }
  }

  const guarded: GuardedSigner = Object.freeze({
    address,
    async sign(
      request: SignRequest,
      callOpts?: {
        readonly displayOpts?: Parameters<typeof describeTx>[1];
        readonly signal?: AbortSignal;
      },
    ): Promise<GuardedSignResult> {
      if (destroyed) return { ok: false, error: hwError('device-disconnected') };
      if (callOpts !== undefined && !isRecord(callOpts)) return { ok: false, error: hwError('unknown') };
      const rawSignal = callOpts?.signal;
      if (rawSignal !== undefined && !isValidAbortSignal(rawSignal)) {
        return { ok: false, error: hwError('unknown') };
      }
      const signal = rawSignal;
      if (signal?.aborted) return { ok: false, error: hwError('user-rejected') };

      let sessionId: string;
      try {
        sessionId = nextId();
      } catch {
        return { ok: false, error: hwError('unknown') };
      }

      const created = createSignSession({
        id: sessionId,
        request,
        nowMs: safeNow(),
        timeoutMs,
        ...(callOpts?.displayOpts !== undefined ? { displayOpts: callOpts.displayOpts } : {}),
      });
      if (!created.ok) {
        return {
          ok: false,
          error: hwError(created.error === 'chain-mismatch' ? 'chain-mismatch' : 'unknown'),
        };
      }

      // From here on, operate ONLY on the frozen snapshotted session.request (blocks TOCTOU mutation).
      let session = created.value;
      const frozenRequest = session.request;
      if (destroyed) {
        session = advance(session, { type: 'error', raw: { code: 4900 } }, safeNow());
        return { ok: false, error: session.error ?? hwError('device-disconnected'), session };
      }
      if (signal?.aborted) {
        session = advance(session, { type: 'error', raw: { code: 4001 } }, safeNow());
        return { ok: false, error: session.error ?? hwError('user-rejected'), session };
      }

      const racedReview = await raceCancellation(
        Promise.resolve().then(() => review(session.display, frozenRequest)),
        signal,
      );
      if (racedReview.kind === 'destroyed') {
        session = advance(session, { type: 'error', raw: { code: 4900 } }, safeNow());
        return { ok: false, error: session.error ?? hwError('device-disconnected'), session };
      }
      if (racedReview.kind === 'aborted') {
        session = advance(session, { type: 'error', raw: { code: 4001 } }, safeNow());
        return { ok: false, error: session.error ?? hwError('user-rejected'), session };
      }
      if (racedReview.kind === 'error') {
        session = advance(session, { type: 'error', raw: racedReview.error }, safeNow());
        return { ok: false, error: session.error ?? hwError('unknown'), session };
      }
      const decision = racedReview.value;

      // Re-check revocation, abort, and deadline before invoking the underlying signer.
      if (destroyed) {
        session = advance(session, { type: 'error', raw: { code: 4900 } }, safeNow());
        return { ok: false, error: session.error ?? hwError('device-disconnected'), session };
      }
      if (signal?.aborted) {
        session = advance(session, { type: 'error', raw: { code: 4001 } }, safeNow());
        return { ok: false, error: session.error ?? hwError('user-rejected'), session };
      }
      const afterReviewTick = advance(session, { type: 'tick' }, safeNow());
      if (afterReviewTick.status === 'expired') {
        return { ok: false, error: hwError('timeout'), session: afterReviewTick };
      }
      if (!isRecord(decision) || decision.approved !== true) {
        session = advance(session, { type: 'error', raw: { code: 4001 } }, safeNow());
        return { ok: false, error: session.error ?? hwError('user-rejected'), session };
      }
      const requiresBlindAck =
        session.display.blind || session.display.warnings.includes('nested-structure');
      if (requiresBlindAck && decision.blindSigningAcked !== true) {
        session = advance(session, { type: 'error', raw: { code: '0x6a80' } }, safeNow());
        return { ok: false, error: session.error ?? hwError('blind-signing-disabled'), session };
      }

      const rawWork = Promise.resolve().then(() =>
        frozenRequest.kind === 'transaction'
          ? signer.signTransaction(frozenRequest)
          : signer.signTypedData(frozenRequest),
      );
      const racedSign = await raceCancellation(rawWork, signal);

      if (racedSign.kind === 'destroyed') {
        session = advance(session, { type: 'error', raw: { code: 4900 } }, safeNow());
        void rawWork.then(noop, noop);
        return { ok: false, error: session.error ?? hwError('device-disconnected'), session };
      }
      if (racedSign.kind === 'aborted') {
        session = advance(session, { type: 'error', raw: { code: 4001 } }, safeNow());
        void rawWork.then(noop, noop);
        return { ok: false, error: session.error ?? hwError('user-rejected'), session };
      }
      if (racedSign.kind === 'error') {
        session = advance(session, { type: 'error', raw: racedSign.error }, safeNow());
        return { ok: false, error: session.error ?? classifyHwError(racedSign.error), session };
      }

      // Check expiry and canonical signature shape BEFORE invoking optional recoverAddress.
      // Snapshot clock once so clock jitter cannot transition an expired session into 'signed'.
      const postSignNow = safeNow();
      const preRecTick = advance(session, { type: 'tick' }, postSignNow);
      if (preRecTick.status === 'expired') {
        session = advance(preRecTick, { type: 'signature', signature: racedSign.value }, postSignNow);
        return { ok: false, error: session.error ?? hwError('timeout'), session };
      }
      const checkedSig = validateSignature(racedSign.value);
      if (!checkedSig.ok) {
        session = advance(session, { type: 'signature', signature: racedSign.value }, safeNow());
        return { ok: false, error: session.error ?? hwError('malformed-signature'), session };
      }

      let recoveredFrom: string | undefined;
      if (recoverAddress !== undefined) {
        const recWork = Promise.resolve().then(() => recoverAddress(frozenRequest, checkedSig.value));
        const racedRec = await raceCancellation(recWork, signal);
        if (racedRec.kind === 'destroyed') {
          session = advance(session, { type: 'error', raw: { code: 4900 } }, safeNow());
          void recWork.then(noop, noop);
          return { ok: false, error: session.error ?? hwError('device-disconnected'), session };
        }
        if (racedRec.kind === 'aborted') {
          session = advance(session, { type: 'error', raw: { code: 4001 } }, safeNow());
          void recWork.then(noop, noop);
          return { ok: false, error: session.error ?? hwError('user-rejected'), session };
        }
        if (racedRec.kind === 'error') {
          session = advance(session, { type: 'signature', signature: checkedSig.value }, safeNow(), address);
          return { ok: false, error: session.error ?? hwError('wrong-account'), session };
        }
        recoveredFrom = typeof racedRec.value === 'string' ? racedRec.value : undefined;
      }

      if (destroyed) {
        session = advance(session, { type: 'error', raw: { code: 4900 } }, safeNow());
        return { ok: false, error: session.error ?? hwError('device-disconnected'), session };
      }
      if (signal?.aborted) {
        session = advance(session, { type: 'error', raw: { code: 4001 } }, safeNow());
        return { ok: false, error: session.error ?? hwError('user-rejected'), session };
      }

      session = advance(
        session,
        {
          type: 'signature',
          signature: checkedSig.value,
          ...(recoveredFrom !== undefined ? { from: recoveredFrom } : {}),
        },
        safeNow(),
        recoverAddress !== undefined ? address : undefined,
      );

      if (session.status !== 'signed' || session.signature === undefined) {
        return { ok: false, error: session.error ?? hwError('unknown'), session };
      }
      return { ok: true, signature: session.signature, session };
    },
    isDestroyed(): boolean {
      return destroyed;
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      for (const listener of [...destroyListeners]) {
        listener();
      }
      destroyListeners.clear();
    },
  });

  return ok(guarded);
}
