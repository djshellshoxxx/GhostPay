import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  PINNED_TFHE_JS_ASSETS,
  PINNED_WASM,
  QualificationError,
  captureProvenance,
  compareProvenance,
  deserializeStrictProvenList,
  verifyPinnedTfheJsAssets,
  verifyPinnedWasmBytes,
} from './tfhe-provenance.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

test('captureProvenance collects commit, lockfile, SDK deps, runner files, and verified TFHE 1.5.3 WASM', () => {
  const prov = captureProvenance({ repoRoot: REPO_ROOT });
  assert.match(prov.gitCommit, /^[0-9a-f]{40}$/);
  assert.equal(typeof prov.gitDirty, 'boolean');
  assert.match(prov.lockfileSha256, /^[0-9a-f]{64}$/);
  assert.equal(prov.dependencies['@zama-fhe/sdk'].version, '3.7.1');
  assert.equal(prov.dependencies['@fhevm/sdk'].version, '0.13.2');
  assert.match(prov.dependencies['@zama-fhe/sdk'].packageJsonSha256, /^[0-9a-f]{64}$/);
  assert.ok(prov.dependencies['@zama-fhe/sdk'].integrity.startsWith('sha512-'));
  assert.ok(prov.dependencies['@fhevm/sdk'].integrity.startsWith('sha512-'));
  assert.ok(prov.dependencies['@playwright/test'].version);
  assert.equal(prov.wasm.size, PINNED_WASM.size);
  assert.equal(prov.wasm.sha256, PINNED_WASM.sha256);
  assert.equal(prov.wasm.verified, true);
  assert.ok(Object.keys(prov.runnerFiles).length >= 2);
});

test('compareProvenance detects commit, lockfile, dependency, runner, dirty tree, and WASM mismatches', () => {
  const base = captureProvenance({ repoRoot: REPO_ROOT });
  const cleanBase = { ...base, gitDirty: false };

  assert.doesNotThrow(() => compareProvenance(cleanBase, cleanBase));

  const badCommit = { ...cleanBase, gitCommit: '0'.repeat(40) };
  assert.throws(
    () => compareProvenance(badCommit, cleanBase),
    (e) => e instanceof QualificationError && e.code === 'COMMIT_MISMATCH',
  );

  const badLock = { ...cleanBase, lockfileSha256: 'a'.repeat(64) };
  assert.throws(
    () => compareProvenance(badLock, cleanBase),
    (e) => e instanceof QualificationError && e.code === 'LOCKFILE_MISMATCH',
  );

  const badDepVersion = {
    ...cleanBase,
    dependencies: {
      ...cleanBase.dependencies,
      '@zama-fhe/sdk': { ...cleanBase.dependencies['@zama-fhe/sdk'], version: '3.7.2' },
    },
  };
  assert.throws(
    () => compareProvenance(badDepVersion, cleanBase),
    (e) => e instanceof QualificationError && e.code === 'DEPENDENCY_MISMATCH',
  );

  const badDepIntegrity = {
    ...cleanBase,
    dependencies: {
      ...cleanBase.dependencies,
      '@fhevm/sdk': { ...cleanBase.dependencies['@fhevm/sdk'], integrity: 'sha512-tampered' },
    },
  };
  assert.throws(
    () => compareProvenance(badDepIntegrity, cleanBase),
    (e) => e instanceof QualificationError && e.code === 'DEPENDENCY_MISMATCH',
  );

  const badPkgJsonSha = {
    ...cleanBase,
    dependencies: {
      ...cleanBase.dependencies,
      '@zama-fhe/sdk': { ...cleanBase.dependencies['@zama-fhe/sdk'], packageJsonSha256: 'e'.repeat(64) },
    },
  };
  assert.throws(
    () => compareProvenance(badPkgJsonSha, cleanBase),
    (e) => e instanceof QualificationError && e.code === 'DEPENDENCY_MISMATCH',
  );

  const badWasm = { ...cleanBase, wasm: { ...cleanBase.wasm, sha256: 'f'.repeat(64) } };
  assert.throws(
    () => compareProvenance(badWasm, cleanBase),
    (e) => e instanceof QualificationError && e.code === 'WASM_HASH_MISMATCH',
  );

  const firstRunner = Object.keys(cleanBase.runnerFiles)[0];
  const badRunner = {
    ...cleanBase,
    runnerFiles: { ...cleanBase.runnerFiles, [firstRunner]: 'b'.repeat(64) },
  };
  assert.throws(
    () => compareProvenance(badRunner, cleanBase),
    (e) => e instanceof QualificationError && e.code === 'RUNNER_HASH_MISMATCH',
  );

  const dirty = { ...cleanBase, gitDirty: true };
  // Default compareProvenance refuses dirty receipts fail-closed without allowDirty (H-5).
  assert.throws(
    () => compareProvenance(dirty, cleanBase),
    (e) => e instanceof QualificationError && e.code === 'DIRTY_WORKING_TREE',
  );
  assert.throws(
    () => compareProvenance(dirty, cleanBase, { requireClean: true, allowDirty: false }),
    (e) => e instanceof QualificationError && e.code === 'DIRTY_WORKING_TREE',
  );
  assert.throws(
    () => compareProvenance(dirty, cleanBase, { requireClean: true, allowDirty: true }),
    (e) => e instanceof QualificationError && e.code === 'INVALID_ARGS',
  );
  assert.doesNotThrow(() => compareProvenance(dirty, cleanBase, { requireClean: false, allowDirty: true }));
  assert.throws(
    () => compareProvenance({ ...cleanBase, gitDirty: 'no' }, cleanBase, { allowDirty: true }),
    QualificationError,
  );
  assert.throws(
    () => compareProvenance(badDepIntegrity, undefined, { requireClean: false, allowDirty: true }),
    (e) => e instanceof QualificationError && e.code === 'DEPENDENCY_MISMATCH',
  );
});

