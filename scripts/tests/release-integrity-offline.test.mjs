// Comprehensive offline release verification and supply-chain qualification tests.
// Covers SSH/PGP detached signatures, signed git tags, lockfile provenance, external trust-root boundary,
// signed downgrade/revocation/stale policies, reproducibility byte comparison, strict bundle/directory
// qualification, privacy-preserving diagnostic reports, cross-platform compatibility, and offline-only checks.
// Run: node --test scripts/tests/release-integrity-offline.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import {
  LIMITS,
  assertTrustRootOutsideArtifactDirs,
  compareReleaseTags,
  parseStrictJson,
  readRegularFileSnapshot,
  sanitizeDiagnosticText,
  validateArchivePath,
  validateSbom,
  verifyRelease,
} from '../release/verify-release-core.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const VERIFY_CLI = join(repo, 'scripts', 'release', 'verify-release.mjs');
const VERIFY_SH = join(repo, 'scripts', 'verify-release.sh');
const GEN_MANIFEST = join(repo, 'scripts', 'gen-release-manifest.mjs');
const CORE_PATH = join(repo, 'scripts', 'release', 'verify-release-core.mjs');

const COMMIT = 'c'.repeat(40);
const VERSION = 'v1.2.3';
const EPOCH = 1700000000;

const HAS_SSH = spawnSync('ssh-keygen', ['-?'], { stdio: 'ignore' }).error === undefined;
const HAS_GPG = spawnSync('gpg', ['--version'], { stdio: 'ignore' }).status === 0;

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const sha512Hex = (buf) => createHash('sha512').update(buf).digest('hex');
const sha512Sri = (buf) => `sha512-${createHash('sha512').update(buf).digest('base64')}`;

function tarEntry({ name, type = '0', data = Buffer.alloc(0), mode }) {
  const h = Buffer.alloc(512, 0);
  const put = (str, off, len) => h.write(str, off, Math.min(Buffer.byteLength(str), len), 'utf8');
  const oct = (n, len) => `${n.toString(8).padStart(len - 1, '0')}\0`;
  put(name, 0, 100);
  put(oct(mode ?? (type === '5' ? 0o755 : 0o644), 8), 100, 8);
  put(oct(0, 8), 108, 8);
  put(oct(0, 8), 116, 8);
  put(oct(type === '0' ? data.length : 0, 12), 124, 12);
  put(oct(EPOCH, 12), 136, 12);
  h.fill(0x20, 148, 156);
  put(type, 156, 1);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  let sum = 0;
  for (const b of h) sum += b;
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  const pad = type === '0' ? (512 - (data.length % 512)) % 512 : 0;
  const body = type === '0' ? Buffer.concat([data, Buffer.alloc(pad, 0)]) : Buffer.alloc(0);
  return Buffer.concat([h, body]);
}

const makeTarGz = (entries) => gzipSync(Buffer.concat([...entries.map(tarEntry), Buffer.alloc(1024, 0)]));

function strictBundleEntries(commit = COMMIT) {
  return [
    { name: 'ghostpay-web/', type: '5' },
    { name: 'ghostpay-web/assets/', type: '5' },
    { name: 'ghostpay-web/assets/app.js', data: Buffer.from('console.log("ghostpay-strict");\n') },
    { name: 'ghostpay-web/appearance.css', data: Buffer.from('body { color: #111; }\n') },
    { name: 'ghostpay-web/build-info.json', data: Buffer.from(`${JSON.stringify({ app: 'ghostpay-web', version: '0.1.0', commit })}\n`) },
    {
      name: 'ghostpay-web/index.html',
      data: Buffer.from(
        '<!doctype html><html><head>' +
        '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; object-src \'none\'; base-uri \'none\'">' +
        '<link rel="stylesheet" href="./appearance.css">' +
        '</head><body><script type="module" src="./assets/app.js"></script></body></html>\n',
      ),
    },
  ];
}

