import { assertChainAllowed, fail, type ChainReader } from '@ghostpay/external-pools';
import { decodeEventLog, toEventSelector, type Address } from 'viem';
import { poolAbi } from './abi.js';
import {
  SNARK_SCALAR_FIELD,
  assertDenseArray,
  assertFieldElement,
  assertNonZeroAddress,
  assertSafePlainObject,
  cloneRegularUint8Array,
  parseCanonicalUint,
  parseSafeJson,
} from './validate.js';

const LEAF_TOPIC = toEventSelector('LeafInserted(uint256 _index, uint256 _leaf, uint256 _root)');
const MAX_CACHE_BYTES = 16 * 1024 * 1024;

/**
 * Reads the pool's state-tree leaves from `LeafInserted` logs (chunked), checks that their indexes are contiguous from 1
 * (the event reports the tree size after insertion) and returns them with the root after the last insertion.
 *
 * @param chain Read-only chain access.
 * @param chainId Chain.
 * @param pool Pool contract (from the pinned manifest).
 * @param fromBlock First block to scan (the manifest deployment block).
 * @param chunk Blocks per `eth_getLogs` request (default 10 000, the SDK's default chunk size).
 * @throws ExternalPoolError STATE_UNAVAILABLE on gaps or duplicate indexes; chain errors propagate.
 * @security The caller MUST compare `lastRoot` with `pool.currentRoot()` (on-chain) before trusting the leaves.
 */
export async function readStateLeaves(
  chain: ChainReader,
  chainId: number,
  pool: Address,
  fromBlock: bigint,
  chunk = 10_000n,
): Promise<{ leaves: bigint[]; lastRoot: bigint }> {
  assertChainAllowed(chainId);
  const poolAddr = assertNonZeroAddress(pool, 'pool');
  if (typeof fromBlock !== 'bigint' || fromBlock < 0n) return fail('INVALID_INPUT', 'fromBlock must be a non-negative bigint');
  if (typeof chunk !== 'bigint' || chunk <= 0n) return fail('INVALID_INPUT', 'chunk must be a positive bigint');

  const head = await chain.getBlockNumber(chainId);
  const byIndex = new Map<bigint, { leaf: bigint; root: bigint }>();
  for (let from = fromBlock; from <= head; from += chunk) {
    const to = from + chunk - 1n > head ? head : from + chunk - 1n;
    const logs = await chain.getLogs(chainId, { address: poolAddr, topics: [LEAF_TOPIC], fromBlock: from, toBlock: to });
    for (const l of logs) {
      const rawTopics: unknown = l.topics;
      const topics = Array.isArray(rawTopics) ? (rawTopics as readonly unknown[]) : undefined;
      const topic0 = topics?.[0];
      if (
        typeof l.address !== 'string' ||
        l.address.toLowerCase() !== poolAddr.toLowerCase() ||
        topics === undefined ||
        typeof topic0 !== 'string' ||
        topic0.toLowerCase() !== LEAF_TOPIC.toLowerCase()
      ) {
        return fail('STATE_UNAVAILABLE', 'unexpected log returned for LeafInserted');
      }
      let a: { _index: bigint; _leaf: bigint; _root: bigint } | undefined;
      try {
        const ev = decodeEventLog({ abi: poolAbi, eventName: 'LeafInserted', data: l.data, topics: [...(topics as readonly `0x${string}`[])] as [`0x${string}`] });
        a = ev.args;
      } catch {
        return fail('STATE_UNAVAILABLE', 'undecodable LeafInserted log');
      }
      if (a === undefined) return fail('STATE_UNAVAILABLE', 'undecodable LeafInserted log');
      if (a._index < 1n) return fail('STATE_UNAVAILABLE', 'invalid LeafInserted index');
      assertFieldElement(a._leaf, 'LeafInserted._leaf', 'STATE_UNAVAILABLE');
      assertFieldElement(a._root, 'LeafInserted._root', 'STATE_UNAVAILABLE');
      if (byIndex.has(a._index)) return fail('STATE_UNAVAILABLE', 'duplicate leaf index in logs');
      byIndex.set(a._index, { leaf: a._leaf, root: a._root });
    }
  }
  const leaves: bigint[] = [];
  let lastRoot = 0n;
  // `State._insert` emits `LeafInserted(_merkleTree.size, ...)` AFTER the insertion, so the first leaf has _index 1
  // (verified against the real contract on anvil, upstream commit d494b63).
  for (let i = 1n; i <= BigInt(byIndex.size); i++) {
    const e = byIndex.get(i);
    if (e === undefined) return fail('STATE_UNAVAILABLE', 'gap in state tree leaves');
    leaves.push(e.leaf);
    lastRoot = e.root;
  }
  return { leaves, lastRoot };
}

/** Offline proof inputs cached in the vault (EP-VAULT-5). */
export interface ProofCache {
  readonly stateLeaves: readonly bigint[];
  readonly aspLeaves: readonly bigint[];
}

/** @returns Bytes for `Vault.putCache`. */
export function encodeProofCache(c: ProofCache): Uint8Array {
  const obj = assertSafePlainObject(c, 'proof cache');
  for (const k of Object.keys(obj)) {
    if (k !== 'stateLeaves' && k !== 'aspLeaves') return fail('INVALID_INPUT', `unexpected field ${k}`);
  }
  const s = assertDenseArray<bigint>(obj['stateLeaves'], 'stateLeaves').map((v) => assertFieldElement(v, 'stateLeaf').toString());
  const a = assertDenseArray<bigint>(obj['aspLeaves'], 'aspLeaves').map((v) => assertFieldElement(v, 'aspLeaf').toString());
  return new TextEncoder().encode(JSON.stringify({ v: 1, s, a }));
}

/**
 * @param bytes Bytes from `Vault.getCache`.
 * @throws ExternalPoolError STATE_UNAVAILABLE on malformed data.
 */
export function decodeProofCache(bytes: Uint8Array): ProofCache {
  try {
    const clean = cloneRegularUint8Array(bytes, 'proof cache', 'STATE_UNAVAILABLE', { maxLength: MAX_CACHE_BYTES });
    const text = new TextDecoder('utf-8', { fatal: true }).decode(clean);
    const parsed = parseSafeJson(text, 'STATE_UNAVAILABLE', 'proof cache is malformed', 8);
    const o = assertSafePlainObject(parsed, 'proof cache', 'STATE_UNAVAILABLE');
    for (const k of Object.keys(o)) {
      if (k !== 'v' && k !== 's' && k !== 'a') throw new Error('unknown');
    }
    if (o['v'] !== 1) throw new Error('v');
    const dec = (x: unknown): bigint[] =>
      assertDenseArray<unknown>(x, 'leaves', 'STATE_UNAVAILABLE').map((e) => {
        if (typeof e !== 'string') throw new Error('str');
        return parseCanonicalUint(e, 'leaf', 'STATE_UNAVAILABLE', SNARK_SCALAR_FIELD - 1n);
      });
    return { stateLeaves: dec(o['s']), aspLeaves: dec(o['a']) };
  } catch {
    return fail('STATE_UNAVAILABLE', 'proof cache is malformed');
  }
}
