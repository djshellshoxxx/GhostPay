import {
  EXIT_ROUTE_INFO, assertAccounting, assertArtifactHashes, assertChainAllowed, assertSameAddress, computeNoteId, fail,
  feeFloor, findEntry, roundToHour, verifyCodeHashes,
  type AssetId, type EntryQuote, type ExitOptions, type ExitQuote, type ExitResult, type ExitRouteInfo, type ExitTransport,
  type ExternalPoolAdapter, type ManifestEntry, type PoolLifecycle, type PoolManifest, type PoolNote, type PreparedTx, type RouteRequest,
  type ScanContext, type SupportResult, type TxReceiptLike,
} from '@ghostpay/external-pools';
import type { SecretBox } from '@ghostpay/secret-box';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import {
  decodeEventLog, encodeFunctionData, getAddress, isAddress, pad, toEventSelector,
  type Abi, type Address, type Hex,
} from 'viem';
import { NATIVE_ASSET, decodeRelayData, encodeRelayData, entrypointAbi, erc20Abi, poolAbi } from './abi.js';
import { assertImplementation, isKnownStateRoot, readContract } from './chain.js';
import { withEntropy } from './derive.js';
import { RelayFeeAboveCapError } from './errors.js';
import { RelayerClient, type FeeCommitment } from './relayer.js';
import { readStateLeaves, decodeProofCache } from './state.js';
import type {
  AspSource, DepositReview, PpChainReader, PpDepositHistory, PpNoteData, PpStateSource, PrivacyPoolsCrypto, ProofBundle,
} from './types.js';
import {
  BN254_BASE_FIELD,
  MAX_TREE_DEPTH,
  MAX_TREE_LEAVES,
  MAX_UINT256,
  SNARK_SCALAR_FIELD,
  assertDenseArray,
  assertFieldElement,
  assertNonZeroAddress,
  assertSafePlainObject,
  cloneRegularUint8Array,
  parseCanonicalUint,
  parseSafeJson,
} from './validate.js';

const DEPOSITED_TOPIC = toEventSelector('Deposited(address indexed _depositor, uint256 _commitment, uint256 _label, uint256 _value, uint256 _precommitmentHash)');
const WITHDRAWN_TOPIC = toEventSelector('Withdrawn(address indexed _processooor, uint256 _value, uint256 _spentNullifier, uint256 _newCommitment)');
const RAGEQUIT_TOPIC = toEventSelector('Ragequit(address indexed _ragequitter, uint256 _commitment, uint256 _label, uint256 _value)');
const SCAN_CHUNK = 10_000n;
const GAP_LIMIT = 5;
const MAX_PROBES_LIMIT = 1024;
const MAX_NOTE_BYTES = 16 * 1024;
/** D7: relay fee the client accepts unless the user raises it. */
export const DEFAULT_RELAY_FEE_CAP_BPS = 100;
/** A quote expiring within this time is replaced before the request is sent. */
const QUOTE_MARGIN_MS = 5_000;
/** `PrivacyPool.deposit` reverts for committed values of at least `type(uint128).max`. */
const MAX_DEPOSIT = (1n << 128n) - 1n;
const COMMITMENT_ARTIFACTS = ['commitment.wasm', 'commitment.zkey', 'commitment.vkey'] as const;
const HEX_32 = /^0x[0-9a-fA-F]{64}$/;
const HEX_BYTES = /^0x(?:[0-9a-fA-F]{2})+$/;
const NOTE_FIELDS = [
  'v', 'entrypoint', 'pool', 'scope', 'label', 'value', 'nullifier', 'secret',
  'commitment', 'nullifierHash', 'index', 'newNullifier', 'newSecret',
] as const;
const NOTE_BIGINT_FIELDS = [
  'scope', 'label', 'value', 'nullifier', 'secret',
  'commitment', 'nullifierHash', 'newNullifier', 'newSecret',
] as const;

/** Dependencies of {@link PrivacyPoolsAdapter}. Everything that touches the outside world is injected (EP-GEN-2). */
export interface PrivacyPoolsDeps {
  readonly manifest: PoolManifest;
  readonly chain: PpChainReader;
  readonly transport: ExitTransport;
  readonly crypto: PrivacyPoolsCrypto;
  readonly asp: AspSource;
  /** State-tree leaves from an indexer, tried before scanning logs (public RPCs rarely serve the full range). */
  readonly stateSource?: PpStateSource;
  /** ASP deposit list: enables {@link PrivacyPoolsAdapter.depositReview} and recovery without log scans. */
  readonly history?: PpDepositHistory;
  /** Developer flag (EP-PP-9). Default false. */
  readonly allowCustomRelayer?: boolean;
  /** Force one relayer (must be in the manifest unless `allowCustomRelayer`). Default: lowest fee among manifest relayers. */
  readonly relayerUrl?: string;
  /** Confirmations before a note is `confirmed` (EP-PP-4). Default 2. */
  readonly minConfirmations?: number;
  /** First deposit index to probe; callers pass the number of notes they already hold. Default 0. */
  readonly startIndex?: number;
  /** Deposit indexes probed before giving up (EP-PP-2). Default 3. */
  readonly maxProbes?: number;
  /** Offline proof inputs (EP-VAULT-5): when it returns bytes from `Vault.getCache`, no chain or ASP read is needed. */
  readonly cache?: (noteId: string) => Promise<Uint8Array | undefined>;
  /** Unix-ms clock. Default `Date.now`. */
  readonly clock?: () => number;
}

interface Ctx {
  readonly entry: ManifestEntry;
  readonly entrypoint: Address;
  readonly pool: Address;
  readonly asset: Address;
  readonly scope: bigint;
  readonly minimumDeposit: bigint;
  readonly vettingFeeBps: number;
  readonly maxRelayFeeBps: number;
}

const assetKey = (a: AssetId): string => (a === 'native' ? 'pool:native' : `pool:${a.toLowerCase()}`);
const assetAddress = (a: AssetId): Address => (a === 'native' ? NATIVE_ASSET : assertNonZeroAddress(a, 'asset'));
const big = (s: string | undefined, what: string, max: bigint = MAX_UINT256): bigint => {
  if (s === undefined) return fail('INVALID_INPUT', `${what} is missing or malformed`);
  return parseCanonicalUint(s, what, 'INVALID_INPUT', max);
};

function validateNoteObject(raw: Record<string, unknown>): PpNoteData {
  for (const k of Object.keys(raw)) {
    if (!(NOTE_FIELDS as readonly string[]).includes(k)) return fail('INVALID_INPUT', `unexpected note field ${k}`);
  }
  if (raw['v'] !== 1) return fail('INVALID_INPUT', 'unsupported note version');
  const entrypoint = assertNonZeroAddress(raw['entrypoint'], 'entrypoint');
  const pool = assertNonZeroAddress(raw['pool'], 'pool');
  const idx = raw['index'];
  if (typeof idx !== 'number' || !Number.isSafeInteger(idx) || idx < 0) {
    return fail('INVALID_INPUT', 'note index is invalid');
  }
  for (const k of NOTE_BIGINT_FIELDS) {
    assertFieldElement(raw[k], k);
  }
  return {
    v: 1,
    entrypoint,
    pool,
    scope: raw['scope'] as bigint,
    label: raw['label'] as bigint,
    value: raw['value'] as bigint,
    nullifier: raw['nullifier'] as bigint,
    secret: raw['secret'] as bigint,
    commitment: raw['commitment'] as bigint,
    nullifierHash: raw['nullifierHash'] as bigint,
    index: idx,
    newNullifier: raw['newNullifier'] as bigint,
    newSecret: raw['newSecret'] as bigint,
  };
}

/**
 * Serialises note data. Secrets inside: the result is only ever stored in the encrypted vault.
 *
 * @param d Note data.
 */
