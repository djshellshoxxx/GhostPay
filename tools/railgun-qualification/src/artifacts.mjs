// Circuit artifact handling: download through the wallet's OWN validated downloader, then independent checks.
//  1. The wallet (artifact-downloader.js -> artifact-hash.js validateArtifactDownload) SHA-256-checks zkey/wasm/dat
//     against dist/services/artifacts/json/artifact-v2-hashes.json before storing. It does NOT check vkey.json
//     (validateArtifactDownload returns true for VKEY) and does NOT re-check files already in the store.
//  2. This harness re-hashes every stored file against the same table and derives the verification key from the
//     hash-checked zkey (snarkjs zKey.exportVerificationKey) to prove vkey.json is the key of that proving key.
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import * as snarkjs from 'snarkjs';
import walletSdk from '@railgun-community/wallet';
import { walletArtifactHashTable } from './engine.mjs';

const { getArtifacts } = walletSdk;

export const shapeString = (n, m) => `${String(n).padStart(2, '0')}x${String(m).padStart(2, '0')}`;
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** Download (or load from the store) the artifacts for one circuit shape through the wallet's own code path. */
export async function fetchShapeArtifacts(nullifiers, commitments) {
  const t0 = performance.now();
  const art = await getArtifacts({ nullifiers: new Array(nullifiers).fill(0n), commitmentsOut: new Array(commitments).fill(0n) });
  return { art, ms: Math.round(performance.now() - t0) };
}

const VKEY_FIELDS = ['protocol', 'curve', 'nPublic', 'vk_alpha_1', 'vk_beta_2', 'vk_gamma_2', 'vk_delta_2', 'IC'];
const norm = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x));

/** Independent integrity checks for one shape already present in the store. */
export async function verifyShapeArtifacts(artifactDir, shape) {
  const table = await walletArtifactHashTable();
  const dir = join(artifactDir, 'artifacts-v2.1', shape);
  const zkey = await readFile(join(dir, 'zkey'));
  const wasm = await readFile(join(dir, 'wasm'));
  const vkeyRaw = await readFile(join(dir, 'vkey.json'));
  const vkey = JSON.parse(vkeyRaw.toString('utf8'));
  const expected = table[shape];
  const zkeySha = sha256(zkey);
  const wasmSha = sha256(wasm);
  const derived = await snarkjs.zKey.exportVerificationKey({ type: 'mem', data: new Uint8Array(zkey) });
  const mismatched = VKEY_FIELDS.filter((f) => norm(derived[f]) !== norm(vkey[f]));
  return {
    shape,
    zkey: { bytes: zkey.length, sha256: zkeySha, expected: expected?.zkey, ok: zkeySha === expected?.zkey },
    wasm: { bytes: wasm.length, sha256: wasmSha, expected: expected?.wasm, ok: wasmSha === expected?.wasm },
    vkey: { bytes: vkeyRaw.length, sha256: sha256(vkeyRaw), nPublic: vkey.nPublic, matchesKeyExportedFromZkey: mismatched.length === 0, mismatchedFields: mismatched },
    vkeyObject: vkey,
  };
}

/** SHA-256 + size of every file in the artifact store. */
export async function inventory(root) {
  const out = [];
  const walk = async (d) => {
    let entries = [];
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push({ path: relative(root, p), bytes: (await stat(p)).size, sha256: sha256(await readFile(p)) });
    }
  };
  await walk(root);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}
