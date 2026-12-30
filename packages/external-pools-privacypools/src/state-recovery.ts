/**
 * Recovery from the seed without reading a single log or receipt, for RPC nodes that prune them.
 *
 * Per pool: derive the deposit precommitment of each index and look it up in the ASP's whole deposit list, which gives
 * the committed amount. Labels are `keccak256(scope, nonce)`, so the one that puts the commitment into the verified state
 * tree is the note's. The depositor, the precommitment use and the spent state are read from the contracts. The list can
 * make recovery fail, not invent a note.
 *
 * @security The reads name the note's label and nullifier hash to the RPC provider, which can then link them.
 */
import { assertChainAllowed, fail, findEntry, type AssetId, type ManifestEntry, type PoolNote } from '@ghostpay/external-pools';
import type { SecretBox } from '@ghostpay/secret-box';
import { encodePacked, getAddress, keccak256, type Address, type Hex } from 'viem';
import { entrypointAbi, poolAbi } from './abi.js';
import type { PrivacyPoolsDeps } from './adapter.js';
import { isKnownStateRoot, readContract } from './chain.js';
import { withEntropy } from './derive.js';
import { depositId } from './journal.js';
import { buildNote, commitmentOf } from './note-build.js';
import { GAP_LIMIT } from './recovery.js';
import type { AspDeposit, PpDepositHistory, PpStateSource } from './types.js';
import { MAX_TREE_LEAVES, SNARK_SCALAR_FIELD, assertDenseArray, assertFieldElement } from './validate.js';

/** A pool with more deposits than this is refused rather than searched. */
const MAX_NONCE = 1n << 20n;
const MAX_VALUE = 1n << 128n;
const ZERO = '0x0000000000000000000000000000000000000000';

/** What one derived deposit index turned out to be. `unverified`: used on chain, but its note could not be established. */
export type Located = PoolNote | 'unused' | 'unverified';

export interface PoolView {
  readonly scope: bigint;
  locate(seed: SecretBox, index: number): Promise<{ precommitment: bigint; found: Located }>;
}

export interface StateRecovery {
  readonly notes: readonly PoolNote[];
  /** Precommitments the chain says were used but that could not be turned into notes. */
  readonly unverified: readonly bigint[];
  /** Pools that could not be searched at all. */
  readonly failures: readonly { readonly asset: AssetId; readonly message: string }[];
}

function assertSources(d: PrivacyPoolsDeps): { history: PpDepositHistory; stateSource: PpStateSource } {
  if (d.history === undefined) return fail('ASP_UNAVAILABLE', 'recovery without logs needs the deposit list');
  if (d.stateSource === undefined) return fail('STATE_UNAVAILABLE', 'recovery without logs needs a state leaf source');
  return { history: d.history, stateSource: d.stateSource };
}

function verifiedEntry(d: PrivacyPoolsDeps, chainId: number): ManifestEntry {
  assertChainAllowed(chainId);
  const entry = findEntry(d.manifest, 'privacy-pools', chainId);
  if (entry === undefined) return fail('ROUTE_NOT_AVAILABLE', `Privacy Pools has no manifest entry on chain ${String(chainId)}`);
  if (entry.status !== 'verified') return fail('POOL_NOT_ACTIVE', 'Privacy Pools manifest entry is unverified');
  return entry;
}

