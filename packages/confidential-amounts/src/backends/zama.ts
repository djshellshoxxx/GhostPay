import type { Address, Hex } from 'viem';
import { NOT_PROTECTED_KEYS } from '../copy.js';
import {
  assertAmount,
  encodeConfidentialTransfer,
  encodeFinalizeUnwrap,
  encodePayConfidential,
  encodeSetOperator,
  encodeUnwrap,
  parseNonZeroAddress,
  validatePayParams,
} from '../calldata.js';
import { CtError, requireInput, type CtErrorCode } from '../errors.js';
import {
  assertCtChain,
  assertManifestContract,
  assertManifestRouter,
  assertManifestToken,
  CT1_MANIFEST,
  manifestForChain,
  parseAddress,
  type CtChainManifest,
  type CtManifest,
} from '../manifest.js';
import { assertHandle } from '../metadata.js';
import { assertCt1ComputedHandle, assertCt1DecryptionProof, assertCt1Handle, assertCt1InputEvidence, assertEuint64Cleartext } from './zama-proof.js';
import type { ConfidentialBackend, CtBackendInfo, CtEncryptedInput, CtPayParams, CtTx, StealthSigner } from '../types.js';

const ID = 'ct1-zama';

/** Static description of CT-1 (Zama fhEVM + ERC-7984). Trust and licence facts: spec section 3. */
export const CT1_INFO: CtBackendInfo = {
  id: ID,
  chains: [11155111, 31337],
  trust: 'threshold-kms',
  maturity: 'testnet',
  licence: 'BSD-3-Clause-Clear (Zama); OpenZeppelin Confidential Contracts MIT',
  relayerOrigin: 'https://relayer.testnet.zama.org',
  whatItHides: ['CT_HIDES_AMOUNT_ONLY'],
  whatItDoesNotHide: [...NOT_PROTECTED_KEYS],
};

/** One short-lived SDK session. A session bound to a stealth key must serve exactly one decrypt request (CT-DEC-1). */
export interface ZamaSession {
  /** Encrypts a `euint64` input bound to `contractAddress` and `userAddress`. */
  encrypt(p: { contractAddress: Address; userAddress: Address; value: bigint }): Promise<{ handle: Hex; inputProof: Hex }>;
  /** User-decrypts one handle as the session's signer. */
  decryptValue(p: { handle: Hex; contractAddress: Address }): Promise<bigint>;
  /** Public-decrypts one handle; returns the cleartext and the KMS proof for `finalizeUnwrap`. */
  decryptPublic(handle: Hex): Promise<{ cleartext: bigint; decryptionProof: Hex }>;
  /**
   * Releases workers and key material. Must be called when done. May return a promise (for example one that awaits
   * worker termination): it is awaited, and its failure is contained.
   */
  close(): void | Promise<void>;
}

/**
 * What a session is for. Only `encrypt` needs the FHE public key and CRS; `decrypt` (user and public decryption)
 * never touches them, so such a session must not load or inject them.
 */
export type ZamaSessionPurpose = 'encrypt' | 'decrypt';

/** Options of {@link ZamaSdkPort.open}. */
export interface ZamaSessionOptions {
  readonly chainId: number;
  /** Signer of user-decrypt permits (if given). */
  readonly stealthKey?: Hex;
  /**
   * What the session will do. Absent (or any value other than `decrypt`) means `encrypt`: fail closed, the session
   * needs the pinned FHE key. A `decrypt` session never loads the key and refuses `encrypt`.
   */
  readonly purpose?: ZamaSessionPurpose;
  /**
   * Aborted when the backend gives up waiting for `open` (its open deadline). An implementation must then stop: it must
   * not use `stealthKey` after the abort (nor build a signer from it), and it settles, rejecting or resolving, as soon as
   * it can. A session it still opens is closed by the backend. The backend keeps the caller's stealth-key scope open until
   * the open has settled (bounded), so a port that honours the signal never uses the key outside that scope.
   */
  readonly signal?: AbortSignal;
}

/** Opens {@link ZamaSession}s. The default implementation wraps `@zama-fhe/sdk`; tests inject fakes. */
export interface ZamaSdkPort {
  /** Opens a session. `stealthKey` (if given) is the signer of user-decrypt permits. */
  open(o: ZamaSessionOptions): Promise<ZamaSession>;
}

/** Longest timer delay Node and browsers honour (2^31-1 ms); a larger value fires at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Default deadline of {@link ZamaSdkPort.open} in `ZamaBackend`: 5 minutes (module load, SDK start-up and a pinned key load). */
export const DEFAULT_OPEN_TIMEOUT_MS = 300_000;

