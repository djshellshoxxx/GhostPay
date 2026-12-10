import type { ChainConfig } from './config/chains.js';
import { fail } from './errors.js';
import { MAX_PLAUSIBLE_HEAD } from './logs.js';
import { parseQuantity, type RpcClient } from './rpc.js';
import type { Hex } from './types.js';

/**
 * Finality of one inclusion (EVM-1, `docs/research/2026-11-03-claude-handoff/01-evm-payment-correctness.md`).
 *
 * Three facts are kept apart and never merged into one unlabelled "confirmed":
 * - inclusion: the block hash at the inclusion height is canonical on the asked node;
 * - GhostPay's accepted depth: `head - height + 1` reaches the chain table's `finalityDepth` (an application policy);
 * - the protocol marker: the node's `finalized` (or `safe`) block is at or above the inclusion height.
 *
 * `final` needs both the depth and the `finalized` marker. A node that cannot answer the `finalized` tag (an error or
 * `null`, as the execution API allows) gives at most `accepted`, labelled `protocol: 'unavailable'`. Every answer here
 * still comes from RPC nodes: agreement between providers is consistency, not proof of the chain.
 */

/** A chain's declared policy. */
export interface FinalityPolicy {
  readonly chainId: number;
  /** GhostPay's accepted confirmation depth, at least 1. Not a consensus finality marker. */
  readonly depth: number;
}

/** The block an event or transaction was observed in. */
export interface InclusionRef {
  readonly blockNumber: bigint;
  readonly blockHash: Hex;
}

/** Ordered from weakest to strongest; `unknown` and `reorged` sit outside the order. */
export type FinalityStatus = 'unknown' | 'reorged' | 'included' | 'accepted' | 'final';

/**
 * The protocol marker covering the inclusion: `finalized`, else `safe`, else `none` (`none` also when the `safe` tag
 * gave no answer: only a covering marker is ever reported). `unavailable` when there is no usable `finalized` block:
 * an unsupported tag, none yet, a failed read, or markers dropped as skewed against the head. Nothing is then said.
 */
export type ProtocolMarker = 'unavailable' | 'none' | 'safe' | 'finalized';

/** Why an assessment is `unknown` or `reorged`. */
export type FinalityReason =
  | 'reorged'
  | 'block-missing'
  | 'changed-during-read'
  | 'head-behind-inclusion'
  | 'implausible-head'
  | 'malformed-marker'
  | 'marker-contradiction'
  | 'rpc-error'
  | 'providers-disagree'
  | 'no-providers';

export interface FinalityAssessment {
  readonly status: FinalityStatus;
  readonly inclusion: InclusionRef;
  /** `head - height + 1` while canonical; `0n` when `unknown` or `reorged`. */
  readonly confirmations: bigint;
  readonly requiredDepth: number;
  readonly protocol: ProtocolMarker;
  readonly reason?: FinalityReason;
}

/** A tag block (`finalized`/`safe`) after strict validation. */
export interface TaggedBlock {
  readonly number: bigint;
  readonly hash: Hex;
}

/** Options for {@link assessInclusion}. */
export interface AssessOptions {
  /** Cancels the assessment: no request is sent after it fires and the abort reason is thrown. */
  readonly signal?: AbortSignal;
}

const HASH = /^0x[0-9a-f]{64}$/;
const STATUS_RANK: Readonly<Record<'included' | 'accepted' | 'final', number>> = { included: 0, accepted: 1, final: 2 };
const MARKER_RANK: Readonly<Record<ProtocolMarker, number>> = { unavailable: 0, none: 1, safe: 2, finalized: 3 };

/**
 * The declared policy for a chain table entry.
 *
 * @throws {ChainAdapterError} `INVALID_INPUT` when the depth is not a positive safe integer.
 */
export function finalityPolicy(chain: ChainConfig): FinalityPolicy {
  const policy = { chainId: chain.chainId, depth: chain.finalityDepth };
  checkPolicy(policy);
  return policy;
}

function checkPolicy(p: FinalityPolicy): void {
  if (!Number.isSafeInteger(p.depth) || p.depth < 1) fail('INVALID_INPUT', 'finality depth must be a positive integer');
}

function checkInclusion(i: InclusionRef): void {
  if (typeof i.blockNumber !== 'bigint' || i.blockNumber < 0n || i.blockNumber > MAX_PLAUSIBLE_HEAD) fail('INVALID_INPUT', 'invalid inclusion height');
  if (typeof i.blockHash !== 'string' || !HASH.test(i.blockHash)) fail('INVALID_INPUT', 'inclusion hash must be 32 lower-case hex bytes');
}