test('verifyPinnedWasmBytes and verifyPinnedTfheJsAssets reject tampered or truncated assets', () => {
  assert.throws(
    () => verifyPinnedWasmBytes(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0])),
    (e) => e instanceof QualificationError && e.code === 'WASM_HASH_MISMATCH',
  );

  const tfheDir = resolve(REPO_ROOT, 'node_modules/@fhevm/sdk/wasm/tfhe/v1.5.3');
  const verifiedJs = verifyPinnedTfheJsAssets(tfheDir);
  assert.equal(Object.keys(verifiedJs).length, Object.keys(PINNED_TFHE_JS_ASSETS).length);
  for (const name of Object.keys(PINNED_TFHE_JS_ASSETS)) {
    assert.equal(verifiedJs[name].sha256, PINNED_TFHE_JS_ASSETS[name].sha256);
    assert.equal(verifiedJs[name].size, PINNED_TFHE_JS_ASSETS[name].size);
    assert.ok(verifiedJs[name].bytes instanceof Buffer);
  }
});

test('deserializeStrictProvenList rejects trailing bytes and non-canonical re-serialization mismatches', () => {
  const canonicalPayload = Uint8Array.from([10, 20, 30, 40]);
  const fakeTfhe = {
    ProvenCompactCiphertextList: {
      safe_deserialize(buf) {
        if (buf.length < 4) throw new Error('truncated');
        return {
          len: () => 1,
          safe_serialize: () => Uint8Array.from(canonicalPayload),
        };
      },
    },
  };

  const okList = deserializeStrictProvenList(fakeTfhe, canonicalPayload, 1024n);
  assert.equal(okList.len(), 1);

  assert.throws(
    () => deserializeStrictProvenList(fakeTfhe, Uint8Array.from([10, 20, 30, 40, 0x01]), 1024n),
    (e) => e instanceof QualificationError && e.code === 'NON_CANONICAL_PROOF',
  );

  assert.throws(
    () => deserializeStrictProvenList(fakeTfhe, Uint8Array.from([10, 20, 30, 99]), 1024n),
    (e) => e instanceof QualificationError && e.code === 'NON_CANONICAL_PROOF',
  );

  assert.throws(
    () => deserializeStrictProvenList(fakeTfhe, new Uint8Array(0), 1024n),
    (e) => e instanceof QualificationError && e.code === 'NON_CANONICAL_PROOF',
  );
});
