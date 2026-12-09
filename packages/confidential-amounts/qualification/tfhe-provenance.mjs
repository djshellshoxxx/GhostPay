// Exact provenance binding for P13 TFHE local qualification.
// Binds git commit, working-tree cleanliness, lockfile hash, installed SDK/Playwright versions & integrities,
// qualification script hashes, and pinned TFHE 1.5.3 WASM bytes.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

export const PINNED_WASM = Object.freeze({
  file: '@fhevm/sdk/wasm/tfhe/v1.5.3/tfhe_bg.wasm',
  version: '1.5.3',
  size: 4_997_890,
  sha256: 'dd349c2e34834527890a80e1b70bf5ee57a02aabb7f65e32a1bca654db9201ec',
});

export const PINNED_TFHE_JS_ASSETS = Object.freeze({
  'tfhe.js': Object.freeze({
    size: 876_046,
    sha256: 'cb8e0dee807d9680172cc231afc1ddcd7464874668372fa9ae302712e907e79e',
  }),
  'startWorkers.js': Object.freeze({
    size: 60_946,
    sha256: '84c81e3d31eb73d20eb7729efb75d72c79a4dbedf10e0bd48c23c6b2960c8772',
  }),
  'tfhe-worker.mjs': Object.freeze({
    size: 26_294,
    sha256: '3f93fe86a8dfa6e25ae5fcfe28d19833219cba8f45f81c6dd05c2f3cc5323c52',
  }),
});

export const PINNED_SDK_EXPECTATIONS = Object.freeze({
  '@zama-fhe/sdk': Object.freeze({
    version: '3.7.1',
    integrity: 'sha512-TDW76u6Tqu+/6tpwqJ3/fw2ZdUC/KAZ1WctuzDkncABbg0mOkM3xFyPyfsI7hfS6f4FnwdZKNlu0F4VdTVvJpg==',
  }),
  '@fhevm/sdk': Object.freeze({
    version: '0.13.2',
    integrity: 'sha512-M1ZUKdRJedxRa57bVeQ7jrzVP6hKAXjS8WabvMNJKBui7C2ZXDsvoyb7qpLqYib85obA+OQTwcPZV/oxWfciWA==',
  }),
});

export class QualificationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'QualificationError';
    this.code = code;
  }
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function tryGit(repoRoot, args) {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', timeout: 5000 }).trim();
}

export function verifyPinnedWasmBytes(wasmBytes) {
  if (!(wasmBytes instanceof Uint8Array)) {
    throw new QualificationError('WASM_HASH_MISMATCH', 'TFHE WASM payload must be bytes');
  }
  const digest = sha256Hex(wasmBytes);
  if (wasmBytes.length !== PINNED_WASM.size || digest !== PINNED_WASM.sha256) {
    throw new QualificationError(
      'WASM_HASH_MISMATCH',
      `pinned TFHE WASM mismatch: size=${wasmBytes.length} (expected ${PINNED_WASM.size}), sha256=${digest}`,
    );
  }
  return {
    file: PINNED_WASM.file,
    version: PINNED_WASM.version,
    size: wasmBytes.length,
    sha256: digest,
    verified: true,
  };
}

export function verifyPinnedTfheJsAssets(tfheDir) {
  if (typeof tfheDir !== 'string' || tfheDir.trim() === '' || tfheDir.includes('\0')) {
    throw new QualificationError('WASM_HASH_MISMATCH', 'TFHE asset directory path is invalid');
  }
  const verified = {};
  for (const [fileName, expected] of Object.entries(PINNED_TFHE_JS_ASSETS)) {
    const absPath = join(tfheDir, fileName);
    let st;
    try {
      st = lstatSync(absPath);
    } catch {
      throw new QualificationError('WASM_HASH_MISMATCH', `missing pinned TFHE JS asset: ${fileName}`);
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new QualificationError('WASM_HASH_MISMATCH', `pinned TFHE JS asset must be a regular non-symlink file: ${fileName}`);
    }
    const buf = readFileSync(absPath);
    const digest = sha256Hex(buf);
    if (buf.length !== expected.size || digest !== expected.sha256) {
      throw new QualificationError(
        'WASM_HASH_MISMATCH',
        `pinned TFHE JS asset ${fileName} mismatch: size=${buf.length} (expected ${expected.size}), sha256=${digest}`,
      );
    }
    verified[fileName] = { size: buf.length, sha256: digest, bytes: buf };
  }
  return verified;
}