/**
 * Strictly parses an `eth_getBlockByNumber` answer for a tag.
 *
 * @returns The block, or `null` when the node returned `null` (tag not resolvable).
 * @throws {ChainAdapterError} `RPC_FAILURE` for anything but a canonical quantity and a lower-case 32-byte hash.
 */
export function parseTaggedBlock(raw: unknown): TaggedBlock | null {
  if (raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) return fail('RPC_FAILURE', 'malformed tag block');
  const o = raw as Record<string, unknown>;
  const number = parseQuantity(o['number']);
  const hash = o['hash'];
  if (number > MAX_PLAUSIBLE_HEAD) return fail('RPC_FAILURE', 'implausible tag block');
  if (typeof hash !== 'string' || !HASH.test(hash)) return fail('RPC_FAILURE', 'malformed tag block hash');
  return { number, hash: hash as Hex };
}

class Unknown extends Error {
  public constructor(public readonly reason: FinalityReason) {
    super(reason);
  }
}

const unknownOf = (inclusion: InclusionRef, policy: FinalityPolicy, reason: FinalityReason): FinalityAssessment =>
  ({ status: reason === 'reorged' ? 'reorged' : 'unknown', inclusion, confirmations: 0n, requiredDepth: policy.depth, protocol: 'unavailable', reason });

/**
 * Assesses one inclusion on one node.
 *
 * @remarks Reads, in this order: the block at the height, `finalized`, `safe` (only when `finalized` does not cover
 * the height), the head, and the block at the height again. The fixed order makes an honest node's answers
 * monotone (head is read after the markers), so `finalized <= safe <= head` should hold; when it does not (backends
 * behind one endpoint can be skewed) the markers are dropped and only the depth counts. A malformed marker, a marker
 * naming another block at the height, a head outside `[height, MAX_PLAUSIBLE_HEAD]`, a block that changes between the
 * two reads, or a failed block/head read gives `unknown`. A different canonical hash gives
 * `reorged`. A cancelled signal is thrown, never turned into a status.
 *
 * @param client Verified client; must be on `policy.chainId`.
 * @param inclusion Height and hash the evidence names.
 * @param policy Declared policy, e.g. {@link finalityPolicy}.
 * @param opts Options.
 * @throws {ChainAdapterError} `CHAIN_MISMATCH`, `INVALID_INPUT`; the signal's reason when cancelled.
 */
export async function assessInclusion(client: RpcClient, inclusion: InclusionRef, policy: FinalityPolicy, opts: AssessOptions = {}): Promise<FinalityAssessment> {
  checkPolicy(policy);
  checkInclusion(inclusion);
  if (client.chainId !== policy.chainId) fail('CHAIN_MISMATCH', 'client and finality policy target different chains');
  const { signal } = opts;
  signal?.throwIfAborted();
  const step = async <T>(read: () => Promise<T>): Promise<T> => {
    try {
      const value = await read();
      signal?.throwIfAborted();
      return value;
    } catch (e) {
      signal?.throwIfAborted();
      throw e;
    }
  };
  const marker = async (name: 'finalized' | 'safe'): Promise<TaggedBlock | null> => {
    let raw: unknown;
    try {
      raw = await step(() => client.request('eth_getBlockByNumber', [name, false]));
    } catch {
      signal?.throwIfAborted();
      return null; // An unsupported or failed tag read says nothing, so it can never add coverage.
    }
    try {
      return parseTaggedBlock(raw);
    } catch {
      throw new Unknown('malformed-marker');
    }
  };
  const blockHashAt = async (): Promise<Hex | null> => {
    try {
      const block = await step(() => client.getBlock(inclusion.blockNumber));
      return block === null ? null : (block.hash.toLowerCase() as Hex);
    } catch {
      signal?.throwIfAborted();
      throw new Unknown('rpc-error');
    }
  };
  try {
    const first = await blockHashAt();
    if (first === null) throw new Unknown('block-missing');
    if (first !== inclusion.blockHash) throw new Unknown('reorged');
    const finalized = await marker('finalized');
    const covered = (m: TaggedBlock | null): boolean => m !== null && m.number >= inclusion.blockNumber;
    const safe = finalized === null || covered(finalized) ? null : await marker('safe');
    let head: bigint;
    try {
      head = await step(() => client.blockNumber());
    } catch {
      signal?.throwIfAborted();
      throw new Unknown('rpc-error');
    }
    if (await blockHashAt() !== first) throw new Unknown('changed-during-read');
    if (head > MAX_PLAUSIBLE_HEAD) throw new Unknown('implausible-head');
    if (head < inclusion.blockNumber) throw new Unknown('head-behind-inclusion');
    // A marker naming another block at the inclusion height contradicts the inclusion itself.
    for (const m of [finalized, safe]) {
      if (m !== null && m.number === inclusion.blockNumber && m.hash !== inclusion.blockHash) throw new Unknown('marker-contradiction');
    }
    // Skew between backends behind one endpoint (a marker above the head, safe below finalized) makes the markers
    // unusable, not the inclusion: they are dropped, which can only lower the answer.
    let fin = finalized;
    let saf = safe;
    if (fin !== null && fin.number > head) {
      fin = null;
      saf = null;
    }
    if (saf !== null && saf.number > head) saf = null;
    if (fin !== null && saf !== null && saf.number < fin.number) {
      fin = null;
      saf = null;
    }
    const protocol: ProtocolMarker = fin === null ? 'unavailable' : covered(fin) ? 'finalized' : covered(saf) ? 'safe' : 'none';
    const confirmations = head - inclusion.blockNumber + 1n;
    const deep = confirmations >= BigInt(policy.depth);
    const status: FinalityStatus = !deep ? 'included' : protocol === 'finalized' ? 'final' : 'accepted';
    return { status, inclusion, confirmations, requiredDepth: policy.depth, protocol };
  } catch (e) {
    signal?.throwIfAborted();
    if (e instanceof Unknown) return unknownOf(inclusion, policy, e.reason);
    /* v8 ignore next -- every read above maps its own failures to Unknown; this only rethrows a defect */
    throw e;
  }
}