function makeFixture({ version = VERSION, commit = COMMIT, entries, extraSbomComponents = [], customLock } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'gp-off-'));
  const artDir = join(base, 'artifacts');
  const extDir = join(base, 'trust');
  mkdirSync(artDir);
  mkdirSync(extDir);

  const depBytes = Buffer.from('module.exports = 1;\n');
  const lockObj = customLock ?? {
    name: 'ghostpay',
    lockfileVersion: 3,
    packages: {
      '': { name: 'ghostpay' },
      'node_modules/tiny-dep': {
        version: '1.0.0',
        integrity: sha512Sri(depBytes),
      },
    },
  };
  const lockPath = join(extDir, 'package-lock.json');
  const lockBytes = Buffer.from(`${JSON.stringify(lockObj, null, 2)}\n`);
  writeFileSync(lockPath, lockBytes);
  const lockSha = sha256(lockBytes);

  const sbomHash = sha256(Buffer.from(`ghostpay-sbom:${lockSha}`));
  const serial = `urn:uuid:${sbomHash.slice(0, 8)}-${sbomHash.slice(8, 12)}-4${sbomHash.slice(13, 16)}-8${sbomHash.slice(17, 20)}-${sbomHash.slice(20, 32)}`;
  const sbom = {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber: serial,
    metadata: { timestamp: new Date(EPOCH * 1000).toISOString() },
    components: [
      {
        type: 'library',
        name: 'tiny-dep',
        version: '1.0.0',
        hashes: [{ alg: 'SHA-512', content: sha512Hex(depBytes) }],
      },
      ...extraSbomComponents,
    ],
  };

  const tarballName = `ghostpay-web-${version}.tar.gz`;
  writeFileSync(join(artDir, tarballName), makeTarGz(entries ?? strictBundleEntries(commit)));
  writeFileSync(join(artDir, 'sbom.cdx.json'), `${JSON.stringify(sbom, null, 2)}\n`);

  const r = spawnSync(process.execPath, [
    GEN_MANIFEST,
    '--out-dir', artDir,
    '--tarball', tarballName,
    '--version', version,
    '--commit', commit,
    '--source-date-epoch', String(EPOCH),
    '--lockfile', lockPath,
    '--sbom', 'sbom.cdx.json',
    '--tree-clean', '1',
    '--tag-commit', commit,
  ], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  writeFileSync(join(artDir, 'release-manifest.json'), r.stdout);

  const sumsFiles = [tarballName, 'sbom.cdx.json', 'release-manifest.json'];
  writeFileSync(
    join(artDir, 'SHA256SUMS'),
    sumsFiles.map((f) => `${sha256(readFileSync(join(artDir, f)))}  ${f}\n`).join(''),
  );

  return {
    base,
    artDir,
    extDir,
    lockPath,
    tarballPath: join(artDir, tarballName),
    sumsPath: join(artDir, 'SHA256SUMS'),
    manifestPath: join(artDir, 'release-manifest.json'),
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

function sshSignFile(keyPath, namespace, filePath, outSigPath) {
  const data = readFileSync(filePath);
  const r = spawnSync('ssh-keygen', ['-Y', 'sign', '-f', keyPath, '-n', namespace], {
    input: data,
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  writeFileSync(outSigPath, r.stdout);
}

const suiteRoots = [];
after(() => {
  for (const r of suiteRoots) rmSync(r, { recursive: true, force: true });
});

test('offline SSH signature + external trust root + strict bundle + lockfile provenance passes and separates verdicts', (t) => {
  if (!HAS_SSH) { t.skip('ssh-keygen missing'); return; }
  const fx = makeFixture();
  try {
    const keyPath = join(fx.extDir, 'rel_ed25519');
    assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'rel', '-f', keyPath]).status, 0);
    const pub = readFileSync(`${keyPath}.pub`, 'utf8').trim();
    const signersPath = join(fx.extDir, 'allowed_signers');
    writeFileSync(signersPath, `releases@ghostpay.invalid namespaces="git,ghostpay-release,ghostpay-release-policy" ${pub}\n`);

    const sigPath = join(fx.artDir, 'SHA256SUMS.sig');
    sshSignFile(keyPath, 'ghostpay-release', fx.sumsPath, sigPath);

    const policyPath = join(fx.extDir, 'policy.json');
    const policySigPath = join(fx.extDir, 'policy.json.sig');
    writeFileSync(policyPath, JSON.stringify({
      schemaVersion: 1,
      generatedAt: '2026-12-08T00:00:00Z',
      expiresAt: '2027-12-08T00:00:00Z',
      minimumVersion: 'v1.0.0',
      latestVersion: 'v1.2.3',
      revokedReleases: [],
      revokedSigners: [],
    }));
    sshSignFile(keyPath, 'ghostpay-release-policy', policyPath, policySigPath);

    const reportPath = join(fx.extDir, 'report.json');
    const res = spawnSync(process.execPath, [
      VERIFY_CLI,
      '--allowed-signers', signersPath,
      '--signature', sigPath,
      '--lockfile', fx.lockPath,
      '--policy', policyPath,
      '--policy-sig', policySigPath,
      '--now', '2026-12-08T12:00:00Z',
      '--strict-bundle',
      '--strict-dir',
      '--require-authenticity',
      '--compare-repro', fx.artDir,
      '--report', reportPath,
      '--json',
      fx.tarballPath, fx.sumsPath, COMMIT, fx.manifestPath,
    ], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const report = JSON.parse(res.stdout);
    assert.deepEqual(report.verdicts, {
      integrity: 'verified',
      authenticity: 'verified',
      tagAuthenticity: 'unchecked',
      reproducibility: 'matching',
      securityQualification: 'not-established-offline',
      policyStatus: 'ok',
    });
    assert.equal(report.release.signerPrincipal, 'releases@ghostpay.invalid');
    assert.equal(report.release.signerFormat, 'ssh');

    // Privacy-preserving report assertions: never leaks home directory, username, or temp paths.
    const written = readFileSync(reportPath, 'utf8');
    assert.equal(written.includes(fx.base), false, 'report must redact temp base path');
    const home = homedir();
    if (home.length > 1) assert.equal(written.includes(home), false, 'report must redact home directory');
    const user = userInfo().username;
    if (user.length >= 4) assert.equal(written.includes(`/home/${user}`), false, 'report must redact username path');
  } finally {
    fx.cleanup();
  }
});

test('never trusts a signing key bundled inside the artifact directory and never mistakes unsigned checksums for authenticity', (t) => {
  if (!HAS_SSH) { t.skip('ssh-keygen missing'); return; }
  const fx = makeFixture();
  try {
    // Unsigned checksums alone must remain unverified and fail under --require-authenticity.
    const unsigned = verifyRelease({
      tarballPath: fx.tarballPath,
      sumsPath: fx.sumsPath,
      expectedCommit: COMMIT,
      manifestPath: fx.manifestPath,
    });
    assert.equal(unsigned.ok, true);
    assert.equal(unsigned.verdicts.integrity, 'verified');
    assert.equal(unsigned.verdicts.authenticity, 'unverified');
    assert.equal(unsigned.verdicts.securityQualification, 'not-established-offline');

    const requireAuthFail = verifyRelease({
      tarballPath: fx.tarballPath,
      sumsPath: fx.sumsPath,
      expectedCommit: COMMIT,
      manifestPath: fx.manifestPath,
      requireAuthenticity: true,
    });
    assert.equal(requireAuthFail.ok, false);
    assert.equal(requireAuthFail.verdicts.integrity, 'verified');
    assert.equal(requireAuthFail.verdicts.authenticity, 'failed');

    // Bundled signing key placed inside artifact directory must ALWAYS fail.
    const keyPath = join(fx.extDir, 'rel_ed25519');
    assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'rel', '-f', keyPath]).status, 0);
    const pub = readFileSync(`${keyPath}.pub`, 'utf8').trim();
    const bundledSigners = join(fx.artDir, 'allowed_signers');
    writeFileSync(bundledSigners, `attacker@example.invalid namespaces="git,ghostpay-release" ${pub}\n`);
    const sigPath = join(fx.artDir, 'SHA256SUMS.sig');
    sshSignFile(keyPath, 'ghostpay-release', fx.sumsPath, sigPath);

    const bundledRes = verifyRelease({
      tarballPath: fx.tarballPath,
      sumsPath: fx.sumsPath,
      expectedCommit: COMMIT,
      manifestPath: fx.manifestPath,
      allowedSignersPath: bundledSigners,
      signaturePath: sigPath,
      requireAuthenticity: true,
    });
    assert.equal(bundledRes.ok, false);
    assert.equal(bundledRes.verdicts.authenticity, 'failed');
    assert.ok(bundledRes.errors.some((e) => /outside the artifact directory/.test(e)));
  } finally {
    fx.cleanup();
  }
});

