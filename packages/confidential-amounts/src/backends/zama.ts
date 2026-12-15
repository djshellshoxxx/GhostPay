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
import { CtError, type CtErrorCode } from '../errors.js';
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
import { assertDecryptionProof, assertInputEvidence, assertSdkHandle, assertUint64 } from './zama-artifacts.js';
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

/** Per-request bounds passed to the SDK (`RelayerRequestOptions`): cancellation and a request deadline in ms. */
export interface ZamaRequestOptions {
  readonly signal?: AbortSignal;
  readonly timeout?: number;
}

/** One short-lived SDK session. A session bound to a stealth key must serve exactly one decrypt request (CT-DEC-1). */
export interface ZamaSession {
  /** Encrypts a `euint64` input bound to `contractAddress` and `userAddress`. */
  encrypt(
    p: { contractAddress: Address; userAddress: Address; value: bigint },
    o?: ZamaRequestOptions,
  ): Promise<{ handle: Hex; inputProof: Hex }>;
  /** User-decrypts one handle as the session's signer. */
  decryptValue(p: { handle: Hex; contractAddress: Address }, o?: ZamaRequestOptions): Promise<bigint>;
  /** Public-decrypts one handle; returns the cleartext and the KMS proof for `finalizeUnwrap`. */
  decryptPublic(handle: Hex, o?: ZamaRequestOptions): Promise<{ cleartext: bigint; decryptionProof: Hex }>;
  /** Releases workers and key material. Must be called when done. */
  close(): void;
}

/**
 * What a session is for. Only `encrypt` needs the FHE public key and CRS; a `decrypt` session (user decryption, unwrap
 * finalisation) never receives them and refuses to encrypt.
 */
export type ZamaSessionPurpose = 'encrypt' | 'decrypt';

/** Options of {@link ZamaSdkPort.open}. */
export interface ZamaOpenOptions {
  readonly chainId: number;
  /** Signer key of user-decrypt permits, already unsealed by the caller. */
  readonly stealthKey?: Hex;
  /**
   * Alternative to `stealthKey`, only for a port with {@link ZamaSdkPort.opensWithSigner}: the port calls
   * `signer.withKey` itself, once the session may run, and keeps the key inside that callback until the session closes.
   */
  readonly signer?: StealthSigner;
  readonly fence?: () => void;
  readonly purpose?: ZamaSessionPurpose;
}

/** Opens {@link ZamaSession}s. The default implementation wraps `@zama-fhe/sdk`; tests inject fakes. */
export interface ZamaSdkPort {
  /**
   * Opens a session. `stealthKey` (if given) is the signer of user-decrypt permits. `fence` (if given) is called before
   * every JSON-RPC request and every signature the SDK makes, and throws to stop the step (P13-07 lease checks).
   * `purpose` absent (or anything but `decrypt`) means an encrypting session: fail closed, it needs the pinned key.
   */
  open(o: ZamaOpenOptions): Promise<ZamaSession>;
  /**
   * `true` when `open` accepts {@link ZamaOpenOptions.signer} and unseals the key itself, only once it may run the
   * session (for example after a session-authority lease is granted). `ZamaBackend` then passes the signer instead of
   * an unsealed key. Ports without it never receive `signer`.
   */
  readonly opensWithSigner?: boolean;
  /**
   * Optional check of a non-zero ciphertext handle (chain, type, version) before the stealth key is unsealed or a
   * session is opened. Throws to refuse the handle.
   */
  checkHandle?(handle: Hex): void;
}

/**
 * @internal Opens one session, runs `fn`, always closes it. Any failure that is not already a
 * {@link CtError} (raw SDK, viem or port errors, which can embed key material such as an out-of-range
 * key scalar) becomes `CtError(code, message)` with a fixed message. A failing `close` is contained.
 */
const DEFAULT_SESSION_OPEN_TIMEOUT_MS = 60_000;

