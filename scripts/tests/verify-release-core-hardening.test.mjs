import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { validateSbom, verifyDetachedSignature, verifyRelease, verifySignedPolicy } from '../release/verify-release-core.mjs';

const PRIMARY_FPR = '1111111111111111111111111111111111111111';
const SUBKEY_FPR = '2222222222222222222222222222222222222222';
const COMMIT = 'a'.repeat(40);

function withFakeGpg(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'gp-fake-gpg-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const gpg = join(bin, 'gpg');
  writeFileSync(
    gpg,
    '#!/usr/bin/env node\n'
    + 'const args = process.argv.slice(2);\n'
    + 'if (args.includes("--import") || args.includes("--import-ownertrust")) process.exit(0);\n'
    + 'if (args.includes("--with-colons")) {\n'
    + `  process.stdout.write("pub:u:4096:1:${PRIMARY_FPR.slice(-16)}:1700000000:::u:::scESC::::::\\nfpr:::::::::${PRIMARY_FPR}:\\n");\n`
    + '  process.exit(0);\n'
    + '}\n'
    + 'if (args.includes("--verify")) {\n'
    + '  process.stdout.write(\n'
    + '    "[GNUPG:] GOODSIG 1111111111111111 Test Signer\\n"\n'
    + `    + "[GNUPG:] VALIDSIG ${SUBKEY_FPR} 2026-12-26 1798243200 0 4 0 1 8 00 ${PRIMARY_FPR}\\n"\n`
    + '  );\n'
    + '  process.exit(0);\n'
    + '}\n'
    + 'process.exit(1);\n',
  );
  chmodSync(gpg, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath ?? ''}`;
  try {
    fn(dir);
  } finally {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('validateSbom rejects truncated or overlong even-length SHA-512 hex digests', () => {
  const bom = (hex) => Buffer.from(JSON.stringify({
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    components: [{
      type: 'library',
      name: 'demo',
      version: '1.0.0',
      hashes: [{ alg: 'SHA-512', content: hex }],
    }],
  }));
  const lock = Buffer.from(JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { name: 'root', version: '1.0.0' },
      'node_modules/demo': { version: '1.0.0' },
    },
  }));
  const shortRes = validateSbom(bom('ab'.repeat(32)), { lockfileBytes: lock });
  assert.ok(shortRes.errors.some((e) => /malformed SHA-512 hex digest/.test(e)), shortRes.errors.join('\n'));
  const longRes = validateSbom(bom('ab'.repeat(65)), { lockfileBytes: lock });
  assert.ok(longRes.errors.some((e) => /malformed SHA-512 hex digest/.test(e)), longRes.errors.join('\n'));
  const exactRes = validateSbom(bom('ab'.repeat(64)), { lockfileBytes: lock });
  assert.ok(!exactRes.errors.some((e) => /malformed SHA-512 hex digest/.test(e)), exactRes.errors.join('\n'));
});

test('verifyDetachedSignature extracts PGP signing subkey fingerprint and verifySignedPolicy revokes it', () => {
  withFakeGpg((dir) => {
    const trustDir = join(dir, 'trust');
    const artDir = join(dir, 'art');
    mkdirSync(trustDir, { recursive: true });
    mkdirSync(artDir, { recursive: true });
    const keys = join(trustDir, 'keys.asc');
    const sig = join(artDir, 'SHA256SUMS.asc');
    const policyPath = join(trustDir, 'policy.json');
    const policySig = join(trustDir, 'policy.json.asc');
    writeFileSync(keys, '-----BEGIN PGP PUBLIC KEY BLOCK-----\nfake\n-----END PGP PUBLIC KEY BLOCK-----\n');
    writeFileSync(sig, '-----BEGIN PGP SIGNATURE-----\nfake\n-----END PGP SIGNATURE-----\n');
    writeFileSync(policyPath, JSON.stringify({
      schemaVersion: 1,
      generatedAt: '2026-12-01T00:00:00Z',
      expiresAt: '2027-01-01T00:00:00Z',
      revokedSigners: [SUBKEY_FPR],
    }));
    writeFileSync(policySig, '-----BEGIN PGP SIGNATURE-----\nfake\n-----END PGP SIGNATURE-----\n');

    const detached = verifyDetachedSignature({
      payloadBytes: Buffer.from('hello'),
      signaturePath: sig,
      pgpKeysPath: keys,
      artifactDirs: [artDir],
    });
    assert.equal(detached.ok, true, detached.error ?? '');
    assert.equal(detached.fingerprint, PRIMARY_FPR);
    assert.equal(detached.signingFingerprint, SUBKEY_FPR);

    const pol = verifySignedPolicy({
      policyPath,
      policySigPath: policySig,
      pgpKeysPath: keys,
      artifactDirs: [artDir],
      signers: [{ format: 'pgp', principal: detached.principal, fingerprint: detached.fingerprint, signingFingerprint: detached.signingFingerprint }],
      nowMs: Date.parse('2026-12-26T00:00:00Z'),
    });
    assert.equal(pol.status, 'revoked', JSON.stringify(pol));
    assert.ok(pol.errors.some((e) => /REVOKED/.test(e)));
  });
});

test('verifyRelease preserves downgrade-rejected policyStatus when policy also reports stale-warning', () => {
  withFakeGpg((dir) => {
    const trustDir = join(dir, 'trust');
    const artDir = join(dir, 'art');
    mkdirSync(trustDir, { recursive: true });
    mkdirSync(artDir, { recursive: true });
    const bundle = Buffer.from('fake-bundle');
    const bundleSha = createHash('sha256').update(bundle).digest('hex');
    const tarPath = join(artDir, 'ghostpay-v1.0.0.tar.gz');
    writeFileSync(tarPath, bundle);
    const manifestObj = {
      format: 'ghostpay-release-manifest/1',
      version: 'v1.0.0',
      commit: COMMIT,
      artifacts: { 'ghostpay-v1.0.0.tar.gz': { sha256: bundleSha, bytes: bundle.length } },
    };
    const manifestBuf = Buffer.from(JSON.stringify(manifestObj));
    const manifestSha = createHash('sha256').update(manifestBuf).digest('hex');
    const manifestPath = join(artDir, 'release-manifest.json');
    const sumsPath = join(artDir, 'SHA256SUMS');
    writeFileSync(manifestPath, manifestBuf);
    writeFileSync(sumsPath, `${bundleSha}  ghostpay-v1.0.0.tar.gz\n${manifestSha}  release-manifest.json\n`);
    const keys = join(trustDir, 'keys.asc');
    const policyPath = join(trustDir, 'policy.json');
    const policySig = join(trustDir, 'policy.json.asc');
    writeFileSync(keys, '-----BEGIN PGP PUBLIC KEY BLOCK-----\nfake\n-----END PGP PUBLIC KEY BLOCK-----\n');
    writeFileSync(policyPath, JSON.stringify({
      schemaVersion: 1,
      generatedAt: '2026-01-01T00:00:00Z',
      expiresAt: '2026-12-01T00:00:00Z',
    }));
    writeFileSync(policySig, '-----BEGIN PGP SIGNATURE-----\nfake\n-----END PGP SIGNATURE-----\n');

    const res = verifyRelease({
      tarballPath: tarPath,
      sumsPath,
      manifestPath,
      expectedCommit: COMMIT,
      minVersion: 'v2.0.0',
      policyPath,
      policySigPath: policySig,
      pgpKeysPath: keys,
      nowMs: Date.parse('2026-12-26T00:00:00Z'),
    });
    assert.equal(res.ok, false);
    assert.ok(res.warnings.length > 0, JSON.stringify(res));
    assert.equal(res.verdicts.policyStatus, 'downgrade-rejected', JSON.stringify(res));
  });
});
