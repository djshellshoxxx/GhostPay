// Worker thread executor for concurrent P13 local TFHE qualification rounds.
// Generates disposable in-memory client/public/server keys per worker (client key never leaves memory).
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import { sanitizeDiagnostic } from './tfhe-diagnostics.mjs';
import {
  QualificationError,
  deserializeStrictProvenList,
  sha256Hex,
  verifyPinnedTfheJsAssets,
  verifyPinnedWasmBytes,
} from './tfhe-provenance.mjs';
import { classifyU64Value, deriveMetadata, deriveTestId, deriveU64 } from './tfhe-prng.mjs';

const LIMIT = 1n << 32n;
let stopRequested = false;
const stopView = workerData?.stopFlag instanceof SharedArrayBuffer ? new Int32Array(workerData.stopFlag) : null;

const onParentMessage = (msg) => {
  if (msg && msg.type === 'stop') stopRequested = true;
};
parentPort?.on('message', onParentMessage);

const shouldStop = () => stopRequested || (stopView !== null && Atomics.load(stopView, 0) !== 0);
const yieldTick = () => new Promise((r) => setTimeout(r, 15));

async function main() {
  const { tfheDir, wasmPath, crsBytes, crsSha256, seed, roundIndices, workerId, repoRoot } = workerData;
  const st = lstatSync(wasmPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new QualificationError('WASM_HASH_MISMATCH', 'worker TFHE WASM path must be a regular non-symlink file');
  }
  const wasmBytes = readFileSync(wasmPath);
  verifyPinnedWasmBytes(wasmBytes);
  verifyPinnedTfheJsAssets(tfheDir);

  const rawCrs = Uint8Array.from(crsBytes);
  if (typeof crsSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(crsSha256) || sha256Hex(rawCrs) !== crsSha256) {
    throw new QualificationError('CRS_HASH_MISMATCH', 'worker CRS SHA-256 missing or mismatch');
  }

  const tfhe = await import(pathToFileURL(join(tfheDir, 'tfhe.js')).href);
  tfhe.initSync({ module: wasmBytes });

  const pke = new tfhe.ShortintCompactPublicKeyEncryptionParameters(
    tfhe.ShortintCompactPublicKeyEncryptionParametersName.PARAM_PKE_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128,
  );
  const config = tfhe.TfheConfigBuilder.default().use_dedicated_compact_public_key_parameters(pke).build();
  const ck = tfhe.TfheClientKey.generate(config);
  const pk = tfhe.TfheCompactPublicKey.new(ck);
  tfhe.set_server_key(tfhe.TfheServerKey.new(ck));
  const crs = tfhe.CompactPkeCrs.safe_deserialize(rawCrs, LIMIT * 4n);

  const ms = (t) => Number((performance.now() - t).toFixed(1));

  for (const roundIndex of roundIndices) {
    await yieldTick();
    if (shouldStop()) {
      parentPort?.postMessage({ type: 'stopped', workerId });
      return;
    }
    const value = deriveU64(seed, roundIndex);
    const meta = deriveMetadata(seed, `node-round-${roundIndex}`, 11155111);
    const testId = deriveTestId('node-round', seed, roundIndex);
    try {
      const tEncStart = performance.now();
      const b = tfhe.ProvenCompactCiphertextList.builder(pk);
      b.push_u64(value);
      const proven = b.build_with_proof_packed(crs, meta, tfhe.ZkComputeLoad.Verify);
      const encryptProveMs = ms(tEncStart);
      const proofBytes = proven.safe_serialize(LIMIT);

      await yieldTick();
      if (shouldStop()) {
        parentPort?.postMessage({ type: 'stopped', workerId });
        return;
      }

      const tVerStart = performance.now();
      const list = deserializeStrictProvenList(tfhe, proofBytes, LIMIT);
      if (list.len() !== 1) throw new Error('unexpected ciphertext list length');
      const exp = list.verify_and_expand(crs, pk, meta);
      const out = exp.get_uint64(0).decrypt(ck);
      const verifyExpandDecryptMs = ms(tVerStart);
      if (out !== value) throw new Error('decrypt mismatch');

      const rssMB = Number((process.memoryUsage().rss / 1e6).toFixed(0));
      parentPort?.postMessage({
        type: 'round',
        rssMB,
        round: {
          roundIndex,
          testId,
          status: 'passed',
          valueBitsClass: classifyU64Value(value),
          encryptProveMs,
          verifyExpandDecryptMs,
          provenListBytes: proofBytes.length,
          workerId,
          error: null,
        },
      });
    } catch (err) {
      const rssMB = Number((process.memoryUsage().rss / 1e6).toFixed(0));
      parentPort?.postMessage({
        type: 'round',
        rssMB,
        round: {
          roundIndex,
          testId,
          status: 'failed',
          valueBitsClass: classifyU64Value(value),
          encryptProveMs: null,
          verifyExpandDecryptMs: null,
          provenListBytes: null,
          workerId,
          error: sanitizeDiagnostic(err, { repoRoot }),
        },
      });
      return;
    }
  }
  parentPort?.postMessage({ type: 'done', workerId });
}

main()
  .catch((err) => {
    parentPort?.postMessage({
      type: 'fatal',
      workerId: workerData?.workerId ?? -1,
      error: sanitizeDiagnostic(err, { repoRoot: workerData?.repoRoot ?? '' }),
    });
    process.exitCode = 1;
  })
  .finally(() => {
    parentPort?.off('message', onParentMessage);
    parentPort?.close();
  });
