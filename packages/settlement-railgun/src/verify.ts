import { canonicalVkeyDigest, normalizeVkey, vkeyEqualsOnChain, type Sha256Port } from './artifacts.js';
import type { CheckedTransact } from './calldata.js';
import { readNullifierSpent, readRootKnown, readVerificationKey, rpc, simulate } from './chain.js';
import type { RailgunDeployment } from './deployment.js';
import { rgFail } from './errors.js';
import { checkArtifacts, type ChainReader, type ProofVerifier, type RailgunEnginePort } from './port.js';
import type { Hex } from './util.js';

export interface ProofCheckDeps {
  readonly port: RailgunEnginePort;
  readonly reader: ChainReader;
  readonly verifier: ProofVerifier;
  readonly subtle?: Sha256Port | null;
}

/**
 * Verifies the Groth16 proof of a checked transaction. Never skipped. Steps:
 * 1. the port's artifacts for the shape match the deployment's zkey/wasm pins (ARTIFACT_MISMATCH);
 * 2. its vkey normalizes for `2 + nullifiers + commitments` public inputs and its canonical digest equals the pin;
 * 3. the contract's `getVerificationKey(nullifiers, commitments)` is that same key (VKEY_MISMATCH);
 * 4. the injected verifier returns exactly `true` for the reconstructed public signals (PROOF_INVALID otherwise,
 *    including when it throws).
 */
export async function verifyTransactProof(deps: ProofCheckDeps, d: RailgunDeployment, c: CheckedTransact): Promise<void> {
  const pin = d.artifacts[c.shape.key] ?? rgFail('UNSUPPORTED_SHAPE', 'circuit shape is not pinned for this deployment');
  let raw: unknown;
  try {
    raw = await deps.port.artifacts({ nullifiers: c.shape.nullifiers, commitments: c.shape.commitments });
  } catch {
    return rgFail('WALLET_UNAVAILABLE', 'circuit artifacts unavailable');
  }
  const art = checkArtifacts(raw);
  if (art.zkeySha256 !== pin.zkeySha256 || art.wasmSha256 !== pin.wasmSha256) rgFail('ARTIFACT_MISMATCH', 'circuit artifacts differ from the pinned digests');
  const vkey = normalizeVkey(art.vkey, 2 + c.shape.nullifiers + c.shape.commitments);
  if ((await canonicalVkeyDigest(vkey, deps.subtle)) !== pin.vkeyDigest) rgFail('VKEY_MISMATCH', 'verification key differs from the pinned digest');
  const onChain = await readVerificationKey(deps.reader, d.proxy, c.shape.nullifiers, c.shape.commitments);
  if (!vkeyEqualsOnChain(vkey, onChain)) rgFail('VKEY_MISMATCH', 'contract verification key differs from the pinned key');
  let ok: unknown;
  try {
    ok = await deps.verifier(vkey, c.publicSignals, c.proof);
  } catch {
    return rgFail('PROOF_INVALID', 'proof verifier failed');
  }
  if (ok !== true) rgFail('PROOF_INVALID', 'proof does not verify');
}

/**
 * Chain-state preconditions upstream `validateTransaction` / `accumulateAndNullifyTransactions` enforce:
 * the merkle root is in `rootHistory[treeNumber]` (ROOT_UNKNOWN) and no nullifier is spent (NULLIFIER_SPENT).
 * With `simulateFrom` (self-submission) the call is also simulated from that address, never from the
 * verification-bypass origin; a revert is CALLDATA_INVALID.
 */
export async function verifyTransactChainState(reader: ChainReader, proxy: Hex, c: CheckedTransact, simulateFrom?: Hex, data?: Hex): Promise<void> {
  const tree = BigInt(c.transaction.boundParams.treeNumber);
  if (!(await readRootKnown(reader, proxy, tree, c.transaction.merkleRoot))) rgFail('ROOT_UNKNOWN', 'merkle root is not in the contract root history');
  for (const n of c.nullifiers) if (await readNullifierSpent(reader, proxy, tree, n)) rgFail('NULLIFIER_SPENT', 'an input note is already spent');
  if (simulateFrom !== undefined && data !== undefined && !(await rpc(() => simulate(reader, proxy, data, simulateFrom)))) {
    rgFail('CALLDATA_INVALID', 'the contract rejects this transaction in simulation');
  }
}