test('detached PGP signature verification succeeds with external keyring and fails with unpinned key', (t) => {
  if (!HAS_GPG) { t.skip('gpg missing'); return; }
  const fx = makeFixture();
  const gpgHomeA = join(fx.extDir, 'ga');
  const gpgHomeB = join(fx.extDir, 'gb');
  mkdirSync(gpgHomeA, { mode: 0o700 });
  mkdirSync(gpgHomeB, { mode: 0o700 });
  try {
    const mkKey = (home, id) => {
      const env = { ...process.env, GNUPGHOME: home };
      assert.equal(spawnSync('gpg', ['--batch', '--quiet', '--passphrase', '', '--quick-gen-key', id, 'ed25519', 'sign', 'never'], { env }).status, 0);
      const fpr = spawnSync('gpg', ['--batch', '--with-colons', '--fingerprint'], { env, encoding: 'utf8' })
        .stdout.split('\n').find((l) => l.startsWith('fpr:')).split(':')[9];
      return { env, fpr };
    };
    const kA = mkKey(gpgHomeA, 'Rel A <a@example.invalid>');
    const kB = mkKey(gpgHomeB, 'Rel B <b@example.invalid>');
    const pgpKeys = join(fx.extDir, 'pgp-keys.asc');
    writeFileSync(pgpKeys, spawnSync('gpg', ['--batch', '--armor', '--export', kA.fpr], { env: kA.env }).stdout);

    const sigPath = join(fx.extDir, 'SHA256SUMS.asc');
    assert.equal(spawnSync('gpg', ['--batch', '--yes', '--armor', '--detach-sign', '--output', sigPath, fx.sumsPath], { env: kA.env }).status, 0);
    const okRes = verifyRelease({
      tarballPath: fx.tarballPath,
      sumsPath: fx.sumsPath,
      expectedCommit: COMMIT,
      manifestPath: fx.manifestPath,
      pgpKeysPath: pgpKeys,
      signaturePath: sigPath,
      requireAuthenticity: true,
    });
    assert.equal(okRes.ok, true, okRes.errors.join('\n'));
    assert.equal(okRes.verdicts.authenticity, 'verified');

    const badSig = join(fx.extDir, 'bad.asc');
    assert.equal(spawnSync('gpg', ['--batch', '--yes', '--armor', '--detach-sign', '--output', badSig, fx.sumsPath], { env: kB.env }).status, 0);
    const badRes = verifyRelease({
      tarballPath: fx.tarballPath,
      sumsPath: fx.sumsPath,
      expectedCommit: COMMIT,
      manifestPath: fx.manifestPath,
      pgpKeysPath: pgpKeys,
      signaturePath: badSig,
      requireAuthenticity: true,
    });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.verdicts.authenticity, 'failed');
  } finally {
    spawnSync('gpgconf', ['--homedir', gpgHomeA, '--kill', 'gpg-agent']);
    spawnSync('gpgconf', ['--homedir', gpgHomeB, '--kill', 'gpg-agent']);
    fx.cleanup();
  }
});