export function loadVerifiedPinnedWasm({ repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const pkgAnchor = join(repoRoot, 'packages/confidential-amounts/package.json');
  const req = createRequire(existsSync(pkgAnchor) ? pkgAnchor : import.meta.url);
  const enginePkgPath = req.resolve('@fhevm/sdk/package.json');
  const tfheDir = join(dirname(enginePkgPath), 'wasm', 'tfhe', `v${PINNED_WASM.version}`);
  const wasmPath = join(tfheDir, 'tfhe_bg.wasm');
  let st;
  try {
    st = lstatSync(wasmPath);
  } catch {
    throw new QualificationError('WASM_HASH_MISMATCH', 'missing pinned TFHE WASM file');
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new QualificationError('WASM_HASH_MISMATCH', 'pinned TFHE WASM must be a regular non-symlink file');
  }
  const wasmBytes = readFileSync(wasmPath);
  const wasmMeta = verifyPinnedWasmBytes(wasmBytes);
  verifyPinnedTfheJsAssets(tfheDir);
  return { tfheDir, wasmPath, wasmBytes, wasmMeta };
}

export function captureProvenance({ repoRoot = DEFAULT_REPO_ROOT, verifyWasm = true } = {}) {
  const absRoot = resolve(repoRoot);
  const gitCommit = tryGit(absRoot, ['rev-parse', 'HEAD']);
  if (!/^[0-9a-f]{40}$/.test(gitCommit)) {
    throw new QualificationError('COMMIT_MISMATCH', 'could not resolve 40-hex HEAD commit');
  }
  const porcelain = tryGit(absRoot, ['status', '--porcelain']);
  const gitDirty = porcelain.length > 0;

  const lockPath = join(absRoot, 'package-lock.json');
  const lockBytes = readFileSync(lockPath);
  const lockfileSha256 = sha256Hex(lockBytes);
  const lockJson = JSON.parse(lockBytes.toString('utf8'));

  const pkgAnchor = join(absRoot, 'packages/confidential-amounts/package.json');
  const req = createRequire(existsSync(pkgAnchor) ? pkgAnchor : import.meta.url);

  const dependencies = {};
  for (const name of ['@zama-fhe/sdk', '@fhevm/sdk', '@playwright/test']) {
    const pkgPath = req.resolve(`${name}/package.json`);
    const pkgJson = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const locked = lockJson.packages?.[`node_modules/${name}`];
    if (!locked || locked.version !== pkgJson.version || typeof locked.integrity !== 'string') {
      throw new QualificationError(
        'DEPENDENCY_MISMATCH',
        `${name} installed version (${pkgJson.version}) does not match package-lock.json (${locked?.version ?? 'missing'})`,
      );
    }
    const expectedPin = PINNED_SDK_EXPECTATIONS[name];
    if (expectedPin) {
      if (pkgJson.version !== expectedPin.version) {
        throw new QualificationError(
          'DEPENDENCY_MISMATCH',
          `${name} version ${pkgJson.version} differs from pinned ${expectedPin.version}`,
        );
      }
      if (expectedPin.integrity && locked.integrity !== expectedPin.integrity) {
        throw new QualificationError(
          'DEPENDENCY_MISMATCH',
          `${name} lockfile integrity differs from pinned SDK provenance`,
        );
      }
    }
    dependencies[name] = {
      version: pkgJson.version,
      integrity: locked.integrity,
      packageJsonSha256: sha256Hex(readFileSync(pkgPath)),
    };
  }

  const qualDir = join(absRoot, 'packages/confidential-amounts/qualification');
  const runnerFiles = {};
  const entries = readdirSync(qualDir, { withFileTypes: true })
    .filter((d) => d.isFile() && /^(?:tfhe|chromium|browser).*\.mjs$/.test(d.name) && !d.name.endsWith('.test.mjs'))
    .map((d) => d.name)
    .sort();
  for (const name of entries) {
    runnerFiles[`packages/confidential-amounts/qualification/${name}`] = sha256Hex(readFileSync(join(qualDir, name)));
  }

  let wasm;
  if (verifyWasm) {
    wasm = loadVerifiedPinnedWasm({ repoRoot: absRoot }).wasmMeta;
  } else {
    wasm = { ...PINNED_WASM, verified: false };
  }

  return {
    gitCommit,
    gitDirty,
    lockfileSha256,
    dependencies,
    runnerFiles,
    wasm,
  };
}

export function compareProvenance(
  recorded,
  expected,
  { allowDirty = false, requireClean = false, checkRunnerFiles = true } = {},
) {
  if (requireClean && allowDirty) {
    throw new QualificationError('INVALID_ARGS', 'cannot combine requireClean and allowDirty');
  }
  if (!recorded || typeof recorded !== 'object' || Array.isArray(recorded)) {
    throw new QualificationError('PROVENANCE_INVALID', 'missing recorded provenance');
  }
  if (typeof recorded.gitCommit !== 'string' || !/^[0-9a-f]{40}$/.test(recorded.gitCommit)) {
    throw new QualificationError('COMMIT_MISMATCH', 'recorded provenance missing valid 40-hex gitCommit');
  }
  if (typeof recorded.gitDirty !== 'boolean') {
    throw new QualificationError('PROVENANCE_INVALID', 'recorded provenance missing boolean gitDirty flag');
  }
  if (typeof recorded.lockfileSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(recorded.lockfileSha256)) {
    throw new QualificationError('LOCKFILE_MISMATCH', 'recorded provenance missing valid 64-hex lockfileSha256');
  }
  if (
    !recorded.wasm ||
    recorded.wasm.size !== PINNED_WASM.size ||
    recorded.wasm.sha256 !== PINNED_WASM.sha256 ||
    recorded.wasm.verified !== true
  ) {
    throw new QualificationError('WASM_HASH_MISMATCH', 'recorded TFHE WASM provenance does not match pinned v1.5.3 digest');
  }
  const recDeps = recorded.dependencies;
  if (!recDeps || typeof recDeps !== 'object' || Array.isArray(recDeps)) {
    throw new QualificationError('DEPENDENCY_MISMATCH', 'recorded provenance missing dependencies map');
  }
  for (const [name, pinned] of Object.entries(PINNED_SDK_EXPECTATIONS)) {
    const rec = recDeps[name];
    if (
      !rec ||
      rec.version !== pinned.version ||
      rec.integrity !== pinned.integrity ||
      typeof rec.packageJsonSha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(rec.packageJsonSha256)
    ) {
      throw new QualificationError(
        'DEPENDENCY_MISMATCH',
        `pinned dependency ${name} mismatch: recorded=${rec?.version ?? 'missing'} expected=${pinned.version}`,
      );
    }
  }
  const pw = recDeps['@playwright/test'];
  if (
    !pw ||
    typeof pw.version !== 'string' ||
    pw.version.length === 0 ||
    typeof pw.integrity !== 'string' ||
    pw.integrity.length === 0 ||
    typeof pw.packageJsonSha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(pw.packageJsonSha256)
  ) {
    throw new QualificationError('DEPENDENCY_MISMATCH', 'recorded provenance missing valid @playwright/test metadata');
  }
  const recRunners = recorded.runnerFiles;
  if (!recRunners || typeof recRunners !== 'object' || Array.isArray(recRunners) || Object.keys(recRunners).length === 0) {
    throw new QualificationError('PROVENANCE_INVALID', 'recorded provenance missing runnerFiles hashes');
  }
  for (const [k, h] of Object.entries(recRunners)) {
    if (typeof h !== 'string' || !/^[0-9a-f]{64}$/.test(h)) {
      throw new QualificationError('RUNNER_HASH_MISMATCH', `invalid recorded runner hash for ${k}`);
    }
  }
  if ((requireClean || !allowDirty) && recorded.gitDirty !== false) {
    throw new QualificationError('DIRTY_WORKING_TREE', 'receipt recorded from dirty working tree without allowDirty');
  }
  if (!expected) return;

  if (typeof expected.gitDirty !== 'boolean') {
    throw new QualificationError('PROVENANCE_INVALID', 'expected provenance missing boolean gitDirty flag');
  }
  if ((requireClean || !allowDirty) && expected.gitDirty !== false) {
    throw new QualificationError('DIRTY_WORKING_TREE', 'current repository working tree is dirty');
  }
  if (recorded.gitCommit !== expected.gitCommit) {
    throw new QualificationError(
      'COMMIT_MISMATCH',
      `receipt commit ${recorded.gitCommit} does not match expected ${expected.gitCommit}`,
    );
  }
  if (recorded.lockfileSha256 !== expected.lockfileSha256) {
    throw new QualificationError(
      'LOCKFILE_MISMATCH',
      `receipt lockfile SHA-256 ${recorded.lockfileSha256} does not match expected ${expected.lockfileSha256}`,
    );
  }
  const expDeps = expected.dependencies ?? {};
  for (const name of Object.keys(expDeps)) {
    const exp = expDeps[name];
    const rec = recDeps[name];
    if (
      !rec ||
      rec.version !== exp.version ||
      rec.integrity !== exp.integrity ||
      rec.packageJsonSha256 !== exp.packageJsonSha256
    ) {
      throw new QualificationError(
        'DEPENDENCY_MISMATCH',
        `dependency ${name} mismatch: recorded=${rec?.version ?? 'missing'} expected=${exp.version}`,
      );
    }
  }
  if (checkRunnerFiles && expected.runnerFiles) {
    const expKeys = Object.keys(expected.runnerFiles).sort();
    const recKeys = Object.keys(recRunners).sort();
    if (expKeys.length !== recKeys.length || expKeys.some((k, i) => k !== recKeys[i])) {
      throw new QualificationError('RUNNER_HASH_MISMATCH', 'qualification runner file set changed since receipt creation');
    }
    for (const k of expKeys) {
      if (recRunners[k] !== expected.runnerFiles[k]) {
        throw new QualificationError('RUNNER_HASH_MISMATCH', `runner file hash mismatch for ${k}`);
      }
    }
  }
}

export function deserializeStrictProvenList(tfhe, bytes, limit) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new QualificationError('NON_CANONICAL_PROOF', 'serialized proof must be a non-empty byte array');
  }
  const list = tfhe.ProvenCompactCiphertextList.safe_deserialize(bytes, limit);
  const canonical = list.safe_serialize(limit);
  if (canonical.length !== bytes.length || !Buffer.from(canonical).equals(Buffer.from(bytes))) {
    throw new QualificationError(
      'NON_CANONICAL_PROOF',
      `serialized proof rejected: trailing or non-canonical bytes (input=${bytes.length}, canonical=${canonical.length})`,
    );
  }
  return list;
}