/**
 * Combines one assessment per provider (each from {@link assessInclusion}; inputs are not re-validated) into the
 * weakest answer: any `unknown` is `unknown`; `reorged` only when all
 * agree; a mix of `reorged` and canonical is `unknown` (`providers-disagree`); otherwise the lowest status, depth and
 * marker. The most permissive answer is never chosen.
 *
 * @throws {ChainAdapterError} `INVALID_INPUT` when the list is empty or the assessments are about different inclusions
 *   or policies.
 */
export function combineAssessments(list: readonly FinalityAssessment[]): FinalityAssessment {
  const first = list[0];
  if (first === undefined) return fail('INVALID_INPUT', 'no assessments to combine');
  for (const a of list) {
    if (a.inclusion.blockNumber !== first.inclusion.blockNumber || a.inclusion.blockHash !== first.inclusion.blockHash || a.requiredDepth !== first.requiredDepth) {
      fail('INVALID_INPUT', 'assessments describe different inclusions or policies');
    }
  }
  const policy = { chainId: 0, depth: first.requiredDepth };
  const unknown = list.find((a) => a.status === 'unknown');
  if (unknown !== undefined) return unknownOf(first.inclusion, policy, unknown.reason ?? 'rpc-error');
  const reorged = list.filter((a) => a.status === 'reorged').length;
  if (reorged === list.length) return unknownOf(first.inclusion, policy, 'reorged');
  if (reorged > 0) return unknownOf(first.inclusion, policy, 'providers-disagree');
  let weakest = first;
  let confirmations = first.confirmations;
  let protocol = first.protocol;
  for (const a of list) {
    if (STATUS_RANK[a.status as keyof typeof STATUS_RANK] < STATUS_RANK[weakest.status as keyof typeof STATUS_RANK]) weakest = a;
    if (a.confirmations < confirmations) confirmations = a.confirmations;
    if (MARKER_RANK[a.protocol] < MARKER_RANK[protocol]) protocol = a.protocol;
  }
  return { status: weakest.status, inclusion: first.inclusion, confirmations, requiredDepth: first.requiredDepth, protocol };
}

/**
 * Assesses the inclusion on each provider in turn and combines the answers with {@link combineAssessments}. Stops at
 * the first `unknown` answer (the combination cannot rise above it); a `reorged` answer does not stop it, so a single
 * provider cannot make the others' canonical answers look like an agreed reorganization. Only pass providers the user's
 * network settings allow: every extra provider learns which block is being checked.
 *
 * @throws {ChainAdapterError} `CHAIN_MISMATCH` (checked for all providers before any request), `INVALID_INPUT`; the
 *   signal's reason when cancelled.
 */
export async function assessInclusionAcross(clients: readonly RpcClient[], inclusion: InclusionRef, policy: FinalityPolicy, opts: AssessOptions = {}): Promise<FinalityAssessment> {
  checkPolicy(policy);
  checkInclusion(inclusion);
  if (clients.some((c) => c.chainId !== policy.chainId)) fail('CHAIN_MISMATCH', 'client and finality policy target different chains');
  if (clients.length === 0) return unknownOf(inclusion, policy, 'no-providers');
  const out: FinalityAssessment[] = [];
  for (const client of clients) {
    const a = await assessInclusion(client, inclusion, policy, opts);
    out.push(a);
    if (a.status === 'unknown') break;
  }
  return combineAssessments(out);
}
