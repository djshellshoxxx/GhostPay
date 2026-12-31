import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { fail } from '@ghostpay/external-pools';
import { poseidonPerm } from '@zk-kit/poseidon-cipher';
import type { Hex } from 'viem';
import { leanImtRoot, poseidon2 } from './merkle.js';
import type { CommitmentSecrets, PrivacyPoolsCrypto, ProofBundle, WithdrawProofInput } from './types.js';
import {
  BN254_BASE_FIELD,
  MAX_TREE_DEPTH,
  MAX_TREE_LEAVES,
  SNARK_SCALAR_FIELD,
  assertDenseArray,
  assertFieldElement,
  assertNonZeroAddress,
  cloneRegularUint8Array,
  parseCanonicalUint,
  wipeBytes,
} from './validate.js';

/** Circuits the adapter needs. `merkleTree` is not used by the SDK flows in this package. */
export type CircuitKind = 'commitment' | 'withdraw';
export type ArtifactKind = 'wasm' | 'zkey' | 'vkey';

/**
 * Supplies circuit artifact bytes. The application decides where they come from (local files, or a fetch through
 * the network-privacy transport); this package never downloads them itself. Digests are computed over the bytes
 * actually handed to the SDK, so the manifest check (EP-PP-6) does not depend on the SDK's own digest list.
 */
export type ArtifactProvider = (circuit: CircuitKind, kind: ArtifactKind) => Promise<Uint8Array>;

const MAX_DEPTH = MAX_TREE_DEPTH;
const ENTROPY_BYTES = 16;

/** Depth of a lean incremental Merkle tree with `n` leaves: `ceil(log2 n)` (0 for one leaf). */
export function treeDepth(n: number): bigint {
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_TREE_LEAVES) {
    return fail('INVALID_INPUT', 'leaf count must be an integer in 1..2^32');
  }
  let d = 0n;
  for (let size = 1; size < n; size *= 2) d += 1n;
  return d;
}

/** @returns Poseidon over one input, as circomlib's `Poseidon(1)` (the circuit's nullifier hash). */
export function poseidon1(x: bigint): bigint {
  assertFieldElement(x, 'poseidon1 input');
  const out = poseidonPerm([0n, x])[0];
  if (out === undefined) return fail('INVALID_INPUT', 'poseidon returned no output');
  return out;
}

function asUnknownArray(v: unknown): readonly unknown[] | undefined {
  return Array.isArray(v) ? (v as readonly unknown[]) : undefined;
}