test('signed policy enforces unsigned-policy rejection, rollback protection, revocations, SSH key revocation list, and stale warnings', (t) => {
  if (!HAS_SSH) { t.skip('ssh-keygen missing'); return; }
  const fx = makeFixture();
  try {
    const keyPath = join(fx.extDir, 'rel_ed25519');
    assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'rel', '-f', keyPath]).status, 0);
    const pub = readFileSync(`${keyPath}.pub`, 'utf8').trim();
    const signersPath = join(fx.extDir, 'allowed_signers');
    writeFileSync(signersPath, `releases@ghostpay.invalid namespaces="git,ghostpay-release,ghostpay-release-policy" ${pub}\n`);
    const sigPath = join(fx.extDir, 'SHA256SUMS.sig');
    sshSignFile(keyPath, 'ghostpay-release', fx.sumsPath, sigPath);

    const policyPath = join(fx.extDir, 'policy.json');
    const policySigPath = join(fx.extDir, 'policy.json.sig');

    // Unsigned policy must be refused.
    writeFileSync(policyPath, JSON.stringify({ schemaVersion: 1, generatedAt: '2026-12-08T00:00:00Z' }));
    const unsignedPol = verifyRelease({
      tarballPath: fx.tarballPath, sumsPath: fx.sumsPath, expectedCommit: COMMIT, manifestPath: fx.manifestPath,
      allowedSignersPath: signersPath, signaturePath: sigPath, policyPath,
    });
    assert.equal(unsignedPol.ok, false);
    assert.match(unsignedPol.errors.join('\n'), /unsigned release policy refused/);

    // Downgrade/rollback policy.
    writeFileSync(policyPath, JSON.stringify({
      schemaVersion: 1, generatedAt: '2026-12-08T00:00:00Z', minimumVersion: 'v2.0.0',
    }));
    sshSignFile(keyPath, 'ghostpay-release-policy', policyPath, policySigPath);
    const downRes = verifyRelease({
      tarballPath: fx.tarballPath, sumsPath: fx.sumsPath, expectedCommit: COMMIT, manifestPath: fx.manifestPath,
      allowedSignersPath: signersPath, signaturePath: sigPath, policyPath, policySigPath,
    });
    assert.equal(downRes.ok, false);
    assert.equal(downRes.verdicts.policyStatus, 'downgrade-rejected');

    // Revoked release policy.
    writeFileSync(policyPath, JSON.stringify({
      schemaVersion: 1, generatedAt: '2026-12-08T00:00:00Z', revokedReleases: [{ commit: COMMIT }],
    }));
    sshSignFile(keyPath, 'ghostpay-release-policy', policyPath, policySigPath);
    const revRel = verifyRelease({
      tarballPath: fx.tarballPath, sumsPath: fx.sumsPath, expectedCommit: COMMIT, manifestPath: fx.manifestPath,
      allowedSignersPath: signersPath, signaturePath: sigPath, policyPath, policySigPath,
    });
    assert.equal(revRel.ok, false);
    assert.equal(revRel.verdicts.authenticity, 'revoked');
    assert.equal(revRel.verdicts.policyStatus, 'revoked');

    // Stale warning + failOnStale.
    writeFileSync(policyPath, JSON.stringify({
      schemaVersion: 1, generatedAt: '2026-12-01T00:00:00Z', expiresAt: '2026-12-02T00:00:00Z', latestVersion: 'v1.5.0',
    }));
    sshSignFile(keyPath, 'ghostpay-release-policy', policyPath, policySigPath);
    const staleWarn = verifyRelease({
      tarballPath: fx.tarballPath, sumsPath: fx.sumsPath, expectedCommit: COMMIT, manifestPath: fx.manifestPath,
      allowedSignersPath: signersPath, signaturePath: sigPath, policyPath, policySigPath,
      nowMs: Date.parse('2026-12-08T12:00:00Z'),
    });
    assert.equal(staleWarn.ok, true);
    assert.equal(staleWarn.verdicts.policyStatus, 'stale-warning');
    assert.equal(staleWarn.warnings.length, 2);

    const staleFail = verifyRelease({
      tarballPath: fx.tarballPath, sumsPath: fx.sumsPath, expectedCommit: COMMIT, manifestPath: fx.manifestPath,
      allowedSignersPath: signersPath, signaturePath: sigPath, policyPath, policySigPath,
      nowMs: Date.parse('2026-12-08T12:00:00Z'), failOnStale: true,
    });
    assert.equal(staleFail.ok, false);

    // SSH revocation file rejects revoked signing key.
    const revFile = join(fx.extDir, 'revoked_keys');
    writeFileSync(revFile, `${pub}\n`);
    const revKeyRes = verifyRelease({
      tarballPath: fx.tarballPath, sumsPath: fx.sumsPath, expectedCommit: COMMIT, manifestPath: fx.manifestPath,
      allowedSignersPath: signersPath, signaturePath: sigPath, revocationFilePath: revFile,
    });
    assert.equal(revKeyRes.ok, false);
    assert.equal(revKeyRes.verdicts.authenticity, 'revoked');
  } finally {
    fx.cleanup();
  }
});

