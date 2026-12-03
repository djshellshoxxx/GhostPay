// Test-only fixture preflight. Never serve these insecure dev keys from the application.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const PKG = 'packages/pool-circuits';
const VECTORS = 'test-vectors/shielded-pool.json';
const CIRCUITS = [
  ['commitment', 'commitment', 'ragequitExample', 4],
  ['withdraw', 'withdraw32', 'withdrawExample', 9],
];
const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * Load the exact checked bytes and synthetic inputs for browser proof qualification.
 * sourceSha must be the reviewed, PRE-BUILD commit: build:circuits rewrites SHA256SUMS.
 * No network, artifact generation, proof verification or release activation occurs here.
 */
export function loadBrowserProofFixtures(root, sourceSha) {
  if (typeof sourceSha !== 'string' || sourceSha.length !== 40 || /[^a-f0-9]/.test(sourceSha)) throw new Error('Expected full reviewed commit SHA');
  const pinned = (path) => execFileSync('git', ['-C', root, 'show', `${sourceSha}:${path}`], { maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const manifestPath = `${PKG}/SHA256SUMS`;
  const manifest = pinned(manifestPath);
  if (!manifest.equals(readFileSync(join(root, manifestPath)))) throw new Error('Circuit manifest differs from reviewed commit');
  const hashes = new Map();
  for (const line of manifest.toString('utf8').trimEnd().split('\n')) {
    const match = /^([a-f0-9]{64})  (\S+)$/.exec(line);
    if (!match || hashes.has(match[2])) throw new Error('Malformed or duplicate circuit manifest entry');
    hashes.set(match[2], match[1]);
  }
  const vectorsBytes = pinned(VECTORS);
  if (!vectorsBytes.equals(readFileSync(join(root, VECTORS)))) throw new Error('Synthetic vectors differ from reviewed commit');
  const vectors = JSON.parse(vectorsBytes.toString('utf8'));
  if (vectors.version !== 1) throw new Error('Unsupported synthetic vector version');
  const checked = (path) => {
    const expected = hashes.get(path);
    if (!expected) throw new Error(`Missing reviewed digest: ${path}`);
    const bytes = readFileSync(join(root, PKG, path));
    if (sha256(bytes) !== expected) throw new Error(`Circuit artifact hash mismatch: ${path}`);
    return { bytes, sha256: expected };
  };
  return CIRCUITS.map(([kind, stem, example, count]) => {
    const vector = vectors[example];
    if (!vector || !vector.input || typeof vector.input !== 'object' || Array.isArray(vector.input) ||
        !Array.isArray(vector.publicSignals) || vector.publicSignals.length !== count ||
        !vector.publicSignals.every((s) => typeof s === 'string' && s.length > 0 && s.length <= 77 && !/[^0-9]/.test(s) && (s.length === 1 || s[0] !== '0') && BigInt(s) < FIELD)) {
      throw new Error(`Invalid reviewed synthetic vector: ${example}`);
    }
    const wasm = checked(`build/${stem}_js/${stem}.wasm`);
    const zkey = checked(`build/${stem}_final.zkey`);
    const vkeyPath = `vkeys/${stem}.vkey.json`;
    const vkey = checked(vkeyPath);
    if (!vkey.bytes.equals(pinned(`${PKG}/${vkeyPath}`))) throw new Error(`Verification key differs from reviewed commit: ${stem}`);
    const verificationKey = JSON.parse(vkey.bytes.toString('utf8'));
    if (verificationKey.protocol !== 'groth16' || verificationKey.curve !== 'bn128' || verificationKey.nPublic !== count) throw new Error(`Invalid verification key interface: ${stem}`);
    return { kind, chainId: 31337, label: 'INSECURE-LOCAL', input: vector.input, expectedSignals: [...vector.publicSignals], wasm, zkey, verificationKey };
  });
}