async function openBoundedSession(port: ZamaSdkPort, o: ZamaOpenOptions): Promise<ZamaSession> {
  const openPromise = port.open(o);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    return await Promise.race([
      openPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error('session open timed out'));
        }, DEFAULT_SESSION_OPEN_TIMEOUT_MS);
      }),
    ]);
  } catch (e) {
    if (timedOut) {
      void Promise.resolve(openPromise).then((late) => {
        try {
          late.close();
        } catch {
          // Best-effort cleanup for a session that resolved after timeout.
        }
      }, () => undefined);
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function withSession<T>(
  port: ZamaSdkPort,
  o: { chainId: number; stealthKey?: Hex; signer?: StealthSigner; purpose?: ZamaSessionPurpose },
  fn: (s: ZamaSession) => Promise<T>,
  code: CtErrorCode,
  message: string,
): Promise<T> {
  let session: ZamaSession | undefined;
  try {
    session = await openBoundedSession(port, o);
    return await fn(session);
  } catch (e) {
    if (e instanceof CtError) throw e;
    throw new CtError(code, message);
  } finally {
    try {
      session?.close();
    } catch {
      // Best effort: the session is unusable either way, and its raw error must not surface.
    }
  }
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

  /**
   * @param port SDK access (only used by `encryptAmount`, `buildPayCalldata`, `userDecrypt`, `finalizeUnwrap`).
   * @param manifest Manifest the GhostPay router and tokens are checked against (default {@link CT1_MANIFEST}, which pins none: fail closed).
   */
  public constructor(port: ZamaSdkPort, manifest: CtManifest = CT1_MANIFEST) {
    this.#port = port;
    this.#manifest = manifest;
  }

  /** @internal Chain guard plus the manifest entry of `chainId`. */
  #entry(chainId: number): CtChainManifest {
    assertCtChain(chainId, ID);
    return manifestForChain(chainId, this.#manifest);
  }

  /**
   * @inheritdoc
   * @throws {CtError} also `MANIFEST_MISMATCH` unless `contract` is the pinned router or a pinned token, and
   * `RESPONSE_INVALID` unless the session returned structurally valid CT-1 evidence for `chainId`
   * (`assertInputEvidence`: one euint64 input handle of this chain, extraData `0x00`, low-s signatures). Cleartext-runtime
   * proofs, which carry the plaintext amount, are refused here, so they never reach `payConfidential` calldata.
   */
  public async encryptAmount(p: { chainId: number; contract: Address; user: Address; amount: bigint }): Promise<CtEncryptedInput> {
    const { chainId, contract, user, amount } = p;
    const entry = this.#entry(chainId);
    assertAmount(amount, 'amount', true);
    const contractAddress = parseNonZeroAddress(contract, 'contract');
    const userAddress = parseNonZeroAddress(user, 'user');
    assertManifestContract(entry, contractAddress);
    return withSession(
      this.#port,
      { chainId },
      async (s) => assertInputEvidence(await s.encrypt({ contractAddress, userAddress, value: amount }), chainId),
      'BACKEND_UNAVAILABLE',
      'client-side encryption failed',
    );
  }

  /** @inheritdoc Validates every parameter and the pinned router and token before encrypting. */
  public async buildPayCalldata(p: CtPayParams): Promise<CtTx> {
    // The caller owns p: validation, encryption and calldata must use the same scalar snapshot.
    const input: CtPayParams = {
      chainId: p.chainId, router: p.router, token: p.token, stealth: p.stealth, payer: p.payer,
      gross: p.gross, deadline: p.deadline, bufferWei: p.bufferWei,
      ephemeralPubKey: p.ephemeralPubKey, viewTag: p.viewTag,
    };
    const entry = this.#entry(input.chainId);
    const { router, token } = validatePayParams(input);
    assertManifestRouter(entry, router);
    assertManifestToken(entry, token);
    const enc = await this.encryptAmount({ chainId: input.chainId, contract: router, user: input.payer, amount: input.gross });
    return encodePayConfidential(input, enc);
  }

  /** @inheritdoc The token must be pinned and the operator must be the pinned router. */
  public buildSetOperator(p: { chainId: number; token: Address; operator: Address; until: number; nowSec: number }): CtTx {
    const { chainId, token, operator, until, nowSec } = p;
    const entry = this.#entry(chainId);
    const tx = encodeSetOperator({ token, operator, until, nowSec });
    assertManifestToken(entry, tx.to);
    assertManifestRouter(entry, parseAddress(operator, 'operator'), 'operator');
    return tx;
  }

  /**
   * @inheritdoc A non-zero handle must be a euint64 handle of `chainId` (version 0) before the key is unsealed or a
   * session opens (`INVALID_INPUT`); a returned value outside `[0, 2^64 - 1]` is `RESPONSE_INVALID`. On a port with
   * `opensWithSigner` the key is unsealed by the port, after it may run the session (lease granted).
   */
  public async userDecrypt(p: { chainId: number; contract: Address; handle: Hex; signer: StealthSigner }): Promise<bigint> {
    const { chainId, contract, handle, signer } = p;
    assertCtChain(chainId, ID);
    assertHandle(handle, 'handle', true);
    const contractAddress = parseAddress(contract, 'contract');
    parseAddress(signer.address, 'signer');
    if (BigInt(handle) === 0n) return 0n;
    assertSdkHandle(handle, { chainId, kind: 'any', code: 'INVALID_INPUT' });
    this.#port.checkHandle?.(handle);
    const run = (key: { stealthKey: Hex } | { signer: StealthSigner }): Promise<bigint> =>
      withSession(
        this.#port,
        { chainId, ...key, purpose: 'decrypt' },
        async (s) => assertUint64(await s.decryptValue({ handle, contractAddress })),
        'DECRYPT_FAILED',
        'user decryption failed',
      );
    // A port that gates sessions (GuardedZamaPort) unseals the key itself, only after its lease is granted (SA-04).
    if (this.#port.opensWithSigner === true) return run({ signer });
    try {
      return await signer.withKey((stealthKey) => run({ stealthKey }));
    } catch (e) {
      if (e instanceof CtError) throw e;
      throw new CtError('DECRYPT_FAILED', 'user decryption failed');
    }
  }

  /** @inheritdoc The token must be pinned. */
  public buildConfidentialTransfer(p: { chainId: number; token: Address; to: Address; amountHandle: Hex }): CtTx {
    const { chainId, token, to, amountHandle } = p;
    const entry = this.#entry(chainId);
    const tx = encodeConfidentialTransfer({ token, to, amountHandle });
    assertManifestToken(entry, tx.to);
    return tx;
  }

  /** @inheritdoc The token must be pinned. */
  public buildUnwrap(p: { chainId: number; token: Address; from: Address; to: Address; amountHandle: Hex }): CtTx {
    const { chainId, token, from, to, amountHandle } = p;
    const entry = this.#entry(chainId);
    const tx = encodeUnwrap({ token, from, to, amountHandle });
    assertManifestToken(entry, tx.to);
    return tx;
  }

  /**
   * @inheritdoc Validates the request id (a computed euint64 handle of `chainId`, `INVALID_INPUT`) and the pinned token
   * before opening a relayer session, then the returned evidence before encoding: the KMS decryption proof structure
   * (`assertDecryptionProof`) and the cleartext range, both `RESPONSE_INVALID`.
   */
  public async finalizeUnwrap(p: { chainId: number; token: Address; requestId: Hex }): Promise<CtTx> {
    const { chainId, token: tokenInput, requestId } = p;
    const entry = this.#entry(chainId);
    assertHandle(requestId, 'requestId');
    assertSdkHandle(requestId, { chainId, kind: 'computed', code: 'INVALID_INPUT' });
    const token = parseNonZeroAddress(tokenInput, 'token');
    assertManifestToken(entry, token);
    this.#port.checkHandle?.(requestId);
    return withSession(
      this.#port,
      { chainId, purpose: 'decrypt' },
      async (s) => {
        const out: unknown = await s.decryptPublic(requestId);
        if (typeof out !== 'object' || out === null) throw new CtError('RESPONSE_INVALID', 'public decryption returned no evidence');
        const { cleartext, decryptionProof } = out as { cleartext?: unknown; decryptionProof?: unknown };
        assertDecryptionProof(decryptionProof);
        return encodeFinalizeUnwrap({ token, requestId, cleartext: assertUint64(cleartext), decryptionProof });
      },
      'PROOF_UNAVAILABLE',
      'public decryption proof unavailable',
    );
  }
}