/** Deadline of one `close()`: a close that never settles must not hold a decrypt job or the scheduler. */
const CLOSE_TIMEOUT_MS = 10_000;

/** @internal Requires a positive finite millisecond count a timer can honour; returns it. */
export function assertTimeoutMs(v: unknown, name: string): number {
  requireInput(typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= MAX_TIMEOUT_MS, `${name} must be a positive finite number of milliseconds (at most 2147483647)`);
  return v;
}

/** @internal An Error as-is; any other thrown value becomes a plain one (callers map every non-CtError failure to fixed text). */
function asError(e: unknown): Error {
  return e instanceof Error ? e : new Error('non-error failure');
}

/**
 * @internal Runs `start()` and settles with it, or rejects with `timeoutError()` after `ms`. A result that arrives
 * after the deadline is handed to `late` (to release it) and a late failure is swallowed, so nothing is left unhandled.
 * It does not cancel `start()`: the caller's work may still run on. A synchronous throw of `start` is a rejection.
 */
export function withDeadline<T>(start: () => Promise<T>, ms: number, timeoutError: () => CtError, late?: (value: T) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      reject(timeoutError());
    }, ms);
    let pending: Promise<T>;
    try {
      pending = Promise.resolve(start());
    } catch (e) {
      clearTimeout(timer);
      reject(asError(e));
      return;
    }
    pending.then(
      (value) => {
        clearTimeout(timer);
        if (!expired) {
          resolve(value);
          return;
        }
        try {
          late?.(value);
        } catch {
          // Best effort: nothing is waiting for this value any more.
        }
      },
      (e: unknown) => {
        clearTimeout(timer);
        if (!expired) reject(asError(e));
      },
    );
  });
}

/** @internal Closes a session: awaits an asynchronous `close`, bounds it and swallows any failure (its raw text must not surface). */
async function closeQuietly(session: ZamaSession | undefined): Promise<void> {
  if (session === undefined) return;
  try {
    await withDeadline(() => Promise.resolve().then(() => session.close()), CLOSE_TIMEOUT_MS, () => new CtError('BACKEND_UNAVAILABLE', 'session close timed out'));
  } catch {
    // Best effort: the session is unusable either way, and its raw error must not surface.
  }
}

/**
 * @internal Opens a session within `ms`. On the deadline it aborts the signal handed to `port.open`, then waits for the
 * open to settle (at most {@link CLOSE_TIMEOUT_MS}) and closes a session that opened meanwhile BEFORE rejecting, so the
 * caller's stealth-key scope (`StealthSigner.withKey`) ends only after the port is done with the key. A session that
 * opens even later is still closed, in the background. Rejects with `BACKEND_UNAVAILABLE` on the deadline.
 */
async function openWithDeadline(port: ZamaSdkPort, o: ZamaSessionOptions, ms: number): Promise<ZamaSession> {
  const controller = new AbortController();
  let opening: Promise<ZamaSession> | undefined;
  let expired = false;
  try {
    return await withDeadline(
      () => (opening = Promise.resolve(port.open({ ...o, signal: controller.signal }))),
      ms,
      () => {
        expired = true;
        controller.abort();
        return new CtError('BACKEND_UNAVAILABLE', 'CT-1 SDK session did not open in time');
      },
    );
  } catch (e) {
    if (expired && opening !== undefined) await settleLateOpen(opening);
    throw e;
  }
}

/** @internal Waits (bounded) for an open that missed its deadline, closes the session it produced and swallows its failure. */
async function settleLateOpen(opening: Promise<ZamaSession>): Promise<void> {
  try {
    const late = await withDeadline(
      () => opening,
      CLOSE_TIMEOUT_MS,
      () => new CtError('BACKEND_UNAVAILABLE', 'late session open timed out'),
      (s) => void closeQuietly(s),
    );
    await closeQuietly(late);
  } catch {
    // Best effort: nothing is waiting for this open any more, and its raw failure must not surface.
  }
}

/**
 * @internal Opens one session, runs `fn`, always closes it. Any failure that is not already a
 * {@link CtError} (raw SDK, viem or port errors, which can embed key material such as an out-of-range
 * key scalar) becomes `CtError(code, message)` with a fixed message. A failing `close` (synchronous or an
 * asynchronous one that rejects) is contained and awaited.
 *
 * Only `port.open` has a deadline (`openTimeoutMs`, `BACKEND_UNAVAILABLE`): it runs injected code (module loading,
 * the pinned key loader, SDK start-up) with no timeout of its own. A session that opens after its deadline is closed,
 * and the open is told to stop (`ZamaSessionOptions.signal`): the call rejects only once the open has settled or a
 * further {@link CLOSE_TIMEOUT_MS} has passed. A port that honours the signal (the default `createZamaSdkPort` does)
 * therefore never uses a caller's stealth key after the call ends; a port that ignores it and opens later than that
 * still receives the key after the caller's key scope has ended.
 * `fn` is not bounded here: the SDK calls it makes carry the SDK's own per-request timeout.
 */