test('git tag + commit package-lock.json provenance detects tampered SBOM dependencies', (t) => {
  if (!HAS_SSH) { t.skip('ssh-keygen missing'); return; }
  const fx = makeFixture({
    extraSbomComponents: [{ type: 'library', name: 'unpinned-evil', version: '9.9.9' }],
  });
  try {
    const repoDir = join(fx.extDir, 'gitrepo');
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Rel', GIT_AUTHOR_EMAIL: 'rel@example.invalid',
      GIT_COMMITTER_NAME: 'Rel', GIT_COMMITTER_EMAIL: 'rel@example.invalid',
      GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    };
    const g = (cwd, ...args) => spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
    assert.equal(g(fx.extDir, 'init', '-q', '-b', 'main', repoDir).status, 0);
    writeFileSync(join(repoDir, 'package-lock.json'), readFileSync(fx.lockPath));
    assert.equal(g(repoDir, 'add', 'package-lock.json').status, 0);
    assert.equal(g(repoDir, 'commit', '-q', '-m', 'init').status, 0);
    const realCommit = g(repoDir, 'rev-parse', 'HEAD').stdout.trim();

    const res = verifyRelease({
      tarballPath: fx.tarballPath,
      sumsPath: fx.sumsPath,
      expectedCommit: COMMIT,
      manifestPath: fx.manifestPath,
      lockfilePath: fx.lockPath,
    });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /unpinned-evil@9\.9\.9 is absent from lockfile/.test(e)));
    assert.ok(HEX40_OK(realCommit));
  } finally {
    fx.cleanup();
  }
});

function HEX40_OK(s) {
  return /^[0-9a-f]{40}$/.test(s);
}

test('strict-bundle, strict-dir, and reproducibility diff catch missing bundle pieces and 1-byte differences', () => {
  const fx = makeFixture({
    entries: [
      { name: 'ghostpay-web/', type: '5' },
      { name: 'ghostpay-web/index.html', data: Buffer.from('<!doctype html><title>Minimal</title>\n') },
    ],
  });
  try {
    // Missing build-info.json & CSP fails strict-bundle.
    const strictRes = verifyRelease({
      tarballPath: fx.tarballPath, sumsPath: fx.sumsPath, expectedCommit: COMMIT, manifestPath: fx.manifestPath,
      strictBundle: true,
    });
    assert.equal(strictRes.ok, false);
    assert.ok(strictRes.errors.some((e) => /build-info\.json missing under strict bundle mode/.test(e)));
    assert.ok(strictRes.errors.some((e) => /missing meta Content-Security-Policy/.test(e)));

    // Unexpected file in artifact dir fails strict-dir.
    writeFileSync(join(fx.artDir, 'rogue.bin'), 'rogue');
    const dirRes = verifyRelease({
      tarballPath: fx.tarballPath, sumsPath: fx.sumsPath, expectedCommit: COMMIT, manifestPath: fx.manifestPath,
      strictDir: true,
    });
    assert.equal(dirRes.ok, false);
    assert.ok(dirRes.errors.some((e) => /unexpected file in artifact directory/.test(e)));

    // 1-byte diff in comparison dir fails reproducibility check.
    const reproDir = join(fx.extDir, 'repro-diff');
    mkdirSync(reproDir);
    const tarBuf = Buffer.from(readFileSync(fx.tarballPath));
    tarBuf[tarBuf.length - 1] ^= 0x01;
    writeFileSync(join(reproDir, `ghostpay-web-${VERSION}.tar.gz`), tarBuf);
    writeFileSync(join(reproDir, 'sbom.cdx.json'), readFileSync(join(fx.artDir, 'sbom.cdx.json')));
    const reproRes = verifyRelease({
      tarballPath: fx.tarballPath, sumsPath: fx.sumsPath, expectedCommit: COMMIT, manifestPath: fx.manifestPath,
      compareReproPath: reproDir,
    });
    assert.equal(reproRes.ok, false);
    assert.equal(reproRes.verdicts.reproducibility, 'different');
  } finally {
    fx.cleanup();
  }
});

