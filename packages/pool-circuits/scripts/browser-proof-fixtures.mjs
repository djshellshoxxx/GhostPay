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

/** Reviewed-content pin file (sha256sum format, repo-relative paths). Rotate it in the same reviewed change as the files. */
export const PINS = `${PKG}/scripts/browser-proof-pins.sha256`;
/** Paths a pin file must cover; dropping one from the pin file cannot silently unpin it. */
export const REQUIRED_PINS = [
  `${PKG}/SHA256SUMS`, `${PKG}/ceremony/transcript.txt`, `${PKG}/vkeys/commitment.vkey.json`, `${PKG}/vkeys/withdraw32.vkey.json`,
  `${PKG}/verifiers/RagequitVerifier.sol`, `${PKG}/verifiers/WithdrawVerifier.sol`, `${PKG}/verifiers/SELECTORS.txt`, VECTORS,
  `${PKG}/scripts/browser-proof-fixtures.mjs`, `${PKG}/scripts/browser-proof-acceptance.mjs`,
  `${PKG}/scripts/build-browser-proof-page.mjs`, `${PKG}/scripts/run-browser-proof-qualification.mjs`, `${PKG}/scripts/browser-chain-qualification.mjs`,
  `${PKG}/scripts/browser-proof-page/index.html`, `${PKG}/scripts/browser-proof-page/main.mjs`,
  'packages/pool-relayer/src/e2e.anvil.test.ts',
];

/**
 * Check reviewed content by digest instead of commit ancestry, so a shallow checkout or a squash merge still
 * qualifies the same bytes. Returns the number of checked files; throws on any mismatch, gap or malformed line.
 */
export function verifyContentPins(root, pinsPath = PINS, required = REQUIRED_PINS) {
  const pins = new Map();
  for (const line of readFileSync(join(root, pinsPath), 'utf8').trimEnd().split('\n')) {
    const match = /^([a-f0-9]{64})  ([A-Za-z0-9._/-]+)$/.exec(line);
    if (!match || pins.has(match[2]) || match[2].startsWith('/') || match[2].split('/').includes('..')) throw new Error(`Malformed or duplicate content pin: ${line}`);
    pins.set(match[2], match[1]);
  }
  for (const path of required) if (!pins.has(path)) throw new Error(`Missing content pin: ${path}`);
  for (const [path, expected] of pins) {
    if (sha256(readFileSync(join(root, path))) !== expected) throw new Error(`Content pin mismatch: ${path}`);
  }
  return pins.size;
}