function isValidVerifyBundle(p: unknown): p is ProofBundle {
  try {
    if (typeof p !== 'object' || p === null) return false;
    const o = p as { proof?: unknown; publicSignals?: unknown };
    const pubSignals = asUnknownArray(o.publicSignals);
    if (typeof o.proof !== 'object' || o.proof === null || pubSignals === undefined) return false;
    const pr = o.proof as { pi_a?: unknown; pi_b?: unknown; pi_c?: unknown };
    const piA = asUnknownArray(pr.pi_a);
    const piB = asUnknownArray(pr.pi_b);
    const piC = asUnknownArray(pr.pi_c);
    if (piA === undefined || piB === undefined || piC === undefined) return false;
    if (piA.length < 2 || piB.length < 2 || piC.length < 2) return false;
    const b0 = asUnknownArray(piB[0]);
    const b1 = asUnknownArray(piB[1]);
    if (b0 === undefined || b1 === undefined || b0.length < 2 || b1.length < 2) return false;
    for (const s of pubSignals) {
      parseCanonicalUint(s, 'publicSignal', 'PROOF_INVALID', SNARK_SCALAR_FIELD - 1n);
    }
    for (const v of [piA[0], piA[1], b0[0], b0[1], b1[0], b1[1], piC[0], piC[1]]) {
      parseCanonicalUint(v, 'proof coord', 'PROOF_INVALID', BN254_BASE_FIELD - 1n);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Real {@link PrivacyPoolsCrypto} backed by `@0xbow/privacy-pools-core-sdk` 1.5.0, loaded with a dynamic `import()`
 * (EP-SUP-2). Key material: 16 bytes of HKDF output become a BIP-39 mnemonic (`@scure/bip39`), which the SDK turns into
 * master keys; the mnemonic is separate from any wallet mnemonic.
 *
 * @param artifacts Circuit artifact bytes.
 * @security Artifact bytes are hashed (SHA-256) as they are loaded; {@link PrivacyPoolsCrypto.artifactDigests} reports
 *   those hashes so the adapter can compare them with the pinned manifest before any proof is made.
 */
export async function createSdkCrypto(artifacts: ArtifactProvider): Promise<PrivacyPoolsCrypto> {
  const sdk = await import('@0xbow/privacy-pools-core-sdk');
  const { entropyToMnemonic } = await import('@scure/bip39');
  const { wordlist } = await import('@scure/bip39/wordlists/english');
  const digests: Record<string, string> = Object.create(null) as Record<string, string>;
  const cache = new Map<string, Uint8Array>();
  const inflight = new Map<string, Promise<Uint8Array>>();

  const load = async (circuit: CircuitKind, kind: ArtifactKind): Promise<Uint8Array> => {
    const key = `${circuit}.${kind}`;
    const hit = cache.get(key);
    if (hit !== undefined) return cloneRegularUint8Array(hit, key);
    let pending = inflight.get(key);
    if (pending === undefined) {
      pending = (async () => {
        const raw = await artifacts(circuit, kind);
        const bytes = cloneRegularUint8Array(raw, `${circuit}.${kind}`);
        digests[key] = bytesToHex(sha256(bytes));
        cache.set(key, bytes);
        return bytes;
      })();
      inflight.set(key, pending);
      pending.finally(() => inflight.delete(key)).catch(() => undefined);
    }
    const resolved = await pending;
    return cloneRegularUint8Array(resolved, key);
  };
  const circuitName = (n: string): CircuitKind => {
    if (n !== 'commitment' && n !== 'withdraw') return fail('INVALID_INPUT', `unsupported circuit ${n}`);
    return n;
  };
  const circuits = {
    getWasm: (n: string) => load(circuitName(n), 'wasm'),
    getProvingKey: (n: string) => load(circuitName(n), 'zkey'),
    getVerificationKey: (n: string) => load(circuitName(n), 'vkey'),
  };
  const psdk = new sdk.PrivacyPoolSDK(circuits);
  const keysFor = (entropy: Uint8Array): ReturnType<typeof sdk.generateMasterKeys> => {
    const clean = cloneRegularUint8Array(entropy, 'entropy', 'INVALID_INPUT', { exactLength: ENTROPY_BYTES });
    try {
      return sdk.generateMasterKeys(entropyToMnemonic(clean, wordlist));
    } finally {
      wipeBytes(clean);
    }
  };
  const hash = (v: bigint, what: string): ReturnType<typeof sdk.bigintToHash> => {
    assertFieldElement(v, what);
    return sdk.bigintToHash(v);
  };

  const toBundle = (p: { proof: { pi_a: unknown; pi_b: unknown; pi_c: unknown }; publicSignals: unknown }): ProofBundle => ({
    proof: { pi_a: p.proof.pi_a as string[], pi_b: p.proof.pi_b as string[][], pi_c: p.proof.pi_c as string[] },
    publicSignals: (p.publicSignals as (string | bigint)[]).map(String),
  });
  const pad = (s: readonly bigint[]): bigint[] => {
    if (s.length > MAX_DEPTH) return fail('INVALID_INPUT', 'merkle proof exceeds maximum tree depth');
    return [...s, ...new Array<bigint>(MAX_DEPTH - s.length).fill(0n)];
  };

  return {
    depositSecrets(entropy, scope, index) {
      assertFieldElement(scope, 'scope');
      assertFieldElement(index, 'index');
      const keys = keysFor(entropy);
      const s = sdk.generateDepositSecrets(keys, hash(scope, 'scope'), index);
      return { nullifier: s.nullifier, secret: s.secret, precommitment: sdk.hashPrecommitment(s.nullifier, s.secret) };
    },
    withdrawalSecrets(entropy, label, index) {
      assertFieldElement(label, 'label', 'INVALID_INPUT', true);
      assertFieldElement(index, 'index');
      const keys = keysFor(entropy);
      const s = sdk.generateWithdrawalSecrets(keys, hash(label, 'label'), index);
      return { nullifier: s.nullifier, secret: s.secret };
    },
    commitment(value, label, nullifier, secret) {
      assertFieldElement(value, 'value');
      assertFieldElement(label, 'label', 'INVALID_INPUT', true);
      assertFieldElement(nullifier, 'nullifier', 'INVALID_INPUT', true);
      assertFieldElement(secret, 'secret', 'INVALID_INPUT', true);
      const c = sdk.getCommitment(value, label, nullifier as never, secret as never);
      return { hash: c.hash, nullifierHash: poseidon1(nullifier) };
    },
    calculateContext(withdrawal: { processooor: Hex; data: Hex }, scope) {
      assertNonZeroAddress(withdrawal.processooor, 'withdrawal.processooor');
      if (typeof withdrawal.data !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(withdrawal.data)) {
        return fail('INVALID_INPUT', 'withdrawal.data must be hex');
      }
      return BigInt(sdk.calculateContext(withdrawal, hash(scope, 'scope')));
    },
    async proveWithdrawal(i: WithdrawProofInput) {
      assertFieldElement(i.value, 'value');
      assertFieldElement(i.label, 'label', 'INVALID_INPUT', true);
      assertFieldElement(i.nullifier, 'nullifier', 'INVALID_INPUT', true);
      assertFieldElement(i.secret, 'secret', 'INVALID_INPUT', true);
      assertFieldElement(i.context, 'context');
      assertFieldElement(i.withdrawalAmount, 'withdrawalAmount');
      assertFieldElement(i.newNullifier, 'newNullifier', 'INVALID_INPUT', true);
      assertFieldElement(i.newSecret, 'newSecret', 'INVALID_INPUT', true);
      const stateLeaves = assertDenseArray<bigint>(i.stateLeaves, 'stateLeaves');
      const aspLeaves = assertDenseArray<bigint>(i.aspLeaves, 'aspLeaves');
      if (stateLeaves.length === 0 || stateLeaves.length > MAX_TREE_LEAVES) {
        return fail('INVALID_INPUT', 'stateLeaves must contain 1..2^32 elements');
      }
      if (aspLeaves.length === 0 || aspLeaves.length > MAX_TREE_LEAVES) {
        return fail('INVALID_INPUT', 'aspLeaves must contain 1..2^32 elements');
      }
      for (const l of stateLeaves) assertFieldElement(l, 'stateLeaf');
      for (const l of aspLeaves) assertFieldElement(l, 'aspLeaf');
      const stateDepth = treeDepth(stateLeaves.length);
      const aspDepth = treeDepth(aspLeaves.length);
      try {
        const c = sdk.getCommitment(i.value, i.label, i.nullifier as never, i.secret as never);
        const stateProof = sdk.generateMerkleProof([...stateLeaves], c.hash);
        const aspProof = sdk.generateMerkleProof([...aspLeaves], i.label);
        const state = { ...stateProof, siblings: pad(stateProof.siblings) };
        const asp = { ...aspProof, siblings: pad(aspProof.siblings) };
        const out = await psdk.proveWithdrawal(c, {
          context: i.context,
          withdrawalAmount: i.withdrawalAmount,
          stateMerkleProof: state,
          aspMerkleProof: asp,
          stateRoot: hash(BigInt(stateProof.root), 'stateRoot'),
          stateTreeDepth: stateDepth,
          aspRoot: hash(BigInt(aspProof.root), 'aspRoot'),
          aspTreeDepth: aspDepth,
          newSecret: i.newSecret as never,
          newNullifier: i.newNullifier as never,
        });
        return toBundle(out);
      } catch (e) {
        if (e instanceof Error && e.name === 'ExternalPoolError') throw e;
        return fail('PROOF_INVALID', 'withdrawal proof generation failed');
      }
    },
    async verifyWithdrawal(p) {
      if (!isValidVerifyBundle(p)) return false;
      try {
        return await psdk.verifyWithdrawal({ proof: p.proof, publicSignals: [...p.publicSignals] } as never);
      } catch {
        return false;
      }
    },
    precommitment: (nullifier, secret) => poseidon2(nullifier, secret),
    merkleRoot: (leaves) => leanImtRoot(leaves),
    async verifyRagequit(p) {
      if (!isValidVerifyBundle(p)) return false;
      try {
        return await psdk.verifyCommitment({ proof: p.proof, publicSignals: [...p.publicSignals] } as never);
      } catch {
        return false;
      }
    },
    async proveRagequit(i: CommitmentSecrets) {
      assertFieldElement(i.value, 'value');
      assertFieldElement(i.label, 'label', 'INVALID_INPUT', true);
      assertFieldElement(i.nullifier, 'nullifier', 'INVALID_INPUT', true);
      assertFieldElement(i.secret, 'secret', 'INVALID_INPUT', true);
      try {
        return toBundle(await psdk.proveCommitment(i.value, i.label, i.nullifier, i.secret));
      } catch {
        // Upstream CommitmentService embeds `nullifier` inside ProofError.details.inputSignals; never forward it.
        return fail('PROOF_INVALID', 'ragequit proof generation failed');
      }
    },
    async artifactDigests(wanted = ['commitment', 'withdraw']) {
      const out: [string, string][] = [];
      for (const c of wanted) {
        for (const k of ['wasm', 'zkey', 'vkey'] as const) {
          await load(c, k);
          out.push([`${c}.${k}`, digests[`${c}.${k}`]!]);
        }
      }
      return Object.fromEntries(out);
    },
  };
}