/** Loads the public data of one pool once, for any number of lookups. */
export async function openPoolView(d: PrivacyPoolsDeps, chainId: number, asset: AssetId): Promise<PoolView> {
  const entry = verifiedEntry(d, chainId);
  const entrypoint = entry.contracts['entrypoint'];
  const pool = entry.contracts[asset === 'native' ? 'pool:native' : `pool:${asset.toLowerCase()}`];
  if (entrypoint === undefined || pool === undefined) return fail('MANIFEST_MISMATCH', 'manifest has no pool for this asset');
  const { history, stateSource } = assertSources(d);
  const read = (to: Address, abi: typeof poolAbi | typeof entrypointAbi, fn: string, args: readonly unknown[] = []): Promise<unknown> =>
    readContract(d.chain, chainId, to, abi, fn, args);

  const scope = (await read(pool, poolAbi, 'SCOPE')) as bigint;
  assertFieldElement(scope, 'pool scope', 'STATE_UNAVAILABLE', true);
  const listed = new Map<bigint, AspDeposit>((await history.getDeposits(chainId, scope)).map((x) => [x.precommitment, x]));

  const list = assertDenseArray<bigint>(await stateSource.getStateLeaves(chainId, scope), 'state leaves', 'STATE_UNAVAILABLE');
  for (const leaf of list) assertFieldElement(leaf, 'state leaf', 'STATE_UNAVAILABLE');
  const leaves = new Set(list);
  const root = list.length === 0 ? 0n : d.crypto.merkleRoot(list);
  const latest = (await read(pool, poolAbi, 'currentRoot')) === root;
  if (!latest && !(await isKnownStateRoot((fn, args) => read(pool, poolAbi, fn, args), root))) {
    return fail('STATE_UNAVAILABLE', 'state leaves do not match a recent on-chain root; retry');
  }

  const nonce = (await read(pool, poolAbi, 'nonce')) as bigint;
  if (nonce > MAX_NONCE || nonce > BigInt(MAX_TREE_LEAVES)) return fail('STATE_UNAVAILABLE', 'the pool has too many deposits to search');
  // Newest first: a seed's deposits are usually recent ones.
  const labels = Array.from({ length: Number(nonce) }, (_, i) => BigInt(keccak256(encodePacked(['uint256', 'uint256'], [scope, nonce - BigInt(i)]))) % SNARK_SCALAR_FIELD);

  const place = async (seed: SecretBox, index: number, dep: { nullifier: bigint; secret: bigint; precommitment: bigint }, hit: AspDeposit): Promise<Located> => {
    const value = hit.value;
    if (value === undefined || value <= 0n || value >= MAX_VALUE) return 'unverified';
    const label = labels.find((l) => leaves.has(d.crypto.commitment(value, l, dep.nullifier, dep.secret).hash));
    if (label === undefined) return 'unverified';
    const c = commitmentOf(d.crypto, value, label, dep.nullifier, dep.secret);
    const depositor = (await read(pool, poolAbi, 'depositors', [label])) as Address;
    if (depositor === ZERO) return 'unverified';
    const { note, change } = buildNote(d.crypto, seed, {
      noteId: depositId(chainId, dep.precommitment), chainId, asset: asset === 'native' ? asset : getAddress(asset), entrypoint, pool, scope,
      index, value, label, nullifier: dep.nullifier, secret: dep.secret, depositor, depositTx: hit.txHash as Hex, depositBlock: 0n,
    });
    if ((await read(pool, poolAbi, 'nullifierHashes', [c.nullifierHash])) !== true) return { ...note, state: 'confirmed' };
    if (leaves.has(change())) return { ...note, state: 'exited' };
    // Only the latest tree can show that no withdrawal left a change commitment behind.
    return latest ? { ...note, state: 'ragequit' } : 'unverified';
  };

  return {
    scope,
    async locate(seed, index) {
      const dep = withEntropy(seed, (e) => d.crypto.depositSecrets(e, scope, BigInt(index)));
      const hit = listed.get(dep.precommitment);
      if (hit !== undefined) return { precommitment: dep.precommitment, found: await place(seed, index, dep, hit) };
      const used = (await read(entrypoint, entrypointAbi, 'usedPrecommitments', [dep.precommitment])) === true;
      return { precommitment: dep.precommitment, found: used ? 'unverified' : 'unused' };
    },
  };
}

/**
 * Rebuilds the notes of one seed on one chain from every pinned pool. A pool whose public data cannot be read or
 * verified is listed in `failures`; the log-based `PrivacyPoolsAdapter.recover` is the other way for it.
 *
 * @throws ExternalPoolError for a configuration that cannot work at all: chain, manifest or missing data sources.
 */
export async function recoverFromState(d: PrivacyPoolsDeps, seed: SecretBox, chainId: number): Promise<StateRecovery> {
  const entry = verifiedEntry(d, chainId);
  assertSources(d);
  const notes: PoolNote[] = [];
  const unverified: bigint[] = [];
  const failures: { asset: AssetId; message: string }[] = [];
  for (const name of Object.keys(entry.contracts)) {
    if (!name.startsWith('pool:')) continue;
    const asset: AssetId = name === 'pool:native' ? 'native' : getAddress(name.slice(5));
    try {
      const view = await openPoolView(d, chainId, asset);
      let misses = 0;
      for (let i = 0; misses < GAP_LIMIT; i++) {
        const { precommitment, found } = await view.locate(seed, i);
        misses = found === 'unused' ? misses + 1 : 0;
        if (found === 'unverified') unverified.push(precommitment);
        else if (found !== 'unused') notes.push(found);
      }
    } catch (e) {
      failures.push({ asset, message: (e instanceof Error ? e.message : 'recovery failed').replace(/[^\x20-\x7e]/g, '?').slice(0, 200) });
    }
  }
  return { notes, unverified, failures };
}