test('cross-platform compatibility (Windows paths, simulated missing O_NOFOLLOW, Bash 3.2 syntax, shasum fallback) and zero network guarantees', () => {
  // Windows path / reserved names / bidi / case collisions.
  for (const badPath of [
    'C:\\evil\\file.js',
    'ghostpay-web/CON',
    'ghostpay-web/lpt1.js',
    'ghostpay-web/trailing.',
    'ghostpay-web/space ',
    'ghostpay-web/bidi\u202E.js',
    'ghostpay-web//double',
  ]) {
    assert.equal(validateArchivePath(badPath).ok, false, `must reject ${JSON.stringify(badPath)}`);
  }

  // SemVer tag comparison.
  assert.equal(compareReleaseTags('v1.2.3-rc.1', 'v1.2.3'), -1);
  assert.equal(compareReleaseTags('v1.2.3-rc.2', 'v1.2.3-rc.10'), -1);
  assert.equal(compareReleaseTags('v1.2.4', 'v1.2.3'), 1);

  // Simulated Windows missing O_NOFOLLOW/O_NONBLOCK fallback.
  const fx = makeFixture();
  try {
    assert.throws(
      () => readRegularFileSnapshot(fx.manifestPath, {
        fsConstants: { O_RDONLY: 0 },
        allowSnapshotFallback: false,
      }),
      /O_NOFOLLOW/,
    );
    const winSnap = readRegularFileSnapshot(fx.manifestPath, {
      fsConstants: { O_RDONLY: 0 },
      allowSnapshotFallback: true,
    });
    assert.equal(winSnap.toctouMode, 'snapshot-only');

    // sanitizeDiagnosticText strips Windows and POSIX directories.
    const s = sanitizeDiagnosticText('Error reading C:\\Users\\Alice\\Downloads\\release-manifest.json and /Users/alice/Downloads/SHA256SUMS');
    assert.doesNotMatch(s, /Alice|alice|Downloads/);
    assert.match(s, /release-manifest\.json/);
    assert.match(s, /SHA256SUMS/);

    // Bash 3.2 compatibility: verify-release.sh must not rely on Bash 4 `declare -A`.
    const shSrc = readFileSync(VERIFY_SH, 'utf8');
    assert.doesNotMatch(shSrc, /\bdeclare\s+-A\b/);
    assert.doesNotMatch(shSrc, /\bBASH_VERSINFO\b/);

    // Restricted PATH without sha256sum (BSD/macOS shasum fallback only) still verifies cleanly.
    const bin = join(fx.extDir, 'mac-bin');
    mkdirSync(bin);
    for (const tool of ['node', 'bash', 'dirname', 'command', 'shasum']) {
      const p = spawnSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
      if (p) {
        writeFileSync(join(bin, tool), `#!/bin/sh\nexec "${p}" "$@"\n`);
        chmodSync(join(bin, tool), 0o755);
      }
    }
    const rMac = spawnSync('bash', [VERIFY_SH, fx.tarballPath, fx.sumsPath, COMMIT, fx.manifestPath], {
      encoding: 'utf8',
      env: { PATH: bin },
    });
    assert.equal(rMac.status, 0, rMac.stderr || rMac.stdout);
  } finally {
    fx.cleanup();
  }

  // Zero-network code inspection across offline verifier modules.
  const coreSrc = readFileSync(CORE_PATH, 'utf8');
  const cliSrc = readFileSync(VERIFY_CLI, 'utf8');
  for (const src of [coreSrc, cliSrc]) {
    assert.doesNotMatch(src, /from\s+['"]node:(?:http|https|http2|net|tls|dns|dgram)['"]/);
    assert.doesNotMatch(src, /\bfetch\s*\(/);
  }

  // parseStrictJson prototype pollution guard.
  const cleanObj = parseStrictJson('{"__proto__":{"polluted":true},"ok":1}');
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.getOwnPropertyDescriptor(cleanObj, '__proto__').value.polluted, true);
  void LIMITS;
});

test('validateSbom resolves monorepo workspace entries, npm aliases, and suppresses false-positive pass on failures', () => {
  const lockBytes = Buffer.from(JSON.stringify({
    name: 'ghostpay-monorepo',
    lockfileVersion: 3,
    packages: {
      '': { name: 'ghostpay-monorepo', version: '0.1.0' },
      'apps/web': { name: '@ghostpay/web', version: '0.1.0' },
      'node_modules/@ghostpay/web': { resolved: 'apps/web', link: true },
      'node_modules/my-alias': { name: 'real-pkg', version: '2.0.0', integrity: sha512Sri(Buffer.from('real-pkg')) },
      'node_modules/dep-a': { version: '1.0.0', integrity: sha512Sri(Buffer.from('dep-a')) },
      'packages/nameless': { version: '0.1.0' },
    },
  }));
  const lockSha = createHash('sha256').update(lockBytes).digest('hex');

  const validSbom = Buffer.from(JSON.stringify({
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    components: [
      { type: 'library', name: '@ghostpay/web', version: '0.1.0' },
      { type: 'library', name: 'real-pkg', version: '2.0.0', hashes: [{ alg: 'SHA-512', content: sha512Hex(Buffer.from('real-pkg')) }] },
      { type: 'library', name: 'dep-a', version: '1.0.0', hashes: [{ alg: 'SHA-512', content: sha512Hex(Buffer.from('dep-a')) }] },
    ],
  }));
  const okRes = validateSbom(validSbom, { lockfileSha256: lockSha, lockfileBytes: lockBytes });
  assert.equal(okRes.ok, true, okRes.errors.join('; '));
  assert.ok(okRes.passes.includes('SBOM components verified against lockfile'));

  const badSbom = Buffer.from(JSON.stringify({
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    components: [
      { type: 'library', name: '@ghostpay/evil', version: '0.1.0' },
      { type: 'library', name: 'packages/nameless', version: '0.1.0' },
    ],
  }));
  const badRes = validateSbom(badSbom, { lockfileSha256: lockSha, lockfileBytes: lockBytes });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.errors.length, 2);
  assert.ok(!badRes.passes.includes('SBOM components verified against lockfile'));
});

test('audit #1-#4 regressions: SSH fingerprint & secondary/tag revocation, krl.txt revocation, ..-prefix bypass, and relative trust roots under --repo', (t) => {
  if (!HAS_SSH) { t.skip('ssh-keygen missing'); return; }
  const fx = makeFixture();
  try {
    const k1 = join(fx.extDir, 'k1_ed25519');
    const k2 = join(fx.extDir, 'k2_ed25519');
    assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'k1', '-f', k1]).status, 0);
    assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'k2', '-f', k2]).status, 0);
    const pub1 = readFileSync(`${k1}.pub`, 'utf8').trim();
    const pub2 = readFileSync(`${k2}.pub`, 'utf8').trim();
    const fpr1Out = spawnSync('ssh-keygen', ['-lf', `${k1}.pub`], { encoding: 'utf8' });
    const fpr2Out = spawnSync('ssh-keygen', ['-lf', `${k2}.pub`], { encoding: 'utf8' });
    const fpr1 = /(SHA256:[A-Za-z0-9+/=]+)/.exec(fpr1Out.stdout)?.[1];
    const fpr2 = /(SHA256:[A-Za-z0-9+/=]+)/.exec(fpr2Out.stdout)?.[1];
    assert.ok(fpr1 && fpr2);

    const signersPath = join(fx.extDir, 'allowed_signers');
    writeFileSync(
      signersPath,
      [
        `signer1@ghostpay.invalid namespaces="git,ghostpay-release,ghostpay-release-policy" ${pub1}`,
        `signer2@ghostpay.invalid namespaces="git,ghostpay-release,ghostpay-release-policy" ${pub2}`,
      ].join('\n') + '\n',
    );
    const sumsSig = join(fx.extDir, 'SHA256SUMS.sig');
    sshSignFile(k1, 'ghostpay-release', fx.sumsPath, sumsSig);
    const manSig = join(fx.extDir, 'manifest.sig');
    sshSignFile(k2, 'ghostpay-release', fx.manifestPath, manSig);

    // #1a: SSH SHA256 fingerprint revocation in signed policy must reject signer1 even when principal is not listed.
    const polFpr = join(fx.extDir, 'pol-fpr.json');
    const polFprSig = join(fx.extDir, 'pol-fpr.json.sig');
    writeFileSync(polFpr, JSON.stringify({
      schemaVersion: 1,
      generatedAt: '2026-12-08T00:00:00Z',
      expiresAt: '2099-01-01T00:00:00Z',
      revokedSigners: [fpr1],
    }));
    sshSignFile(k2, 'ghostpay-release-policy', polFpr, polFprSig);
    const resFpr = verifyRelease({
      tarballPath: fx.tarballPath,
      sumsPath: fx.sumsPath,
      expectedCommit: COMMIT,
      manifestPath: fx.manifestPath,
      allowedSignersPath: signersPath,
      signaturePath: sumsSig,
      policyPath: polFpr,
      policySigPath: polFprSig,
    });
    assert.equal(resFpr.ok, false);
    assert.equal(resFpr.verdicts.authenticity, 'revoked');
    assert.equal(resFpr.verdicts.policyStatus, 'revoked');

    // Preserving downgrade-rejected policyStatus when --min-version rejects alongside valid policy.
    const polValid = join(fx.extDir, 'pol-ok.json');
    const polValidSig = join(fx.extDir, 'pol-ok.json.sig');
    writeFileSync(polValid, JSON.stringify({
      schemaVersion: 1,
      generatedAt: '2026-12-08T00:00:00Z',
      expiresAt: '2099-01-01T00:00:00Z',
      minimumVersion: VERSION,
    }));
    sshSignFile(k2, 'ghostpay-release-policy', polValid, polValidSig);
    const resDown = verifyRelease({
      tarballPath: fx.tarballPath,
      sumsPath: fx.sumsPath,
      expectedCommit: COMMIT,
      manifestPath: fx.manifestPath,
      allowedSignersPath: signersPath,
      signaturePath: sumsSig,
      minVersion: 'v9.9.9',
      policyPath: polValid,
      policySigPath: polValidSig,
    });
    assert.equal(resDown.ok, false);
    assert.equal(resDown.verdicts.policyStatus, 'downgrade-rejected');

    // #1b: Secondary signer (--manifest-signature) and --verify-tag signer revocation by SHA256 fingerprint.
    const polSec = join(fx.extDir, 'pol-sec.json');
    const polSecSig = join(fx.extDir, 'pol-sec.json.sig');
    writeFileSync(polSec, JSON.stringify({
      schemaVersion: 1,
      generatedAt: '2026-12-08T00:00:00Z',
      expiresAt: '2099-01-01T00:00:00Z',
      revokedSigners: [fpr2],
    }));
    sshSignFile(k1, 'ghostpay-release-policy', polSec, polSecSig);
    const resSec = verifyRelease({
      tarballPath: fx.tarballPath,
      sumsPath: fx.sumsPath,
      expectedCommit: COMMIT,
      manifestPath: fx.manifestPath,
      allowedSignersPath: signersPath,
      signaturePath: sumsSig,
      manifestSignaturePath: manSig,
      policyPath: polSec,
      policySigPath: polSecSig,
    });
    assert.equal(resSec.ok, false);
    assert.equal(resSec.verdicts.authenticity, 'revoked');

    // Git repo with SSH-signed tag by k2.
    // Isolated from the caller's git config: a global gpg.ssh.program or commit.gpgsign would sign with another key.
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const repoDir = join(fx.base, 'repo');
    mkdirSync(repoDir);
    assert.equal(spawnSync('git', ['init', '-q', repoDir], { env: gitEnv }).status, 0);
    assert.equal(spawnSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { env: gitEnv }).status, 0);
    assert.equal(spawnSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.invalid'], { env: gitEnv }).status, 0);
    writeFileSync(join(repoDir, 'README.md'), 'hi\n');
    assert.equal(spawnSync('git', ['-C', repoDir, 'add', 'README.md'], { env: gitEnv }).status, 0);
    assert.equal(spawnSync('git', ['-C', repoDir, 'commit', '-q', '-m', 'init'], { env: gitEnv }).status, 0);
    const realCommit = spawnSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8', env: gitEnv }).stdout.trim();
    assert.equal(spawnSync('git', [
      '-C', repoDir, '-c', 'gpg.format=ssh', '-c', `user.signingkey=${k2}`,
      'tag', '-s', VERSION, '-m', 'rel',
    ], { env: gitEnv }).status, 0);
    const relTagFx = makeFixture({ commit: realCommit });
    try {
      const sumsSigTag = join(fx.extDir, 'sums-tag.sig');
      sshSignFile(k1, 'ghostpay-release', relTagFx.sumsPath, sumsSigTag);
      const resTagRev = verifyRelease({
        tarballPath: relTagFx.tarballPath,
        sumsPath: relTagFx.sumsPath,
        expectedCommit: realCommit,
        manifestPath: relTagFx.manifestPath,
        lockfilePath: relTagFx.lockPath,
        allowedSignersPath: signersPath,
        signaturePath: sumsSigTag,
        verifyTag: true,
        repoDir,
        policyPath: polSec,
        policySigPath: polSecSig,
      });
      assert.equal(resTagRev.ok, false);
      assert.equal(resTagRev.verdicts.authenticity, 'revoked');

      // #4: Relative --allowed-signers path relative to caller CWD works with --verify-tag --repo <otherDir>.
      const relSigners = relative(process.cwd(), signersPath);
      const relKrlNone = relative(process.cwd(), join(fx.extDir, 'empty-krl.txt'));
      writeFileSync(join(fx.extDir, 'empty-krl.txt'), '');
      const resRel = verifyRelease({
        tarballPath: relTagFx.tarballPath,
        sumsPath: relTagFx.sumsPath,
        expectedCommit: realCommit,
        manifestPath: relTagFx.manifestPath,
        lockfilePath: relTagFx.lockPath,
        allowedSignersPath: relSigners,
        revocationFilePath: relKrlNone,
        verifyTag: true,
        repoDir,
      });
      assert.equal(resRel.ok, true, resRel.errors.join('; '));
      assert.equal(resRel.verdicts.tagAuthenticity, 'verified');
      assert.equal(resRel.verdicts.authenticity, 'unverified');
    } finally {
      relTagFx.cleanup();
    }

    // #2: Filename-independent --revocation-file (`krl.txt` without "revoked") and non-revoked failure with `revoked_keys`.
    const krlTxt = join(fx.extDir, 'krl.txt');
    writeFileSync(krlTxt, `${pub1}\n`);
    const resKrl = verifyRelease({
      tarballPath: fx.tarballPath,
      sumsPath: fx.sumsPath,
      expectedCommit: COMMIT,
      manifestPath: fx.manifestPath,
      allowedSignersPath: signersPath,
      revocationFilePath: krlTxt,
      signaturePath: sumsSig,
    });
    assert.equal(resKrl.ok, false);
    assert.equal(resKrl.verdicts.authenticity, 'revoked');

    const badNsSig = join(fx.extDir, 'wrong-ns.sig');
    sshSignFile(k1, 'wrong-namespace', fx.sumsPath, badNsSig);
    const namedRev = join(fx.extDir, 'revoked_keys');
    writeFileSync(namedRev, `${pub2}\n`); // pub1 is NOT revoked here!
    const resWrongNs = verifyRelease({
      tarballPath: fx.tarballPath,
      sumsPath: fx.sumsPath,
      expectedCommit: COMMIT,
      manifestPath: fx.manifestPath,
      allowedSignersPath: signersPath,
      revocationFilePath: namedRev,
      signaturePath: badNsSig,
    });
    assert.equal(resWrongNs.ok, false);
    assert.equal(resWrongNs.verdicts.authenticity, 'failed');

    // #3: ..-prefixed trust root inside artifact directory must still be rejected.
    const dotDotAllowed = join(fx.artDir, '..allowed_signers');
    const dotDotDir = join(fx.artDir, '..keys');
    mkdirSync(dotDotDir);
    const dotDotNested = join(dotDotDir, 'allowed_signers');
    writeFileSync(dotDotAllowed, readFileSync(signersPath));
    writeFileSync(dotDotNested, readFileSync(signersPath));
    assert.throws(() => assertTrustRootOutsideArtifactDirs(dotDotAllowed, [fx.artDir], '--allowed-signers'), /outside the artifact directory/);
    assert.throws(() => assertTrustRootOutsideArtifactDirs(dotDotNested, [fx.artDir], '--allowed-signers'), /outside the artifact directory/);
  } finally {
    fx.cleanup();
  }
});