async function withSession<T>(
  port: ZamaSdkPort,
  o: ZamaSessionOptions,
  fn: (s: ZamaSession) => Promise<T>,
  code: CtErrorCode,
  message: string,
  openTimeoutMs: number,
): Promise<T> {
  let session: ZamaSession | undefined;
  try {
    session = await openWithDeadline(port, o, openTimeoutMs);
    return await fn(session);
  } catch (e) {
    if (e instanceof CtError) throw e;
    throw new CtError(code, message);
  } finally {
    await closeQuietly(session);
  }
}

/** Options of {@link ZamaBackend}. */
export interface ZamaBackendOptions {
  /**
   * Deadline in milliseconds for opening one SDK session (positive, finite, at most 2^31-1; default
   * {@link DEFAULT_OPEN_TIMEOUT_MS}). It covers module loading, SDK start-up and, for an encrypting session, the pinned
   * key load, so keep it above the key loader's own `loadTimeoutMs`. Past it the call fails with `BACKEND_UNAVAILABLE`.
   */
  readonly openTimeoutMs?: number;
}

/**
 * CT-1 backend: Zama fhEVM + OpenZeppelin ERC-7984 on Ethereum Sepolia (31337 for the local mock).
 * Calldata building is pure and tested offline; encryption and decryption go through a
 * {@link ZamaSdkPort}, whose default implementation (`createZamaSdkPort`) has NOT been run against
 * a live relayer [UNVERIFIED].
 *
 * Every builder checks its router, operator and token against the manifest's `ghostpay` entry
 * (`CHAIN_NOT_SUPPORTED` when nothing is pinned, `MANIFEST_MISMATCH` for another address). The
 * shipped {@link CT1_MANIFEST} pins no GhostPay contract, so with the default manifest every CT-1
 * builder refuses every chain until a reviewed manifest is supplied. `userDecrypt` moves no funds
 * and is not manifest-checked.
 * @security Plaintext amounts are only passed to the local SDK encryptor. User-decrypt contacts the
 * hosted relayer with the stealth address, the handle and your network address; one stealth address
 * per request (CT-DEC-1), scheduled with `DecryptScheduler` (CT-DEC-2). Errors carry fixed messages only.
 */
export class ZamaBackend implements ConfidentialBackend {
  public readonly info: CtBackendInfo = CT1_INFO;
  readonly #port: ZamaSdkPort;
  readonly #manifest: CtManifest;
  readonly #openTimeoutMs: number;

  /**
   * @param port SDK access (only used by `encryptAmount`, `buildPayCalldata`, `userDecrypt`, `finalizeUnwrap`).
   * @param manifest Manifest the GhostPay router and tokens are checked against (default {@link CT1_MANIFEST}, which pins none: fail closed).
   * @param options Session open deadline ({@link ZamaBackendOptions}).
   * @throws {CtError} `INVALID_INPUT` for an `openTimeoutMs` that is not a positive finite number a timer can honour.
   */
  public constructor(port: ZamaSdkPort, manifest: CtManifest = CT1_MANIFEST, options: ZamaBackendOptions = {}) {
    this.#port = port;
    this.#manifest = manifest;
    this.#openTimeoutMs = options.openTimeoutMs === undefined ? DEFAULT_OPEN_TIMEOUT_MS : assertTimeoutMs(options.openTimeoutMs, 'openTimeoutMs');
  }

  /** @internal Chain guard plus the manifest entry of `chainId`. */
  #entry(chainId: number): CtChainManifest {
    assertCtChain(chainId, ID);
    return manifestForChain(chainId, this.#manifest);
  }

  /**
   * @inheritdoc
   * @throws {CtError} also `MANIFEST_MISMATCH` unless `contract` is the pinned router or a pinned token, and
   * `INPUT_PROOF_INVALID` unless the session's `{ handle, inputProof }` is structurally valid CT-1 evidence for
   * `chainId` (`assertCt1InputEvidence`: euint64 input handle of this chain, one handle, extraData `0x00`, low-s
   * signatures). Cleartext-runtime proofs, which carry the plaintext amount, are refused here.
   */
  public async encryptAmount(p: { chainId: number; contract: Address; user: Address; amount: bigint }): Promise<CtEncryptedInput> {
    const entry = this.#entry(p.chainId);
    assertAmount(p.amount, 'amount', true);
    const contractAddress = parseNonZeroAddress(p.contract, 'contract');
    const userAddress = parseNonZeroAddress(p.user, 'user');
    assertManifestContract(entry, contractAddress);
    return withSession(
      this.#port,
      { chainId: p.chainId, purpose: 'encrypt' },
      async (s) => assertCt1InputEvidence(await s.encrypt({ contractAddress, userAddress, value: p.amount }), p.chainId),
      'BACKEND_UNAVAILABLE',
      'client-side encryption failed',
      this.#openTimeoutMs,
    );
  }

