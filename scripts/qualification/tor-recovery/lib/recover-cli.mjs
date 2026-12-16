// Runs the independent recovery script (scripts/recovery/stealth-export-recover.mjs, owned by #931) as a black box.
import { cpSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSandboxed, repoRoot } from './sandbox.mjs';

export const SCRIPT = join(repoRoot, 'scripts/recovery/stealth-export-recover.mjs');

/** `passphrase` goes to stdin only (the script refuses argv and environment). */
export function runRecover(box, { file, args = [], passphrase, script = SCRIPT, nodeFlags = [], ...sandbox }) {
  return runSandboxed({
    sandbox: box, command: process.execPath, args: [...nodeFlags, script, file, ...args],
    input: passphrase === undefined ? undefined : `${passphrase}\n`, ...sandbox,
  });
}

/**
 * Copies the script and its two @noble packages into `dest` (nothing else), the smallest kit a person could carry to
 * another computer that has Node 22. Returns the script path inside the kit.
 */
export function vendorRecoveryKit(dest) {
  mkdirSync(join(dest, 'node_modules', '@noble'), { recursive: true });
  cpSync(SCRIPT, join(dest, 'stealth-export-recover.mjs'));
  for (const [name, entry] of [['curves', '@noble/curves/secp256k1.js'], ['hashes', '@noble/hashes/sha3.js']]) {
    cpSync(dirname(fileURLToPath(import.meta.resolve(entry))), join(dest, 'node_modules', '@noble', name), { recursive: true, dereference: true });
  }
  return join(dest, 'stealth-export-recover.mjs');
}
