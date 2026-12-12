import { isAddress, keccak256, type Address } from 'viem';
import { fail } from './errors.js';
import { assertChainAllowed } from './guard.js';
import type { ManifestEntry } from './manifest.js';
import type { ChainReader } from './types.js';

const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const SHA256 = /^[0-9a-fA-F]{64}$/;
const HEX_BYTES = /^0x(?:[0-9a-fA-F]{2})*$/;

/**
 * EP-GEN-4: reads `eth_getCode` for each contract of a verified manifest entry and compares the
 * keccak256 with the pinned hash.
 *
 * @param chain Read-only chain access.
 * @param entry Manifest entry; must be `verified`.
 * @throws ExternalPoolError CODE_HASH_MISMATCH for empty/malformed code or a different hash; MANIFEST_MISMATCH
 *   when the entry is not verified or malformed; CHAIN_NOT_ALLOWED before any call.
 * @security Fail closed: an `unverified` entry or empty contract map is never accepted, and `0x` is a mismatch.
 */
export async function verifyCodeHashes(chain: ChainReader, entry: ManifestEntry): Promise<void> {
  if (typeof entry !== 'object' || entry === null) fail('MANIFEST_MISMATCH', 'manifest entry is missing');
  assertChainAllowed(entry.chainId);
  if (entry.status !== 'verified') fail('MANIFEST_MISMATCH', `manifest entry ${String(entry.route)} is not verified`);
  if (typeof entry.contracts !== 'object' || entry.contracts === null || Array.isArray(entry.contracts)) {
    fail('MANIFEST_MISMATCH', 'manifest entry contracts must be an object');
  }
  if (typeof entry.codeHashes !== 'object' || entry.codeHashes === null || Array.isArray(entry.codeHashes)) {
    fail('MANIFEST_MISMATCH', 'manifest entry codeHashes must be an object');
  }
  const contracts = Object.entries<Address>(entry.contracts);
  if (contracts.length === 0) fail('MANIFEST_MISMATCH', 'verified manifest entry has no contracts');
  for (const [name, address] of contracts) {
    if (typeof address !== 'string' || !isAddress(address, { strict: false })) {
      fail('MANIFEST_MISMATCH', `invalid contract address for ${name}`);
    }
    if (!Object.hasOwn(entry.codeHashes, name)) fail('MANIFEST_MISMATCH', `no pinned code hash for ${name}`);
    const pinned = entry.codeHashes[name];
    if (typeof pinned !== 'string' || !HEX32.test(pinned)) {
      fail('MANIFEST_MISMATCH', `invalid pinned code hash for ${name}`);
    }
    const code = await chain.getCode(entry.chainId, address);
    if (typeof code !== 'string' || !HEX_BYTES.test(code) || code.length <= 2) {
      fail('CODE_HASH_MISMATCH', `no code at ${name}`);
    }
    if (keccak256(code) !== pinned.toLowerCase()) {
      fail('CODE_HASH_MISMATCH', `code hash of ${name} differs from the manifest`);
    }
  }
}

/**
 * Compares downloaded artifact digests with the manifest (EP-PP-6, EP-RG-3).
 *
 * @param entry Manifest entry holding `artifactSha256`.
 * @param actual File name to SHA-256 hex of the bytes actually loaded.
 * @throws ExternalPoolError ARTIFACT_HASH_MISMATCH when a pinned file is missing, empty, malformed, or different.
 */
export function assertArtifactHashes(entry: ManifestEntry, actual: Readonly<Record<string, string>>): void {
  if (typeof entry !== 'object' || entry === null) fail('ARTIFACT_HASH_MISMATCH', 'manifest entry is missing');
  const pinned = entry.artifactSha256;
  if (typeof pinned !== 'object' || pinned === null || Array.isArray(pinned)) {
    fail('ARTIFACT_HASH_MISMATCH', 'manifest pins no artifact hashes');
  }
  const entries = Object.entries(pinned);
  if (entries.length === 0) fail('ARTIFACT_HASH_MISMATCH', 'manifest pins no artifact hashes');
  if (typeof actual !== 'object' || actual === null || Array.isArray(actual)) {
    fail('ARTIFACT_HASH_MISMATCH', 'artifact hash map is malformed');
  }
  for (const [file, digest] of entries) {
    if (typeof digest !== 'string' || !SHA256.test(digest)) {
      fail('ARTIFACT_HASH_MISMATCH', `manifest hash for ${file} is malformed`);
    }
    if (!Object.hasOwn(actual, file)) fail('ARTIFACT_HASH_MISMATCH', `artifact ${file} differs from the manifest`);
    const got = actual[file];
    if (typeof got !== 'string' || !SHA256.test(got) || got.toLowerCase() !== digest.toLowerCase()) {
      fail('ARTIFACT_HASH_MISMATCH', `artifact ${file} differs from the manifest`);
    }
  }
}