  /** @inheritdoc Validates every parameter and the pinned router and token before encrypting. */
  public async buildPayCalldata(p: CtPayParams): Promise<CtTx> {
    const entry = this.#entry(p.chainId);
    const { router, token } = validatePayParams(p);
    assertManifestRouter(entry, router);
    assertManifestToken(entry, token);
    const enc = await this.encryptAmount({ chainId: p.chainId, contract: router, user: p.payer, amount: p.gross });
    return encodePayConfidential(p, enc);
  }

  /** @inheritdoc The token must be pinned and the operator must be the pinned router. */
  public buildSetOperator(p: { chainId: number; token: Address; operator: Address; until: number; nowSec: number }): CtTx {
    const entry = this.#entry(p.chainId);
    const tx = encodeSetOperator(p);
    assertManifestToken(entry, tx.to);
    assertManifestRouter(entry, parseAddress(p.operator, 'operator'), 'operator');
    return tx;
  }

  /**
   * @inheritdoc A non-zero handle must be a euint64 handle of `chainId` (version 0) before a session opens
   * (`INVALID_INPUT`); a returned value outside `[0, 2^64 - 1]` or not a bigint is `DECRYPT_FAILED`.
   */
  public async userDecrypt(p: { chainId: number; contract: Address; handle: Hex; signer: StealthSigner }): Promise<bigint> {
    assertCtChain(p.chainId, ID);
    assertHandle(p.handle, 'handle', true);
    const contractAddress = parseAddress(p.contract, 'contract');
    parseAddress(p.signer.address, 'signer');
    if (BigInt(p.handle) === 0n) return 0n;
    assertCt1Handle(p.handle, p.chainId);
    return p.signer.withKey((key) =>
      withSession(
        this.#port,
        { chainId: p.chainId, stealthKey: key, purpose: 'decrypt' },
        async (s) => {
          const value = await s.decryptValue({ handle: p.handle, contractAddress });
          assertEuint64Cleartext(value, 'DECRYPT_FAILED');
          return value;
        },
        'DECRYPT_FAILED',
        'user decryption failed',
        this.#openTimeoutMs,
      ),
    );
  }

  /** @inheritdoc The token must be pinned. */
  public buildConfidentialTransfer(p: { chainId: number; token: Address; to: Address; amountHandle: Hex }): CtTx {
    const entry = this.#entry(p.chainId);
    const tx = encodeConfidentialTransfer(p);
    assertManifestToken(entry, tx.to);
    return tx;
  }

  /** @inheritdoc The token must be pinned. */
  public buildUnwrap(p: { chainId: number; token: Address; from: Address; to: Address; amountHandle: Hex }): CtTx {
    const entry = this.#entry(p.chainId);
    const tx = encodeUnwrap(p);
    assertManifestToken(entry, tx.to);
    return tx;
  }

  /**
   * @inheritdoc Validates the request id (a computed euint64 handle of `chainId`, `INVALID_INPUT`) and the pinned
   * token before opening a relayer session, then the returned evidence before encoding: the KMS decryption proof
   * (`assertCt1DecryptionProof`) and the cleartext range, both `DECRYPTION_PROOF_INVALID`.
   */
  public async finalizeUnwrap(p: { chainId: number; token: Address; requestId: Hex }): Promise<CtTx> {
    const entry = this.#entry(p.chainId);
    assertHandle(p.requestId, 'requestId');
    assertCt1ComputedHandle(p.requestId, p.chainId);
    const token = parseNonZeroAddress(p.token, 'token');
    assertManifestToken(entry, token);
    return withSession(
      this.#port,
      { chainId: p.chainId, purpose: 'decrypt' },
      async (s) => {
        const out = await s.decryptPublic(p.requestId);
        if (typeof out !== 'object' || out === null) throw new CtError('DECRYPTION_PROOF_INVALID', 'public decryption returned no evidence');
        const { cleartext, decryptionProof } = out;
        assertCt1DecryptionProof(decryptionProof);
        assertEuint64Cleartext(cleartext);
        return encodeFinalizeUnwrap({ token, requestId: p.requestId, cleartext, decryptionProof });
      },
      'PROOF_UNAVAILABLE',
      'public decryption proof unavailable',
      this.#openTimeoutMs,
    );
  }
}