export function encodeNoteData(d: PpNoteData): Uint8Array {
  const clean = validateNoteObject(assertSafePlainObject(d, 'note data'));
  return utf8ToBytes(JSON.stringify(clean, (_k, v: unknown) => (typeof v === 'bigint' ? { $b: v.toString() } : v)));
}

/**
 * @param bytes `PoolNote.adapterData`.
 * @throws ExternalPoolError INVALID_INPUT on a malformed payload.
 */
export function decodeNoteData(bytes: Uint8Array): PpNoteData {
  try {
    const clean = cloneRegularUint8Array(bytes, 'note data', 'INVALID_INPUT', { maxLength: MAX_NOTE_BYTES });
    const text = new TextDecoder('utf-8', { fatal: true }).decode(clean);
    const parsed = parseSafeJson(text, 'INVALID_INPUT', 'bad Privacy Pools note data', 6);
    const raw = assertSafePlainObject(parsed, 'note data');
    const converted: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(raw)) {
      const val = raw[key];
      if ((NOTE_BIGINT_FIELDS as readonly string[]).includes(key)) {
        const box = assertSafePlainObject(val, key);
        const boxKeys = Object.keys(box);
        if (boxKeys.length !== 1 || boxKeys[0] !== '$b' || typeof box['$b'] !== 'string') {
          throw new Error('shape');
        }
        Object.defineProperty(converted, key, {
          value: parseCanonicalUint(box['$b'], key, 'INVALID_INPUT', SNARK_SCALAR_FIELD - 1n),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        Object.defineProperty(converted, key, {
          value: val,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return validateNoteObject(converted);
  } catch {
    return fail('INVALID_INPUT', 'bad Privacy Pools note data');
  }
}

/**
 * `EP-1`: Privacy Pools (0xbow) adapter.
 *
 * Entry is a plain `Entrypoint.deposit` sent by the stealth address S1 (the only address that can later `ragequit`,
 * EP-PP-1). Exit goes through a manifest relayer with a locally verified Groth16 proof; the operator-free emergency
 * exit is `ragequit` from S1. Contract addresses, circuit digests and relayer hosts come only from the pinned
 * manifest (EP-GEN-3) and contract code is hash-checked before entry (EP-GEN-4).
 *
 * @security Testnet only and experimental. The Sepolia contracts, ASP and relayers are third parties; GhostPay has not
 *   audited their contracts or circuits (N6). No public transaction was sent while qualifying this adapter.
 */
export class PrivacyPoolsAdapter implements ExternalPoolAdapter {
  public readonly id = 'privacy-pools' as const;
  public readonly schema = 1;
  private readonly clock: () => number;

  /** @param d Dependencies. */
  public constructor(private readonly d: PrivacyPoolsDeps) {
    this.clock = d.clock ?? (() => Date.now());
  }

  public info(): ExitRouteInfo {
    const chains = this.d.manifest.entries.filter((e) => e.route === 'privacy-pools').map((e) => e.chainId);
    return {
      ...EXIT_ROUTE_INFO['privacy-pools'],
      chains,
      // Reports exist in the upstream repository (Oxorio 2025-02/03/05, Auditware); they cover older commits than the one
      // pinned for tests and were written by third parties. GhostPay has not audited this code (N6).
      auditStatus: { reportUrl: 'https://github.com/0xbow-io/privacy-pools-core/blob/main/audit/contracts_audit_oxorio.md', retrieved: '2026-10-21' },
    };
  }

  /* ---------- chain reads ---------- */

  private read(chainId: number, to: Address, abi: Abi, functionName: string, args: readonly unknown[] = []): Promise<unknown> {
    return readContract(this.d.chain, chainId, to, abi, functionName, args);
  }

  private knownRoot(chainId: number, pool: Address, root: bigint): Promise<boolean> {
    return isKnownStateRoot((fn, args) => this.read(chainId, pool, poolAbi, fn, args), root);
  }

  private async isSpent(chainId: number, pool: Address, nullifierHash: bigint): Promise<boolean> {
    return (await this.read(chainId, pool, poolAbi, 'nullifierHashes', [nullifierHash])) === true;
  }

  private entryFor(chainId: number): ManifestEntry {
    const e = findEntry(this.d.manifest, 'privacy-pools', chainId);
    if (e === undefined) return fail('ROUTE_NOT_AVAILABLE', `Privacy Pools has no manifest entry on chain ${String(chainId)}`);
    if (e.status !== 'verified') return fail('POOL_NOT_ACTIVE', 'Privacy Pools manifest entry is unverified (no pinned addresses and code hashes)');
    return e;
  }

  private async resolve(chainId: number, asset: AssetId, opts: { verifyCode: boolean; requireAlive: boolean }): Promise<Ctx> {
    const entry = this.entryFor(chainId);
    if (opts.verifyCode) await verifyCodeHashes(this.d.chain, entry);
    const entrypoint = entry.contracts['entrypoint'];
    const pinnedPool = entry.contracts[assetKey(asset)];
    if (entrypoint === undefined) return fail('MANIFEST_MISMATCH', 'manifest has no entrypoint');
    if (pinnedPool === undefined) return fail('NOT_SUPPORTED', 'asset has no pool in the manifest');
    const a = assetAddress(asset);
    const cfg = (await this.read(chainId, entrypoint, entrypointAbi, 'assetConfig', [a])) as readonly [Address, bigint, bigint, bigint];
    assertSameAddress('pool', pinnedPool, cfg[0]);
    if (opts.verifyCode) await assertImplementation(this.d.chain, entry);
    const [scope, poolAsset, poolEntry, dead] = (await Promise.all([
      this.read(chainId, pinnedPool, poolAbi, 'SCOPE'),
      this.read(chainId, pinnedPool, poolAbi, 'ASSET'),
      this.read(chainId, pinnedPool, poolAbi, 'ENTRYPOINT'),
      this.read(chainId, pinnedPool, poolAbi, 'dead'),
    ])) as [bigint, Address, Address, boolean];
    assertSameAddress('pool asset', a, poolAsset);
    assertSameAddress('pool entrypoint', entrypoint, poolEntry);
    assertFieldElement(scope, 'pool scope', 'MANIFEST_MISMATCH', true);
    if (dead && opts.requireAlive) return fail('POOL_NOT_ACTIVE', 'pool has been wound down');
    if (cfg[2] >= 10_000n || cfg[3] >= 10_000n) return fail('MANIFEST_MISMATCH', 'pool fee configuration is out of range');
    return { entry, entrypoint, pool: pinnedPool, asset: a, scope, minimumDeposit: cfg[1], vettingFeeBps: Number(cfg[2]), maxRelayFeeBps: Number(cfg[3]) };
  }

  public async health(chainId?: number): Promise<{ lifecycle: PoolLifecycle; reason?: string }> {
    if (chainId !== undefined) assertChainAllowed(chainId);
    const entries = this.d.manifest.entries.filter((e) => e.route === 'privacy-pools' && (chainId === undefined || e.chainId === chainId));
    if (entries.length === 0) return { lifecycle: 'unknown', reason: 'no manifest entry' };
    for (const e of entries) {
      if (e.status !== 'verified') return { lifecycle: 'unknown', reason: 'manifest entry is unverified' };
    }
    try {
      for (const e of entries) {
        await verifyCodeHashes(this.d.chain, e);
        await assertImplementation(this.d.chain, e);
        for (const [name, pool] of Object.entries(e.contracts)) {
          if (!name.startsWith('pool:')) continue;
          const dead = (await this.read(e.chainId, pool, poolAbi, 'dead')) as boolean;
          if (dead) return { lifecycle: 'sunset', reason: 'pool has been wound down: no new deposits; withdrawals and ragequit still work' };
        }
      }
    } catch {
      return { lifecycle: 'unknown', reason: 'could not verify the deployment' };
    }
    return { lifecycle: 'active' };
  }

  public async supports(q: { chainId: number; asset: AssetId }): Promise<SupportResult> {
    assertChainAllowed(q.chainId);
    try {
      const c = await this.resolve(q.chainId, q.asset, { verifyCode: false, requireAlive: true });
      return { supported: true, minAmount: c.minimumDeposit };
    } catch (e) {
      return { supported: false, reason: e instanceof Error ? e.message : 'unsupported' };
    }
  }

  /* ---------- entry ---------- */

  public async quoteEntry(r: RouteRequest): Promise<EntryQuote> {
    assertChainAllowed(r.chainId);
    if (typeof r.amount !== 'bigint' || r.amount <= 0n || r.amount >= MAX_DEPOSIT) {
      return fail('INVALID_INPUT', 'deposit amount is out of range');
    }
    const start = this.d.startIndex ?? 0;
    const probes = this.d.maxProbes ?? 3;
    if (!Number.isSafeInteger(start) || start < 0) return fail('INVALID_INPUT', 'startIndex must be a non-negative integer');
    if (!Number.isSafeInteger(probes) || probes < 1 || probes > MAX_PROBES_LIMIT) {
      return fail('INVALID_INPUT', `maxProbes must be an integer in 1..${String(MAX_PROBES_LIMIT)}`);
    }
    if (!Number.isSafeInteger(start + probes)) {
      return fail('INVALID_INPUT', 'startIndex + maxProbes exceeds safe integer range');
    }
    const c = await this.resolve(r.chainId, r.asset, { verifyCode: true, requireAlive: true });
    if (r.amount < c.minimumDeposit) return fail('NOT_SUPPORTED', 'amount is below the pool minimum deposit');
    const feeAmount = feeFloor(r.amount, c.vettingFeeBps);
    let found: { index: number; precommitment: bigint } | undefined;
    for (let i = start; i < start + probes && found === undefined; i++) {
      const p = withEntropy(r.rootSeed, (e) => this.d.crypto.depositSecrets(e, c.scope, BigInt(i))).precommitment;
      assertFieldElement(p, 'precommitment', 'SDK_OUTPUT_REJECTED', true);
      const used = (await this.read(r.chainId, c.entrypoint, entrypointAbi, 'usedPrecommitments', [p])) as boolean;
      if (!used) found = { index: i, precommitment: p };
    }
    if (found === undefined) return fail('PRECOMMITMENT_EXHAUSTED', 'every probed deposit index is already used');
    return {
      routeId: 'privacy-pools',
      chainId: r.chainId,
      asset: r.asset,
      amount: r.amount,
      feeAmount,
      creditedAmount: r.amount - feeAmount,
      fee: { entryFeeBps: c.vettingFeeBps, exitFeeBps: null, relayerFeeBps: c.maxRelayFeeBps, source: 'Entrypoint.assetConfig (relayerFeeBps is the on-chain maximum)' },
      adapterData: {
        index: String(found.index),
        scope: c.scope.toString(),
        pool: c.pool,
        entrypoint: c.entrypoint,
        precommitment: found.precommitment.toString(),
      },
    };
  }

  private checkQuote(r: RouteRequest, q: EntryQuote): { entrypoint: Address; pool: Address; precommitment: bigint; scope: bigint; index: number } {
    if (q.routeId !== 'privacy-pools' || q.chainId !== r.chainId || q.asset !== r.asset || q.amount !== r.amount) return fail('INVALID_INPUT', 'quote does not match the request');
    const entry = this.entryFor(r.chainId);
    const entrypoint = assertNonZeroAddress(q.adapterData['entrypoint'], 'entrypoint');
    const pool = assertNonZeroAddress(q.adapterData['pool'], 'pool');
    const pinnedEntrypoint = entry.contracts['entrypoint'];
    const pinnedPool = entry.contracts[assetKey(r.asset)];
    if (pinnedEntrypoint === undefined || pinnedPool === undefined) return fail('MANIFEST_MISMATCH', 'manifest lacks the contracts of this quote');
    assertSameAddress('entrypoint', pinnedEntrypoint, entrypoint);
    assertSameAddress('pool', pinnedPool, pool);
    const precommitment = big(q.adapterData['precommitment'], 'precommitment', SNARK_SCALAR_FIELD - 1n);
    const scope = big(q.adapterData['scope'], 'scope', SNARK_SCALAR_FIELD - 1n);
    const indexBig = big(q.adapterData['index'], 'index', BigInt(Number.MAX_SAFE_INTEGER));
    return { entrypoint, pool, precommitment, scope, index: Number(indexBig) };
  }

  public async prepareEntry(r: RouteRequest, q: EntryQuote): Promise<PreparedTx[]> {
    assertChainAllowed(r.chainId);
    const from = assertNonZeroAddress(r.stealth.address, 'stealth.address');
    const signerAddr = assertNonZeroAddress(r.stealth.signer.address, 'stealth.signer.address');
    if (signerAddr.toLowerCase() !== from.toLowerCase()) return fail('DEPOSITOR_MISMATCH', 'signer is not the one-time address');
    if (typeof r.amount !== 'bigint' || r.amount <= 0n || r.amount > MAX_UINT256) return fail('INVALID_INPUT', 'amount out of range');
    if (r.asset !== 'native') assertNonZeroAddress(r.asset, 'asset');
    const k = this.checkQuote(r, q);
    // Re-checked here because this is the last step before signing; the quote may be old.
    const entry = this.entryFor(r.chainId);
    await verifyCodeHashes(this.d.chain, entry);
    await assertImplementation(this.d.chain, entry);
    if (r.asset === 'native') {
      const data = encodeFunctionData({ abi: entrypointAbi, functionName: 'deposit', args: [k.precommitment] });
      return [{ kind: 'deposit', from, to: k.entrypoint, data, value: r.amount, chainId: r.chainId, description: 'Deposit into Privacy Pools from your one-time address' }];
    }
    const approve = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [k.entrypoint, r.amount] });
    const deposit = encodeFunctionData({ abi: entrypointAbi, functionName: 'deposit', args: [r.asset, r.amount, k.precommitment] });
    return [
      { kind: 'approve', from, to: r.asset, data: approve, value: 0n, chainId: r.chainId, description: 'Approve exactly this amount to the Privacy Pools entrypoint' },
      { kind: 'deposit', from, to: k.entrypoint, data: deposit, value: 0n, chainId: r.chainId, description: 'Deposit into Privacy Pools from your one-time address' },
    ];
  }

  /**
   * EP-PP-3: after a deposit, returns an `approve(entrypoint, 0)` transaction only if allowance remains.
   *
   * @param chainId Chain.
   * @param token ERC-20 token.
   * @param owner S1.
   * @returns Zero or one transaction.
   */
  public async prepareAllowanceCleanup(chainId: number, token: Address, owner: Address): Promise<PreparedTx[]> {
    assertChainAllowed(chainId);
    const cleanToken = assertNonZeroAddress(token, 'token');
    const cleanOwner = assertNonZeroAddress(owner, 'owner');
    const entrypoint = this.entryFor(chainId).contracts['entrypoint'];
    if (entrypoint === undefined) return fail('MANIFEST_MISMATCH', 'manifest has no entrypoint');
    const left = (await this.read(chainId, cleanToken, erc20Abi, 'allowance', [cleanOwner, entrypoint])) as bigint;
    if (left === 0n) return [];
    return [{ kind: 'approve', from: cleanOwner, to: cleanToken, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [entrypoint, 0n] }), value: 0n, chainId, description: 'Reset the leftover allowance to zero' }];
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- async so that failures are rejections, never synchronous throws
  public async recordEntry(r: RouteRequest, q: EntryQuote, receipt: TxReceiptLike): Promise<PoolNote> {
    assertChainAllowed(r.chainId);
    if (receipt.status !== 'success') return fail('RECEIPT_INVALID', 'deposit transaction reverted');
    const stealthAddr = assertNonZeroAddress(r.stealth.address, 'stealth.address');
    const signerAddr = assertNonZeroAddress(r.stealth.signer.address, 'stealth.signer.address');
    if (receipt.from.toLowerCase() !== stealthAddr.toLowerCase() || signerAddr.toLowerCase() !== stealthAddr.toLowerCase()) {
      return fail('DEPOSITOR_MISMATCH', 'deposit was not sent from the one-time address');
    }
    if (!HEX_32.test(receipt.transactionHash)) return fail('RECEIPT_INVALID', 'invalid receipt transaction hash');
    const minConf = this.d.minConfirmations ?? 2;
    if (!Number.isSafeInteger(minConf) || minConf < 0) return fail('INVALID_INPUT', 'invalid minConfirmations');
    if (typeof receipt.confirmations !== 'number' || !Number.isFinite(receipt.confirmations) || receipt.confirmations < 0) {
      return fail('RECEIPT_INVALID', 'invalid receipt confirmations');
    }
    const k = this.checkQuote(r, q);
    const depositor = pad(stealthAddr.toLowerCase() as Hex, { size: 32 });
    const candidates = receipt.logs.filter(
      (l) => l.address.toLowerCase() === k.pool.toLowerCase() && l.topics[0]?.toLowerCase() === DEPOSITED_TOPIC.toLowerCase() && l.topics[1]?.toLowerCase() === depositor,
    );
    if (candidates.length === 0) return fail('RECEIPT_INVALID', 'no Deposited log from the pinned pool for this depositor');
    const decoded = candidates.map((l) => {
      try {
        return { log: l, ev: decodeEventLog({ abi: poolAbi, eventName: 'Deposited', data: l.data, topics: [...l.topics] as [Hex, Hex] }) };
      } catch {
        return fail('RECEIPT_INVALID', 'undecodable Deposited log');
      }
    });
    const matched = decoded.length === 1 ? decoded : decoded.filter((d) => d.ev.args._precommitmentHash === k.precommitment);
    if (matched.length !== 1) return fail('RECEIPT_INVALID', 'ambiguous or missing Deposited log for precommitment');
    const { log, ev } = matched[0]!;
    if (!Number.isSafeInteger(log.logIndex) || log.logIndex < 0) return fail('RECEIPT_INVALID', 'invalid logIndex');
    if (ev.args._precommitmentHash !== k.precommitment) return fail('RECEIPT_INVALID', 'deposit log does not match the derived precommitment');
    if (ev.args._value <= 0n || ev.args._value >= SNARK_SCALAR_FIELD || ev.args._value > r.amount) {
      return fail('RECEIPT_INVALID', 'committed value is invalid or exceeds the amount sent');
    }
    assertFieldElement(ev.args._label, 'Deposited._label', 'RECEIPT_INVALID', true);
    assertFieldElement(ev.args._commitment, 'Deposited._commitment', 'RECEIPT_INVALID', true);
    const secrets = withEntropy(r.rootSeed, (e) => ({
      dep: this.d.crypto.depositSecrets(e, k.scope, BigInt(k.index)),
    }));
    const c = this.d.crypto.commitment(ev.args._value, ev.args._label, secrets.dep.nullifier, secrets.dep.secret);
    assertFieldElement(c.hash, 'commitment', 'SDK_OUTPUT_REJECTED', true);
    assertFieldElement(c.nullifierHash, 'nullifierHash', 'SDK_OUTPUT_REJECTED', true);
    if (c.hash !== ev.args._commitment) return fail('RECEIPT_INVALID', 'derived commitment differs from the on-chain commitment');
    const w = withEntropy(r.rootSeed, (e) => this.d.crypto.withdrawalSecrets(e, ev.args._label, 0n));
    const data: PpNoteData = {
      v: 1, entrypoint: k.entrypoint, pool: k.pool, scope: k.scope, label: ev.args._label, value: ev.args._value,
      nullifier: secrets.dep.nullifier, secret: secrets.dep.secret, commitment: c.hash, nullifierHash: c.nullifierHash, index: k.index,
      newNullifier: w.nullifier, newSecret: w.secret,
    };
    return {
      noteId: computeNoteId('privacy-pools', r.chainId, receipt.transactionHash, log.logIndex),
      routeId: 'privacy-pools',
      chainId: r.chainId,
      asset: r.asset,
      depositedAmount: ev.args._value,
      depositor: stealthAddr,
      depositTx: receipt.transactionHash,
      depositBlock: receipt.blockNumber,
      state: receipt.confirmations >= minConf ? 'confirmed' : 'pending',
      adapterData: encodeNoteData(data),
      createdAt: roundToHour(Math.floor(this.clock() / 1000)),
    };
  }

  /* ---------- exit ---------- */

  private relayerUrls(entry: ManifestEntry): readonly string[] {
    const list = entry.relayers ?? [];
    if (this.d.relayerUrl !== undefined) return [this.d.relayerUrl];
    return list;
  }

  private client(entry: ManifestEntry, baseUrl: string, transport: ExitTransport): RelayerClient {
    return new RelayerClient({ transport, baseUrl, allowed: entry.relayers ?? [], allowCustomRelayer: this.d.allowCustomRelayer === true });
  }

  private encodeData(recipient: Address, feeRecipient: Address, bps: bigint): Hex {
    return encodeRelayData(recipient, feeRecipient, bps);
  }

  private checkNoteConsistency(n: PoolNote, d: PpNoteData, c: Ctx): void {
    assertSameAddress('pool', c.pool, d.pool);
    assertSameAddress('entrypoint', c.entrypoint, d.entrypoint);
    if (d.scope !== c.scope) fail('MANIFEST_MISMATCH', 'note scope differs from the pool scope');
    if (n.depositedAmount !== d.value || d.value <= 0n) fail('ACCOUNTING_MISMATCH', 'note amount does not match adapter data');
  }

  public async quoteExit(n: PoolNote, o: ExitOptions): Promise<ExitQuote> {
    assertChainAllowed(n.chainId);
    if (n.routeId !== 'privacy-pools') return fail('NOTE_STATE', 'note does not belong to privacy-pools');
    if (n.state !== 'confirmed') return fail('NOTE_STATE', 'note is not confirmed');
    const dest = assertNonZeroAddress(o.destination, 'destination');
    if (o.maxFeeBps !== undefined && (!Number.isInteger(o.maxFeeBps) || o.maxFeeBps < 0 || o.maxFeeBps > 10_000)) {
      return fail('INVALID_INPUT', 'maxFeeBps must be an integer in 0..10000');
    }
    const d = decodeNoteData(n.adapterData);
    const c = await this.resolve(n.chainId, n.asset, { verifyCode: true, requireAlive: false });
    this.checkNoteConsistency(n, d, c);
    if (o.selfBroadcast === true) {
      if (o.ackN3 !== true) return fail('ACK_REQUIRED', 'self-broadcast links the gas funding of the sending address to the destination (N3); acknowledge it first');
      return {
        noteId: n.noteId, routeId: 'privacy-pools', destination: dest, grossAmount: d.value, feeAmount: 0n, netAmount: d.value, feeBps: 0, via: 'self',
        expiresAt: Number.MAX_SAFE_INTEGER, destinationSeen: 'The relay transaction shows the destination, the amount and the gas-funding address on chain.',
        adapterData: { withdrawalData: this.encodeData(dest, dest, 0n) },
      };
    }
    const urls = this.relayerUrls(c.entry);
    if (urls.length === 0) return fail('RELAYER_NOT_ALLOWED', 'the manifest lists no relayer');
    let best: { url: string; fee: bigint } | undefined;
    for (const url of urls) {
      try {
        const det = await this.client(c.entry, url, this.d.transport).details(n.chainId, c.asset);
        if (urls.length > 1) {
          if (det.chainId !== undefined && det.chainId !== n.chainId) continue;
          if (det.assetAddress !== undefined && det.assetAddress.toLowerCase() !== c.asset.toLowerCase()) continue;
          if (det.minWithdrawAmount !== undefined && d.value < det.minWithdrawAmount) continue;
        }
        if ((best === undefined || det.feeBPS < best.fee) && det.feeBPS <= BigInt(c.maxRelayFeeBps)) best = { url, fee: det.feeBPS };
      } catch (e) {
        if (urls.length === 1) throw e;
      }
    }
    if (best === undefined) return fail('RELAYER_REJECTED', 'no relayer answered within the on-chain maximum fee');
    const client = this.client(c.entry, best.url, this.d.transport);
    const det = await client.details(n.chainId, c.asset);
    if (det.chainId !== undefined && det.chainId !== n.chainId) return fail('RELAYER_REJECTED', 'relayer details are for another chain');
    if (det.assetAddress !== undefined) assertSameAddress('relayer asset', c.asset, det.assetAddress);
    if (det.minWithdrawAmount !== undefined && d.value < det.minWithdrawAmount) return fail('NOT_SUPPORTED', 'amount is below the relayer minimum');
    if (det.feeBPS > BigInt(c.maxRelayFeeBps)) return fail('FEE_TOO_HIGH', 'relayer fee exceeds the pool maximum');
    const quote = await client.quote(n.chainId, d.value, c.asset, dest);
    const fc = quote.feeCommitment;
    if (fc === undefined) return fail('RELAYER_SCHEMA_DRIFT', 'relayer returned no fee commitment');
    if (quote.feeBPS > BigInt(c.maxRelayFeeBps)) return fail('FEE_TOO_HIGH', 'relayer fee exceeds the pool maximum');
    const capBps = o.maxFeeBps ?? DEFAULT_RELAY_FEE_CAP_BPS;
    if (quote.feeBPS > BigInt(capBps)) throw new RelayFeeAboveCapError(Number(quote.feeBPS), capBps);
    this.checkCommitment(fc, { value: d.value, asset: c.asset, dest, feeReceiver: det.feeReceiverAddress, bps: quote.feeBPS });
    const now = this.clock();
    if (!Number.isFinite(now) || !(fc.expiration > now)) return fail('RELAYER_REJECTED', 'quote already expired');
    const bps = Number(quote.feeBPS);
    const fee = feeFloor(d.value, bps);
    return {
      noteId: n.noteId, routeId: 'privacy-pools', destination: dest, grossAmount: d.value, feeAmount: fee, netAmount: d.value - fee, feeBps: bps, via: 'relayer',
      expiresAt: fc.expiration,
      destinationSeen: 'The relayer sees the destination, the amount and your network address (N4).',
      adapterData: {
        relayer: best.url, withdrawalData: fc.withdrawalData, expiration: String(fc.expiration), signed: fc.signedRelayerCommitment,
        asset: fc.asset, amount: fc.amount.toString(), feeReceiver: det.feeReceiverAddress, capBps: String(capBps),
      },
    };
  }

  /** EP-PP-8: the relayer must not be able to substitute the recipient, fee receiver or fee. */
  private checkCommitment(fc: FeeCommitment, w: { value: bigint; asset: Address; dest: Address; feeReceiver: Address; bps: bigint }): void {
    assertSameAddress('fee commitment asset', w.asset, fc.asset);
    if (fc.amount !== w.value || fc.extraGas) return fail('RELAYER_REJECTED', 'fee commitment is for another amount or requests extra gas');
    if (typeof fc.signedRelayerCommitment !== 'string' || !HEX_BYTES.test(fc.signedRelayerCommitment)) {
      return fail('RELAYER_SCHEMA_DRIFT', 'signedRelayerCommitment is malformed');
    }
    const { recipient: rec, feeRecipient: feeRec, relayFeeBPS: bps } = decodeRelayData(fc.withdrawalData, 'RELAYER_SCHEMA_DRIFT');
    if (rec.toLowerCase() !== w.dest.toLowerCase()) return fail('RELAYER_REJECTED', 'relayer substituted the recipient');
    if (feeRec.toLowerCase() !== w.feeReceiver.toLowerCase()) return fail('RELAYER_REJECTED', 'relayer substituted the fee receiver');
    if (bps !== w.bps) return fail('RELAYER_REJECTED', 'relayer substituted the fee');
    if (this.encodeData(w.dest, w.feeReceiver, w.bps).toLowerCase() !== fc.withdrawalData.toLowerCase()) {
      return fail('RELAYER_REJECTED', 'withdrawal data is not the canonical encoding');
    }
  }

  /**
   * State-tree leaves that include `commitment` where possible: from the indexer when their root is one the pool still
   * accepts, otherwise from a chunked log scan checked the same way.
   */
  private async stateLeaves(chainId: number, entry: ManifestEntry, pool: Address, scope: bigint, commitment: bigint): Promise<readonly bigint[]> {
    if (this.d.stateSource !== undefined) {
      try {
        const listed = assertDenseArray<bigint>(await this.d.stateSource.getStateLeaves(chainId, scope), 'state leaves', 'STATE_UNAVAILABLE');
        for (const leaf of listed) assertFieldElement(leaf, 'state leaf', 'STATE_UNAVAILABLE');
        if (listed.includes(commitment) && (await this.knownRoot(chainId, pool, this.d.crypto.merkleRoot(listed)))) return listed;
      } catch {
        // The indexer is only an accelerator: fall through to the chain.
      }
    }
    const { leaves, lastRoot } = await readStateLeaves(this.d.chain, chainId, pool, BigInt(entry.deploymentBlock ?? 0), SCAN_CHUNK);
    const emptyPool = leaves.length === 0 && (await this.read(chainId, pool, poolAbi, 'currentRoot')) === 0n;
    if (!emptyPool && !(await this.knownRoot(chainId, pool, lastRoot))) return fail('STATE_UNAVAILABLE', 'state leaves do not match a recent on-chain root; retry');
    return leaves;
  }

  private async proofInputs(n: PoolNote, c: Ctx, d: PpNoteData): Promise<{ stateLeaves: readonly bigint[]; aspLeaves: readonly bigint[] }> {
    const cached = await this.d.cache?.(n.noteId);
    if (cached !== undefined) {
      return decodeProofCache(cached);
    }
    const leaves = await this.stateLeaves(n.chainId, c.entry, c.pool, d.scope, d.commitment);
    const asp = await this.d.asp.getAssociationSet(n.chainId, d.scope);
    if (typeof asp !== 'object' || asp === null) return fail('ASP_UNAVAILABLE', 'association set is malformed');
    const aspLeaves = assertDenseArray<bigint>(asp.leaves, 'asp.leaves', 'ASP_UNAVAILABLE');
    for (const leaf of aspLeaves) assertFieldElement(leaf, 'asp leaf', 'ASP_UNAVAILABLE');
    return { stateLeaves: leaves, aspLeaves };
  }

  private async buildProof(n: PoolNote, d: PpNoteData, c: Ctx, withdrawalData: Hex): Promise<{ bundle: ProofBundle; withdrawal: { processooor: Address; data: Hex } }> {
    assertArtifactHashes(c.entry, await this.d.crypto.artifactDigests());
    const withdrawal = { processooor: c.entrypoint, data: withdrawalData };
    const inputs = await this.proofInputs(n, c, d);
    if (inputs.stateLeaves.length === 0 || inputs.stateLeaves.length > MAX_TREE_LEAVES) {
      return fail('STATE_UNAVAILABLE', 'state tree leaves are empty or exceed max depth');
    }
    if (!inputs.stateLeaves.includes(d.commitment)) {
      return fail('STATE_UNAVAILABLE', 'note commitment is missing from state tree leaves');
    }
    if (inputs.aspLeaves.length === 0 || inputs.aspLeaves.length > MAX_TREE_LEAVES) {
      return fail('ASP_UNAVAILABLE', 'association set is empty or exceeds max depth');
    }
    if (!inputs.aspLeaves.includes(d.label)) return fail('ASP_UNAVAILABLE', 'this deposit is not in the association set; use the emergency exit (ragequit)');
    const context = this.d.crypto.calculateContext(withdrawal, d.scope);
    assertFieldElement(context, 'context', 'PROOF_INVALID');
    const bundle = await this.d.crypto.proveWithdrawal({
      value: d.value, label: d.label, nullifier: d.nullifier, secret: d.secret, context, withdrawalAmount: d.value,
      stateLeaves: inputs.stateLeaves, aspLeaves: inputs.aspLeaves, newNullifier: d.newNullifier, newSecret: d.newSecret,
    });
    if (!(await this.d.crypto.verifyWithdrawal(bundle))) return fail('PROOF_INVALID', 'the withdrawal proof did not verify locally');
    const fp = formatProof(bundle, 8);
    const ps = fp.pubSignals;
    if (ps[1] !== d.nullifierHash || ps[2] !== d.value || ps[7] !== context || ps[4]! > BigInt(MAX_TREE_DEPTH) || ps[6]! > BigInt(MAX_TREE_DEPTH)) {
      return fail('PROOF_INVALID', 'proof public signals do not match the withdrawal');
    }
    // D6: cached inputs are held to the same on-chain checks as fresh ones.
    const aspRoot = (await this.read(n.chainId, c.entrypoint, entrypointAbi, 'latestRoot')) as bigint;
    assertFieldElement(aspRoot, 'aspRoot', 'ASP_UNAVAILABLE');
    if (ps[5] !== aspRoot) return fail('ASP_UNAVAILABLE', 'proof association root differs from Entrypoint.latestRoot');
    if (!(await this.knownRoot(n.chainId, c.pool, ps[3]!))) return fail('STATE_UNAVAILABLE', 'proof state root is not one the pool accepts');
    return { bundle, withdrawal };
  }

  public async executeExit(n: PoolNote, q: ExitQuote, t: ExitTransport): Promise<ExitResult> {
    assertChainAllowed(n.chainId);
    if (q.noteId !== n.noteId || q.routeId !== 'privacy-pools' || n.routeId !== 'privacy-pools') return fail('NOTE_STATE', 'quote belongs to another note');
    if (n.state !== 'confirmed') return fail('NOTE_STATE', 'note is not confirmed');
    if (q.via === 'self') return fail('NOT_SUPPORTED', 'use prepareSelfRelayExit for self-broadcast exits');
    const now = t.now();
    if (!Number.isFinite(now) || !Number.isSafeInteger(q.expiresAt) || now > q.expiresAt) {
      return fail('RELAYER_REJECTED', 'quote expired');
    }
    const dest = assertNonZeroAddress(q.destination, 'destination');
    const d = decodeNoteData(n.adapterData);
    const c = await this.resolve(n.chainId, n.asset, { verifyCode: true, requireAlive: false });
    this.checkNoteConsistency(n, d, c);
    if (!Number.isInteger(q.feeBps) || q.feeBps < 0 || q.feeBps > c.maxRelayFeeBps) {
      return fail('FEE_TOO_HIGH', 'quote fee exceeds pool maximum');
    }
    const ad = q.adapterData;
    const capBps = ad['capBps'] === undefined ? DEFAULT_RELAY_FEE_CAP_BPS : Number(big(ad['capBps'], 'capBps', 10_000n));
    if (q.feeBps > capBps) throw new RelayFeeAboveCapError(q.feeBps, capBps);
    const expBig = big(ad['expiration'], 'expiration', BigInt(Number.MAX_SAFE_INTEGER));
    const expiration = Number(expBig);
    if (expiration !== q.expiresAt) return fail('RELAYER_REJECTED', 'quote expiration mismatch');
    const fc: FeeCommitment = {
      expiration,
      withdrawalData: (ad['withdrawalData'] ?? '0x') as Hex,
      asset: assertNonZeroAddress(ad['asset'], 'asset'),
      signedRelayerCommitment: (ad['signed'] ?? '0x') as Hex,
      extraGas: false,
      amount: big(ad['amount'], 'amount'),
    };
    const feeReceiver = assertNonZeroAddress(ad['feeReceiver'], 'feeReceiver');
    this.checkCommitment(fc, { value: d.value, asset: c.asset, dest, feeReceiver, bps: BigInt(q.feeBps) });
    if (q.grossAmount !== d.value || q.feeAmount !== feeFloor(d.value, q.feeBps) || q.netAmount !== d.value - q.feeAmount) return fail('ACCOUNTING_MISMATCH', 'quote amounts are inconsistent');
    assertAccounting(d.value, q.netAmount, q.feeAmount);
    const { bundle, withdrawal } = await this.buildProof(n, d, c, fc.withdrawalData);
    const client = this.client(c.entry, ad['relayer'] ?? '', t);
    let commitment = fc;
    if (!(t.now() + QUOTE_MARGIN_MS < commitment.expiration)) {
      commitment = await this.requote(client, n.chainId, t, fc.withdrawalData, { value: d.value, asset: c.asset, dest, feeReceiver, bps: BigInt(q.feeBps) });
    }
    const res = await client.request({ chainId: n.chainId, scope: d.scope, withdrawal, proof: bundle.proof, publicSignals: bundle.publicSignals, feeCommitment: commitment });
    if (!res.success) return fail('RELAYER_REJECTED', `relayer refused the request${res.error === undefined ? '' : `: ${res.error.replace(/[^\x20-\x7e]/g, '?')}`}`);
    // D8: the relayer's word is not evidence. From here nothing may throw: the request was accepted.
    const spent = await this.isSpent(n.chainId, c.pool, d.nullifierHash).catch(() => false);
    return { noteId: n.noteId, txHash: res.txHash ?? null, destination: dest, exitedAmount: q.netAmount, feeAmount: q.feeAmount, newState: spent ? 'exited' : 'exiting' };
  }

  /**
   * D7: replaces a quote that expired while proving. The proof commits to `withdrawalData`, so it is reused only when
   * the new terms encode to exactly the same bytes; anything else needs the user's approval again.
   */
  private async requote(
    client: RelayerClient, chainId: number, t: ExitTransport, withdrawalData: Hex,
    w: { value: bigint; asset: Address; dest: Address; feeReceiver: Address; bps: bigint },
  ): Promise<FeeCommitment> {
    const quote = await client.quote(chainId, w.value, w.asset, w.dest);
    const fc = quote.feeCommitment;
    if (fc === undefined) return fail('RELAYER_REJECTED', 'the quote expired and the relayer offered no new one');
    this.checkCommitment(fc, w);
    if (quote.feeBPS !== w.bps || fc.withdrawalData.toLowerCase() !== withdrawalData.toLowerCase()) {
      return fail('RELAYER_REJECTED', 'the quote expired and the terms changed; request a new quote');
    }
    if (!(t.now() + QUOTE_MARGIN_MS < fc.expiration)) return fail('RELAYER_REJECTED', 'the replacement quote is already expiring');
    return fc;
  }

  /**
   * Self-relay exit (N3 acknowledged in {@link quoteExit}): builds `Entrypoint.relay` for a fresh, gas-funded address.
   *
   * @param n Note.
   * @param q Quote from `quoteExit` with `selfBroadcast` and `ackN3`.
   * @param from Address that will pay gas and send the transaction.
   * @returns One unsigned transaction.
   * @security Funding `from` links it to its funder (N3). The proof is verified locally before the transaction is returned.
   */
  public async prepareSelfRelayExit(n: PoolNote, q: ExitQuote, from: Address): Promise<PreparedTx[]> {
    assertChainAllowed(n.chainId);
    if (q.via !== 'self' || q.noteId !== n.noteId || n.routeId !== 'privacy-pools') return fail('NOTE_STATE', 'quote is not a self-broadcast quote for this note');
    const sender = assertNonZeroAddress(from, 'from');
    const dest = assertNonZeroAddress(q.destination, 'destination');
    const d = decodeNoteData(n.adapterData);
    const c = await this.resolve(n.chainId, n.asset, { verifyCode: true, requireAlive: false });
    this.checkNoteConsistency(n, d, c);
    const data = this.encodeData(dest, dest, 0n);
    if ((q.adapterData['withdrawalData'] ?? '').toLowerCase() !== data.toLowerCase()) {
      return fail('RELAYER_REJECTED', 'quote withdrawal data does not match the destination');
    }
    const { bundle, withdrawal } = await this.buildProof(n, d, c, data);
    const call = encodeFunctionData({ abi: entrypointAbi, functionName: 'relay', args: [withdrawal, formatProof(bundle, 8) as never, d.scope] });
    return [{ kind: 'exit', from: sender, to: c.entrypoint, data: call, value: 0n, chainId: n.chainId, description: 'Withdraw from Privacy Pools to your destination (self-broadcast)' }];
  }

  /**
   * D9: ragequit needs no ASP, relayer or withdraw circuit, and no check an Entrypoint upgrade could fail. The proof is
   * verified locally and the exact call simulated from the depositor before it is returned.
   */
  public async prepareEmergencyExit(n: PoolNote): Promise<PreparedTx[]> {
    const { d, entry, pool } = this.pinned(n);
    const depositor = assertNonZeroAddress(n.depositor, 'depositor');
    const pins = entry.artifactSha256 ?? {};
    if (!COMMITMENT_ARTIFACTS.every((f) => Object.hasOwn(pins, f))) return fail('ARTIFACT_HASH_MISMATCH', 'manifest does not pin the commitment artifacts');
    const commitmentPins = Object.fromEntries(COMMITMENT_ARTIFACTS.map((f) => [f, pins[f]!]));
    assertArtifactHashes({ ...entry, artifactSha256: commitmentPins }, await this.d.crypto.artifactDigests(['commitment']));
    const recorded = (await this.read(n.chainId, pool, poolAbi, 'depositors', [d.label])) as Address;
    if (recorded.toLowerCase() !== depositor.toLowerCase()) return fail('DEPOSITOR_MISMATCH', 'the pool records another depositor for this note');
    if (await this.isSpent(n.chainId, pool, d.nullifierHash)) return fail('NOTE_STATE', 'the note is already spent');
    const bundle = await this.d.crypto.proveRagequit({ value: d.value, label: d.label, nullifier: d.nullifier, secret: d.secret });
    if (!(await this.d.crypto.verifyRagequit(bundle))) return fail('PROOF_INVALID', 'the ragequit proof did not verify locally');
    const fp = formatProof(bundle, 4);
    const ps = fp.pubSignals;
    if (ps[0] !== d.commitment || ps[1] !== d.nullifierHash || ps[2] !== d.value || ps[3] !== d.label) {
      return fail('PROOF_INVALID', 'ragequit proof public signals do not match the note');
    }
    const data = encodeFunctionData({ abi: poolAbi, functionName: 'ragequit', args: [fp as never] });
    try {
      await this.d.chain.callFrom(n.chainId, depositor, pool, data);
    } catch {
      return fail('STATE_UNAVAILABLE', 'the ragequit call reverted or could not be simulated; nothing was prepared');
    }
    return [
      { kind: 'ragequit', from: depositor, to: pool, data, value: 0n, chainId: n.chainId, description: 'Emergency exit (ragequit): return the funds to the one-time address that deposited them (public)' },
    ];
  }

  /** Decodes a note and checks it against the manifest alone, so it works even if the Entrypoint drops the pool. */
  private pinned(n: PoolNote): { d: PpNoteData; entry: ManifestEntry; pool: Address } {
    assertChainAllowed(n.chainId);
    if (n.routeId !== 'privacy-pools') return fail('NOTE_STATE', 'note does not belong to privacy-pools');
    const d = decodeNoteData(n.adapterData);
    if (n.depositedAmount !== d.value || d.value <= 0n) return fail('ACCOUNTING_MISMATCH', 'note amount does not match adapter data');
    const entry = this.entryFor(n.chainId);
    const pool = entry.contracts[assetKey(n.asset)];
    const entrypoint = entry.contracts['entrypoint'];
    if (pool === undefined || entrypoint === undefined) return fail('MANIFEST_MISMATCH', 'manifest has no pool for this note');
    assertSameAddress('pool', pool, d.pool);
    assertSameAddress('entrypoint', entrypoint, d.entrypoint);
    return { d, entry, pool };
  }

  /* ---------- reconciliation ---------- */

  /**
   * D8: what the chain says about a note. `spent` means a withdrawal or ragequit happened; `inStateTree` means the
   * deposit is in the pool's tree.
   */
  public async noteEvidence(n: PoolNote): Promise<{ spent: boolean; inStateTree: boolean }> {
    const { d, entry, pool } = this.pinned(n);
    const spent = await this.isSpent(n.chainId, pool, d.nullifierHash);
    const leaves = await this.stateLeaves(n.chainId, entry, pool, d.scope, d.commitment);
    return { spent, inStateTree: leaves.includes(d.commitment) };
  }

  /**
   * The ASP's review of this note's deposit, found by filtering the whole deposit list locally (the ASP is never asked
   * about one deposit). `not-listed` when the ASP has not indexed it.
   */
  public async depositReview(n: PoolNote): Promise<DepositReview | 'not-listed'> {
    const { d } = this.pinned(n);
    if (this.d.history === undefined) return fail('ASP_UNAVAILABLE', 'no ASP deposit list is configured');
    const precommitment = this.d.crypto.precommitment(d.nullifier, d.secret);
    const all = await this.d.history.getDeposits(n.chainId, d.scope);
    const status = all.find((x) => x.precommitment === precommitment)?.reviewStatus ?? 'not-listed';
    return status === 'unrecognised' ? fail('ASP_UNAVAILABLE', 'the ASP reports a review status this version does not know') : status;
  }

  /* ---------- recovery ---------- */

  public async *recover(seed: SecretBox, scan: ScanContext): AsyncIterable<PoolNote> {
    assertChainAllowed(scan.chainId);
    if (typeof scan.fromBlock !== 'bigint' || scan.fromBlock < 0n) return fail('INVALID_INPUT', 'fromBlock must be non-negative');
    if (scan.toBlock !== undefined && (typeof scan.toBlock !== 'bigint' || scan.toBlock < scan.fromBlock)) {
      return fail('INVALID_INPUT', 'toBlock must be >= fromBlock');
    }
    const mine = new Set(scan.stealthAddresses.map((a) => assertNonZeroAddress(a, 'stealthAddress').toLowerCase()));
    const entry = this.entryFor(scan.chainId);
    const head = scan.toBlock ?? (await scan.chain.getBlockNumber(scan.chainId));
    for (const [name, pool] of Object.entries(entry.contracts)) {
      if (!name.startsWith('pool:')) continue;
      const asset: AssetId = name === 'pool:native' ? 'native' : getAddress(name.slice(5));
      const entrypoint = entry.contracts['entrypoint'];
      if (entrypoint === undefined) return fail('MANIFEST_MISMATCH', 'manifest has no entrypoint');
      const scope = (await this.read(scan.chainId, pool, poolAbi, 'SCOPE')) as bigint;
      assertFieldElement(scope, 'pool scope', 'STATE_UNAVAILABLE', true);
      const logs = [];
      for (const depositor of mine) {
        for (let from = scan.fromBlock; from <= head; from += SCAN_CHUNK) {
          const to = from + SCAN_CHUNK - 1n > head ? head : from + SCAN_CHUNK - 1n;
          logs.push(...(await scan.chain.getLogs(scan.chainId, { address: pool, topics: [DEPOSITED_TOPIC, pad(depositor as Hex, { size: 32 })], fromBlock: from, toBlock: to })));
        }
      }
      const spent = new Set<bigint>();
      const quit = new Set<bigint>();
      for (let from = scan.fromBlock; from <= head; from += SCAN_CHUNK) {
        const to = from + SCAN_CHUNK - 1n > head ? head : from + SCAN_CHUNK - 1n;
        for (const l of await scan.chain.getLogs(scan.chainId, { address: pool, topics: [WITHDRAWN_TOPIC], fromBlock: from, toBlock: to })) {
          try {
            spent.add(decodeEventLog({ abi: poolAbi, eventName: 'Withdrawn', data: l.data, topics: [...l.topics] as [Hex, Hex] }).args._spentNullifier);
          } catch {
            return fail('STATE_UNAVAILABLE', 'undecodable Withdrawn log');
          }
        }
        for (const l of await scan.chain.getLogs(scan.chainId, { address: pool, topics: [RAGEQUIT_TOPIC], fromBlock: from, toBlock: to })) {
          try {
            quit.add(decodeEventLog({ abi: poolAbi, eventName: 'Ragequit', data: l.data, topics: [...l.topics] as [Hex, Hex] }).args._label);
          } catch {
            return fail('STATE_UNAVAILABLE', 'undecodable Ragequit log');
          }
        }
      }
      const byPre = new Map<bigint, { log: (typeof logs)[number]; ev: { _commitment: bigint; _label: bigint; _value: bigint; _depositor: Address } }>();
      for (const log of logs) {
        let ev;
        try {
          ev = decodeEventLog({ abi: poolAbi, eventName: 'Deposited', data: log.data, topics: [...log.topics] as [Hex, Hex] });
        } catch {
          return fail('STATE_UNAVAILABLE', 'undecodable Deposited log');
        }
        const prev = byPre.get(ev.args._precommitmentHash);
        const curBlock = log.blockNumber ?? 0n;
        const prevBlock = prev?.log.blockNumber ?? 0n;
        if (
          prev === undefined ||
          curBlock < prevBlock ||
          (curBlock === prevBlock && log.logIndex < prev.log.logIndex)
        ) {
          byPre.set(ev.args._precommitmentHash, { log, ev: ev.args });
        }
      }
      let misses = 0;
      for (let i = 0; misses < GAP_LIMIT; i++) {
        const dep = withEntropy(seed, (e) => this.d.crypto.depositSecrets(e, scope, BigInt(i)));
        const hit = byPre.get(dep.precommitment);
        if (hit === undefined) {
          misses += 1;
          continue;
        }
        misses = 0;
        if (
          hit.ev._value <= 0n || hit.ev._value >= SNARK_SCALAR_FIELD ||
          hit.ev._label <= 0n || hit.ev._label >= SNARK_SCALAR_FIELD ||
          hit.ev._commitment <= 0n || hit.ev._commitment >= SNARK_SCALAR_FIELD ||
          !isAddress(hit.ev._depositor, { strict: false })
        ) {
          continue;
        }
        const c = this.d.crypto.commitment(hit.ev._value, hit.ev._label, dep.nullifier, dep.secret);
        assertFieldElement(c.hash, 'commitment', 'SDK_OUTPUT_REJECTED', true);
        assertFieldElement(c.nullifierHash, 'nullifierHash', 'SDK_OUTPUT_REJECTED', true);
        if (c.hash !== hit.ev._commitment) continue;
        const w = withEntropy(seed, (e) => this.d.crypto.withdrawalSecrets(e, hit.ev._label, 0n));
        const data: PpNoteData = {
          v: 1, entrypoint, pool, scope, label: hit.ev._label, value: hit.ev._value, nullifier: dep.nullifier, secret: dep.secret, commitment: c.hash,
          nullifierHash: c.nullifierHash, index: i, newNullifier: w.nullifier, newSecret: w.secret,
        };
        const txHash = hit.log.transactionHash;
        if (txHash === undefined || !HEX_32.test(txHash)) return fail('RECEIPT_INVALID', 'log without transaction hash');
        if (!Number.isSafeInteger(hit.log.logIndex) || hit.log.logIndex < 0) return fail('RECEIPT_INVALID', 'log with invalid index');
        yield {
          noteId: computeNoteId('privacy-pools', scan.chainId, txHash, hit.log.logIndex),
          routeId: 'privacy-pools',
          chainId: scan.chainId,
          asset,
          depositedAmount: hit.ev._value,
          depositor: getAddress(hit.ev._depositor),
          depositTx: txHash,
          depositBlock: hit.log.blockNumber ?? 0n,
          state: quit.has(hit.ev._label) ? 'ragequit' : spent.has(c.nullifierHash) ? 'exited' : 'confirmed',
          adapterData: encodeNoteData(data),
          createdAt: 0,
        };
      }
    }
  }
}

/**
 * Mirrors the SDK's `ContractInteractionsService.formatProof`: the G2 coordinates of `pB` are swapped for Solidity.
 *
 * @param p Proof bundle.
 * @param nSignals Expected public signal count (8 for withdrawals, 4 for ragequit).
 * @throws ExternalPoolError PROOF_INVALID when the shape or BN254 field bounds are wrong.
 */
export function formatProof(p: ProofBundle, nSignals: 4 | 8): { pA: [bigint, bigint]; pB: [[bigint, bigint], [bigint, bigint]]; pC: [bigint, bigint]; pubSignals: bigint[] } {
  let aRaw: unknown;
  let bRaw: unknown;
  let cRaw: unknown;
  let psRaw: unknown;
  try {
    if (typeof p !== 'object' || p === null) return fail('PROOF_INVALID', 'proof has an unexpected shape');
    const pr = p.proof;
    if (typeof pr !== 'object' || pr === null) return fail('PROOF_INVALID', 'proof has an unexpected shape');
    aRaw = pr.pi_a;
    bRaw = pr.pi_b;
    cRaw = pr.pi_c;
    psRaw = p.publicSignals;
  } catch {
    return fail('PROOF_INVALID', 'proof has an unexpected shape');
  }
  const dense = (arr: unknown): readonly string[] => {
    try {
      return assertDenseArray<string>(arr, 'proof array', 'PROOF_INVALID');
    } catch {
      return fail('PROOF_INVALID', 'proof has an unexpected shape');
    }
  };
  const a = dense(aRaw);
  const b = assertDenseArray<readonly string[]>(bRaw, 'pi_b', 'PROOF_INVALID');
  const cc = dense(cRaw);
  const ps = dense(psRaw);
  if (a.length < 2 || b.length < 2 || cc.length < 2 || ps.length !== nSignals) {
    return fail('PROOF_INVALID', 'proof has an unexpected shape');
  }
  const b0 = dense(b[0]);
  const b1 = dense(b[1]);
  if (b0.length < 2 || b1.length < 2) return fail('PROOF_INVALID', 'proof has an unexpected shape');

  const parseEl = (s: unknown, max: bigint): bigint => {
    try {
      return parseCanonicalUint(s, 'proof element', 'PROOF_INVALID', max);
    } catch {
      return fail('PROOF_INVALID', 'proof element is not a decimal integer in the BN254 field');
    }
  };
  const coord = (s: unknown): bigint => parseEl(s, BN254_BASE_FIELD - 1n);
  const sig = (s: unknown): bigint => parseEl(s, SNARK_SCALAR_FIELD - 1n);

  return {
    pA: [coord(a[0]), coord(a[1])],
    pB: [[coord(b0[1]), coord(b0[0])], [coord(b1[1]), coord(b1[0])]],
    pC: [coord(cc[0]), coord(cc[1])],
    pubSignals: ps.map(sig),
  };
}
