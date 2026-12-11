// Security audit regression tests for release verification, tag verification, manifest generation,
// SBOM normalization, and composite release-verify action.
// All fixtures are synthetic and created in temporary directories.
// Run: node --test scripts/tests/release-integrity-security.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const VERIFY_RELEASE = join(repo, 'scripts', 'verify-release.sh');
const VERIFY_TAG = join(repo, 'scripts', 'verify-tag.sh');
const GEN_MANIFEST = join(repo, 'scripts', 'gen-release-manifest.mjs');
const NORM_SBOM = join(repo, 'scripts', 'normalize-sbom.mjs');
const ACTION_VERIFY = join(repo, '.github', 'actions', 'release-verify', 'verify.sh');

const COMMIT = 'a'.repeat(40);
const VERSION = 'v1.2.3';
const EPOCH = 1700000000;

const HAS_SSH = spawnSync('ssh-keygen', ['-?'], { stdio: 'ignore' }).error === undefined;
const HAS_GPG = spawnSync('gpg', ['--version'], { stdio: 'ignore' }).status === 0;
const HAS_PYTHON = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function tarEntry({ name, type = '0', data = Buffer.alloc(0), linkname = '', mode }) {
  const h = Buffer.alloc(512, 0);
  const put = (str, off, len) => h.write(str, off, Math.min(Buffer.byteLength(str), len), 'utf8');
  const oct = (n, len) => `${n.toString(8).padStart(len - 1, '0')}\0`;
  const effectiveMode = mode ?? (type === '5' ? 0o755 : 0o644);
  put(name, 0, 100);
  put(oct(effectiveMode, 8), 100, 8);
  put(oct(0, 8), 108, 8);
  put(oct(0, 8), 116, 8);
  put(oct(type === '0' ? data.length : 0, 12), 124, 12);
  put(oct(EPOCH, 12), 136, 12);
  h.fill(0x20, 148, 156);
  put(type, 156, 1);
  put(linkname, 157, 100);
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

const GOOD_ENTRIES = [
  { name: 'ghostpay-web/', type: '5' },
  { name: 'ghostpay-web/assets/', type: '5' },
  { name: 'ghostpay-web/assets/app.js', data: Buffer.from('console.log("ghostpay");\n') },
  { name: 'ghostpay-web/index.html', data: Buffer.from('<!doctype html><title>GhostPay</title><script type="module" src="./assets/app.js"></script>\n') },
];

function writeSums(dir, files) {
  writeFileSync(join(dir, 'SHA256SUMS'), files.map((f) => `${sha256(readFileSync(join(dir, f)))}  ${f}\n`).join(''));
}

function makeBaseRelease(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gp-sec-'));
  const version = opts.version ?? VERSION;
  const tarball = opts.tarball ?? `ghostpay-web-${version}.tar.gz`;
  writeFileSync(join(dir, tarball), opts.rawTarball ?? makeTarGz(opts.entries ?? GOOD_ENTRIES));
  const lockSha = sha256(readFileSync(join(repo, 'package-lock.json')));
  const sbomHash = sha256(Buffer.from(`ghostpay-sbom:${lockSha}`));
  const serial = `urn:uuid:${sbomHash.slice(0, 8)}-${sbomHash.slice(8, 12)}-4${sbomHash.slice(13, 16)}-8${sbomHash.slice(17, 20)}-${sbomHash.slice(20, 32)}`;
  const sbomObj = opts.sbom ?? {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber: serial,
    metadata: { timestamp: new Date(EPOCH * 1000).toISOString() },
    components: [],
  };
  writeFileSync(join(dir, 'sbom.cdx.json'), typeof sbomObj === 'string' ? sbomObj : `${JSON.stringify(sbomObj, null, 2)}\n`);
  const r = spawnSync(process.execPath, [
    GEN_MANIFEST,
    '--out-dir', dir,
    '--tarball', tarball,
    '--version', version,
    '--commit', COMMIT,
    '--source-date-epoch', String(EPOCH),
    '--lockfile', join(repo, 'package-lock.json'),
    '--sbom', 'sbom.cdx.json',
    '--tree-clean', '1',
    '--tag-commit', COMMIT,
  ], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  writeFileSync(join(dir, 'release-manifest.json'), r.stdout);
  if (opts.rawManifest !== undefined) {
    writeFileSync(join(dir, 'release-manifest.json'), opts.rawManifest);
  } else if (opts.mutateManifest) {
    const mutated = opts.mutateManifest(JSON.parse(r.stdout));
    writeFileSync(join(dir, 'release-manifest.json'), `${JSON.stringify(mutated, null, 2)}\n`);
  }
  const sumsFiles = opts.sums ?? [tarball, 'sbom.cdx.json', 'release-manifest.json'];
  writeSums(dir, sumsFiles);
  return { dir, tarball, sumsFiles };
}

function withRelease(opts, fn) {
  const rel = makeBaseRelease(opts);
  try {
    fn(rel);
  } finally {
    rmSync(rel.dir, { recursive: true, force: true });
  }
}

function runVerify(rel, extraArgs = [], env = {}) {
  const args = [
    VERIFY_RELEASE,
    ...extraArgs,
    join(rel.dir, rel.tarball),
    join(rel.dir, 'SHA256SUMS'),
    COMMIT,
    join(rel.dir, 'release-manifest.json'),
  ];
  const r = spawnSync('bash', args, { encoding: 'utf8', env: { ...process.env, ...env } });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

function assertRejected(res, context) {
  const out = res.out ?? `${res.stdout ?? ''}${res.stderr ?? ''}`;
  assert.notEqual(res.status, 0, `Expected failure for ${context}, got exit 0:\n${out}`);
}

const workRoot = mkdtempSync(join(tmpdir(), 'gp-sec-suite-'));
after(() => {
  rmSync(workRoot, { recursive: true, force: true });
});

test('1. duplicate JSON keys in release-manifest.json are rejected by both node and python3 readers', async (t) => {
  await t.test('node reader rejects duplicate JSON key', () => {
    withRelease({}, (rel) => {
      const manifestPath = join(rel.dir, 'release-manifest.json');
      const dupRaw = readFileSync(manifestPath, 'utf8').replace('{\n', '{\n  "channel": "development",\n');
      writeFileSync(manifestPath, dupRaw);
      writeSums(rel.dir, [rel.tarball, 'sbom.cdx.json', 'release-manifest.json']);
      assertRejected(runVerify(rel, [], { GP_VERIFY_JSON: 'node' }), 'duplicate JSON key (node)');
    });
  });
  await t.test('python3 reader rejects duplicate JSON key', (st) => {
    if (!HAS_PYTHON) { st.skip('python3 not installed'); return; }
    withRelease({}, (rel) => {
      const manifestPath = join(rel.dir, 'release-manifest.json');
      const dupRaw = readFileSync(manifestPath, 'utf8').replace('{\n', '{\n  "channel": "development",\n');
      writeFileSync(manifestPath, dupRaw);
      writeSums(rel.dir, [rel.tarball, 'sbom.cdx.json', 'release-manifest.json']);
      assertRejected(runVerify(rel, [], { GP_VERIFY_JSON: 'python3' }), 'duplicate JSON key (python3)');
    });
  });
});

test('2. type coercion in release-manifest.json is rejected', async (t) => {
  const mutations = [
    ['string schemaVersion', (m) => ({ ...m, schemaVersion: '1' })],
    ['array schemaVersion', (m) => ({ ...m, schemaVersion: [1] })],
    ['array channel', (m) => ({ ...m, channel: ['release'] })],
    ['array commit', (m) => ({ ...m, commit: [COMMIT] })],
    ['string artifact bytes', (m) => ({ ...m, artifacts: m.artifacts.map((a) => ({ ...a, bytes: String(a.bytes) })) })],
  ];
  for (const [label, mutateManifest] of mutations) {
    await t.test(`node rejects ${label}`, () => {
      withRelease({ mutateManifest }, (rel) => {
        assertRejected(runVerify(rel, [], { GP_VERIFY_JSON: 'node' }), `${label} (node)`);
      });
    });
    await t.test(`python3 rejects ${label}`, (st) => {
      if (!HAS_PYTHON) { st.skip('python3 not installed'); return; }
      withRelease({ mutateManifest }, (rel) => {
        assertRejected(runVerify(rel, [], { GP_VERIFY_JSON: 'python3' }), `${label} (python3)`);
      });
    });
  }
});

test('3. contradictory manifest release metadata (channel=release with dirty sourceTree or channelReasons) is rejected', () => {
  withRelease({
    mutateManifest: (m) => ({
      ...m,
      sourceTree: { clean: false, tagCommit: null },
      channelReasons: ['source tree was dirty'],
    }),
  }, (rel) => {
    assertRejected(runVerify(rel), 'contradictory sourceTree/channelReasons');
  });
});

test('4. unauthorized extra artifact kind in manifest and SHA256SUMS is rejected', () => {
  withRelease({}, (rel) => {
    const extraPath = join(rel.dir, 'backdoor.txt');
    const extraBuf = Buffer.from('unexpected payload\n');
    writeFileSync(extraPath, extraBuf);
    const p = join(rel.dir, 'release-manifest.json');
    const m = JSON.parse(readFileSync(p, 'utf8'));
    m.artifacts.push({ name: 'backdoor.txt', kind: 'backdoor', sha256: sha256(extraBuf), bytes: extraBuf.length });
    writeFileSync(p, `${JSON.stringify(m, null, 2)}\n`);
    writeSums(rel.dir, [rel.tarball, 'sbom.cdx.json', 'release-manifest.json', 'backdoor.txt']);
    assertRejected(runVerify(rel), 'extra artifact kind');
  });
});

test('5. corrupt, non-CycloneDX, or metadata-mismatched SBOM is rejected', async (t) => {
  await t.test('corrupt SBOM JSON', () => {
    withRelease({ sbom: '{not valid json' }, (rel) => {
      assertRejected(runVerify(rel), 'corrupt SBOM JSON');
    });
  });
  await t.test('non-CycloneDX SBOM', () => {
    withRelease({ sbom: { bomFormat: 'SPDX', specVersion: '2.3', components: [] } }, (rel) => {
      assertRejected(runVerify(rel), 'non-CycloneDX SBOM');
    });
  });
  await t.test('mismatched SBOM serialNumber/timestamp', () => {
    withRelease({
      sbom: {
        bomFormat: 'CycloneDX',
        specVersion: '1.5',
        serialNumber: 'urn:uuid:00000000-0000-4000-8000-000000000000',
        metadata: { timestamp: '2020-01-01T00:00:00.000Z' },
        components: [],
      },
    }, (rel) => {
      assertRejected(runVerify(rel), 'mismatched SBOM serialNumber/timestamp');
    });
  });
});

test('6. archive attacks are rejected', async (t) => {
  const zeroPayload = Buffer.alloc(20 * 1024 * 1024, 0);
  const archiveCases = [
    ['duplicate entry', [...GOOD_ENTRIES, { name: 'ghostpay-web/index.html', data: Buffer.from('override\n') }]],
    ['case-insensitive collision', [...GOOD_ENTRIES, { name: 'ghostpay-web/Index.html', data: Buffer.from('collide\n') }]],
    ['backslash traversal', [...GOOD_ENTRIES, { name: 'ghostpay-web/..\\evil.js', data: Buffer.from('x') }]],
    ['colon or Windows drive/ADS segment (fuzz #398)', [...GOOD_ENTRIES, { name: 'ghostpay-web/C:/file.js', data: Buffer.from('x') }]],
    ['setuid mode', [...GOOD_ENTRIES, { name: 'ghostpay-web/suid.js', data: Buffer.from('x'), mode: 0o4755 }]],
    ['sourceMappingURL in JS', [
      GOOD_ENTRIES[0], GOOD_ENTRIES[1],
      { name: 'ghostpay-web/assets/app.js', data: Buffer.from('console.log(1);\n//# sourceMappingURL=app.js.map\n') },
      GOOD_ENTRIES[3],
    ]],
    ['inline script in HTML', [
      GOOD_ENTRIES[0], GOOD_ENTRIES[1], GOOD_ENTRIES[2],
      { name: 'ghostpay-web/index.html', data: Buffer.from('<!doctype html><script>alert(1)</script>\n') },
    ]],
    ['inline event handler in HTML', [
      GOOD_ENTRIES[0], GOOD_ENTRIES[1], GOOD_ENTRIES[2],
      { name: 'ghostpay-web/index.html', data: Buffer.from('<!doctype html><body onload="alert(1)"></body>\n') },
    ]],
    ['broken local script reference in HTML', [
      GOOD_ENTRIES[0], GOOD_ENTRIES[1], GOOD_ENTRIES[2],
      { name: 'ghostpay-web/index.html', data: Buffer.from('<!doctype html><script src="./assets/missing.js"></script>\n') },
    ]],
    ['anvil dev private key leaked in bundle', [
      GOOD_ENTRIES[0], GOOD_ENTRIES[1],
      { name: 'ghostpay-web/assets/app.js', data: Buffer.from('const k = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";\n') },
      GOOD_ENTRIES[3],
    ]],
    ['mismatched build-info.json commit', [
      ...GOOD_ENTRIES,
      { name: 'ghostpay-web/build-info.json', data: Buffer.from(JSON.stringify({ app: 'ghostpay-web', commit: 'b'.repeat(40) })) },
    ]],
    ['high compression-ratio decompression bomb (>500:1 over threshold)', [
      ...GOOD_ENTRIES,
      { name: 'ghostpay-web/assets/zero.bin', data: zeroPayload },
    ]],
  ];

  for (const [label, entries] of archiveCases) {
    await t.test(label, () => {
      withRelease({ entries }, (rel) => {
        assertRejected(runVerify(rel), label);
      });
    });
  }
});

test('7. symlinked input files (tarball, SHA256SUMS, release-manifest.json, sbom.cdx.json) are rejected', async (t) => {
  for (const targetName of ['tarball', 'SHA256SUMS', 'release-manifest.json', 'sbom.cdx.json']) {
    await t.test(`symlinked ${targetName}`, () => {
      withRelease({}, (rel) => {
        const actualName = targetName === 'tarball' ? rel.tarball : targetName;
        const origPath = join(rel.dir, actualName);
        const hiddenPath = join(rel.dir, `.real-${actualName}`);
        writeFileSync(hiddenPath, readFileSync(origPath));
        rmSync(origPath);
        symlinkSync(hiddenPath, origPath);
        assertRejected(runVerify(rel), `symlinked ${targetName}`);
      });
    });
  }
});

test('8. verify-tag.sh security hardening', async (t) => {
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  };
  const rdir = mkdtempSync(join(workRoot, 'tagrepo-'));
  const g = (...args) => spawnSync('git', args, { cwd: rdir, env: gitEnv, encoding: 'utf8' });
  assert.equal(g('init', '-q', '-b', 'main').status, 0);
  writeFileSync(join(rdir, 'f.txt'), 'v1\n');
  assert.equal(g('add', 'f.txt').status, 0);
  assert.equal(g('commit', '-q', '-m', 'c1').status, 0);
  const c1 = g('rev-parse', 'HEAD').stdout.trim();
  writeFileSync(join(rdir, 'f.txt'), 'v2\n');
  assert.equal(g('commit', '-q', '-am', 'c2').status, 0);
  const c2 = g('rev-parse', 'HEAD').stdout.trim();

  assert.equal(g('checkout', '-q', '-b', 'side', c1).status, 0);
  writeFileSync(join(rdir, 'side.txt'), 'side\n');
  assert.equal(g('add', 'side.txt').status, 0);
  assert.equal(g('commit', '-q', '-m', 'side').status, 0);
  const side = g('rev-parse', 'HEAD').stdout.trim();
  assert.equal(g('checkout', '-q', 'main').status, 0);

  let pubLine = '';
  const keyPath = join(rdir, 'id_test');
  const goodSigners = join(rdir, 'good_signers');
  if (HAS_SSH) {
    assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 't', '-f', keyPath]).status, 0);
    pubLine = readFileSync(`${keyPath}.pub`, 'utf8').trim();
    assert.equal(
      g('-c', 'gpg.format=ssh', '-c', `user.signingkey=${keyPath}`, 'tag', '-s', 'v1.0.0', '-m', 'v1.0.0', side).status,
      0,
    );
    writeFileSync(goodSigners, `rel@example.invalid namespaces="git" ${pubLine}\n`);
  }

  await t.test('rejects allowed_signers missing namespaces="git"', (st) => {
    if (!HAS_SSH) { st.skip('ssh-keygen missing'); return; }
    const noNs = join(rdir, 'no_ns_signers');
    writeFileSync(noNs, `rel@example.invalid ${pubLine}\n`);
    assertRejected(spawnSync(VERIFY_TAG, ['--allowed-signers', noNs, 'v1.0.0', side], { cwd: rdir, env: gitEnv, encoding: 'utf8' }), 'missing namespaces="git"');
  });

  await t.test('rejects wildcard principal in allowed_signers', (st) => {
    if (!HAS_SSH) { st.skip('ssh-keygen missing'); return; }
    const wildSigners = join(rdir, 'wild_signers');
    writeFileSync(wildSigners, `* namespaces="git" ${pubLine}\n`);
    assertRejected(spawnSync(VERIFY_TAG, ['--allowed-signers', wildSigners, 'v1.0.0', side], { cwd: rdir, env: gitEnv, encoding: 'utf8' }), 'wildcard principal');
  });

  await t.test('rejects symlinked allowed_signers trust root', (st) => {
    if (!HAS_SSH) { st.skip('ssh-keygen missing'); return; }
    const symSigners = join(rdir, 'sym_signers');
    symlinkSync(goodSigners, symSigners);
    assertRejected(spawnSync(VERIFY_TAG, ['--allowed-signers', symSigners, 'v1.0.0', side], { cwd: rdir, env: gitEnv, encoding: 'utf8' }), 'symlinked allowed_signers');
  });

  await t.test('rejects option injection on --ancestor-of', (st) => {
    if (!HAS_SSH) { st.skip('ssh-keygen missing'); return; }
    assertRejected(spawnSync(VERIFY_TAG, ['--allowed-signers', goodSigners, '--ancestor-of', '--all', 'v1.0.0', side], { cwd: rdir, env: gitEnv, encoding: 'utf8' }), '--ancestor-of option injection');
  });

  await t.test('ignores git replace refs during tag and ancestry verification', (st) => {
    if (!HAS_SSH) { st.skip('ssh-keygen missing'); return; }
    assert.equal(g('checkout', '-q', '-b', 'fake-merge', c2).status, 0);
    assert.equal(g('merge', '--no-ff', '-q', '-m', 'fake', side).status, 0);
    const fakeMerge = g('rev-parse', 'HEAD').stdout.trim();
    assert.equal(g('checkout', '-q', 'main').status, 0);
    assert.equal(g('replace', c2, fakeMerge).status, 0);
    try {
      assertRejected(spawnSync(VERIFY_TAG, ['--allowed-signers', goodSigners, '--ancestor-of', 'refs/heads/main', 'v1.0.0', side], { cwd: rdir, env: gitEnv, encoding: 'utf8' }), 'git replace spoofing');
    } finally {
      g('replace', '-d', c2);
    }
  });

  await t.test('blocks TMPDIR command injection via trap in PGP verification', (st) => {
    if (!HAS_GPG) { st.skip('gpg missing'); return; }
    const gpgHome = join(rdir, 'gpghome');
    mkdirSync(gpgHome, { mode: 0o700 });
    const gEnv = { ...gitEnv, GNUPGHOME: gpgHome };
    assert.equal(
      spawnSync('gpg', ['--batch', '--quiet', '--passphrase', '', '--quick-gen-key', 'PGP Test <p@example.invalid>', 'ed25519', 'sign', 'never'], { env: gEnv }).status,
      0,
    );
    const fpr = spawnSync('gpg', ['--batch', '--with-colons', '--fingerprint'], { env: gEnv, encoding: 'utf8' })
      .stdout.split('\n').find((l) => l.startsWith('fpr:')).split(':')[9];
    const pgpAsc = join(rdir, 'pgp-keys.asc');
    writeFileSync(pgpAsc, spawnSync('gpg', ['--batch', '--armor', '--export', fpr], { env: gEnv, encoding: 'utf8' }).stdout);
    assert.equal(
      spawnSync('git', ['-c', 'gpg.format=openpgp', '-c', 'gpg.program=gpg', '-c', `user.signingkey=${fpr}`, 'tag', '-s', 'v2.0.0', '-m', 'pgp', c2], { cwd: rdir, env: gEnv }).status,
      0,
    );
    const shortDir = mkdtempSync(join(tmpdir(), 'gp8-'));
    const marker = join(shortDir, 'm');
    const evilTmpParent = join(shortDir, `x'$(touch ${marker})'y`);
    mkdirSync(evilTmpParent, { recursive: true });
    const emptySigners = join(rdir, 'empty_signers');
    writeFileSync(emptySigners, '# empty\n');
    try {
      const rPgp = spawnSync(VERIFY_TAG, ['--allowed-signers', emptySigners, '--pgp-keys', pgpAsc, 'v2.0.0', c2], {
        cwd: rdir,
        env: { ...gitEnv, TMPDIR: evilTmpParent },
        encoding: 'utf8',
      });
      assert.equal(existsSync(marker), false, 'TMPDIR metacharacters executed shell commands via trap');
      assert.equal(rPgp.status, 0, `PGP verification should succeed safely with metacharacters in TMPDIR:\n${rPgp.stdout}${rPgp.stderr}`);
    } finally {
      spawnSync('gpgconf', ['--kill', 'gpg-agent'], { env: gEnv });
      rmSync(shortDir, { recursive: true, force: true });
    }
  });
});

test('9. gen-release-manifest.mjs rejects path traversal tarball names and out-of-range epochs cleanly', async (t) => {
  const dir = mkdtempSync(join(workRoot, 'genm-'));
  writeFileSync(join(dir, 'lock.json'), '{}');
  writeFileSync(join(dir, 'sbom.cdx.json'), '{}');
  writeFileSync(join(dir, 'evil.tar.gz'), 'x');

  await t.test('rejects traversal in --tarball', () => {
    const rTrav = spawnSync(process.execPath, [
      GEN_MANIFEST,
      '--out-dir', dir,
      '--tarball', '../genm-' + dir.split('genm-')[1] + '/evil.tar.gz',
      '--version', 'v1.2.3',
      '--commit', COMMIT,
      '--source-date-epoch', String(EPOCH),
      '--lockfile', join(dir, 'lock.json'),
      '--sbom', 'sbom.cdx.json',
    ], { encoding: 'utf8' });
    assertRejected(rTrav, 'traversal in --tarball');
  });

  await t.test('rejects out-of-range --source-date-epoch without RangeError', () => {
    const rEpoch = spawnSync(process.execPath, [
      GEN_MANIFEST,
      '--out-dir', dir,
      '--tarball', 'evil.tar.gz',
      '--version', 'v1.2.3',
      '--commit', COMMIT,
      '--source-date-epoch', '999999999999999999',
      '--lockfile', join(dir, 'lock.json'),
      '--sbom', 'sbom.cdx.json',
    ], { encoding: 'utf8' });
    assertRejected(rEpoch, 'huge --source-date-epoch');
    assert.doesNotMatch(rEpoch.stderr, /RangeError/);
  });
});

test('10. normalize-sbom.mjs rejects duplicate keys, non-object/non-CycloneDX JSON, huge epochs, and local file: URLs', async (t) => {
  const dir = mkdtempSync(join(workRoot, 'sbom-'));
  const lockSha = 'a'.repeat(64);
  const f = join(dir, 's.json');

  await t.test('rejects duplicate JSON key', () => {
    writeFileSync(f, '{"bomFormat":"CycloneDX","bomFormat":"SPDX","specVersion":"1.5","components":[]}');
    assertRejected(spawnSync(process.execPath, [NORM_SBOM, f, lockSha, String(EPOCH)], { encoding: 'utf8' }), 'duplicate JSON key');
  });

  await t.test('rejects array JSON', () => {
    writeFileSync(f, '[]');
    assertRejected(spawnSync(process.execPath, [NORM_SBOM, f, lockSha, String(EPOCH)], { encoding: 'utf8' }), 'array JSON');
  });

  await t.test('rejects non-CycloneDX bomFormat', () => {
    writeFileSync(f, JSON.stringify({ bomFormat: 'SPDX', components: [] }));
    assertRejected(spawnSync(process.execPath, [NORM_SBOM, f, lockSha, String(EPOCH)], { encoding: 'utf8' }), 'non-CycloneDX bomFormat');
  });

  await t.test('rejects huge epoch without RangeError', () => {
    writeFileSync(f, JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.5', components: [] }));
    const rHuge = spawnSync(process.execPath, [NORM_SBOM, f, lockSha, '999999999999999999'], { encoding: 'utf8' });
    assertRejected(rHuge, 'huge epoch');
    assert.doesNotMatch(rHuge.stderr, /RangeError/);
  });

  await t.test('rejects local file: distribution URL', () => {
    writeFileSync(f, JSON.stringify({
      bomFormat: 'CycloneDX',
      specVersion: '1.5',
      components: [{
        name: 'secret-pkg',
        version: '1.0.0',
        externalReferences: [{ type: 'distribution', url: 'file:///home/leak/vendor/secret.tgz' }],
      }],
    }));
    assertRejected(spawnSync(process.execPath, [NORM_SBOM, f, lockSha, String(EPOCH)], { encoding: 'utf8' }), 'local file: URL');
  });
});

test('11. .github/actions/release-verify/verify.sh rejects development channel manifests and unsafe archives', async (t) => {
  await t.test('rejects development channel manifest', () => {
    withRelease({}, (rel) => {
      const p = join(rel.dir, 'release-manifest.json');
      const m = JSON.parse(readFileSync(p, 'utf8'));
      m.channel = 'development';
      writeFileSync(p, `${JSON.stringify(m, null, 2)}\n`);
      writeSums(rel.dir, [rel.tarball, 'sbom.cdx.json', 'release-manifest.json']);
      const r = spawnSync('bash', [ACTION_VERIFY], {
        encoding: 'utf8',
        env: { ...process.env, GP_DIR: rel.dir, GP_SUMS: 'SHA256SUMS', GP_MANIFEST: 'release-manifest.json', GP_COMMIT: COMMIT },
      });
      assertRejected(r, 'action verify.sh development channel');
    });
  });

  await t.test('rejects unsafe tarball with traversal', () => {
    withRelease({ entries: [...GOOD_ENTRIES, { name: 'ghostpay-web/../evil.js', data: Buffer.from('x') }] }, (rel) => {
      const r = spawnSync('bash', [ACTION_VERIFY], {
        encoding: 'utf8',
        env: { ...process.env, GP_DIR: rel.dir, GP_SUMS: 'SHA256SUMS', GP_MANIFEST: 'release-manifest.json', GP_COMMIT: COMMIT },
      });
      assertRejected(r, 'action verify.sh unsafe tarball');
    });
  });
});

test('12. HTML attribute tokenization, UTF-8 decoding, and Python/Action verifier parity', async (t) => {
  const htmlCases = [
    ['svg slash onload', '<svg/onload=alert(1)>'],
    ['script slash src external', '<script/src="https://evil.invalid/x.js"></script>'],
    ['img shadowed alt src', '<img alt=" src=./assets/app.js" src="https://evil.invalid/t.png">'],
    ['anchor shadowed title href javascript', '<a title=" href=index.html" href="javascript:alert(1)">go</a>'],
  ];

  for (const [label, snippet] of htmlCases) {
    await t.test(`rejects ${label} across Node, Python fallback, and action verify.sh`, () => {
      const entries = [
        { name: 'ghostpay-web/', type: '5' },
        { name: 'ghostpay-web/assets/', type: '5' },
        { name: 'ghostpay-web/assets/app.js', data: Buffer.from('console.log("ok");\n') },
        { name: 'ghostpay-web/index.html', data: Buffer.from(`<!doctype html><title>G</title>${snippet}`) },
      ];
      withRelease({ entries }, (rel) => {
        assertRejected(runVerify(rel), `node ${label}`);
        if (HAS_PYTHON) {
          assertRejected(runVerify(rel, [], { GP_VERIFY_JSON: 'python3' }), `python ${label}`);
          const rAct = spawnSync('bash', [ACTION_VERIFY], {
            encoding: 'utf8',
            env: { ...process.env, GP_DIR: rel.dir, GP_SUMS: 'SHA256SUMS', GP_MANIFEST: 'release-manifest.json', GP_COMMIT: COMMIT },
          });
          assertRejected(rAct, `action ${label}`);
        }
      });
    });
  }

  await t.test('rejects invalid UTF-8 in JS and HTML assets in Node, Python fallback, and action verify.sh', () => {
    for (const [badFile, badBuf] of [
      ['ghostpay-web/assets/app.js', Buffer.from([0x2f, 0x2a, 0xff, 0xfe, 0x2a, 0x2f])],
      ['ghostpay-web/index.html', Buffer.from([0x3c, 0x68, 0x31, 0x3e, 0xff, 0x3c, 0x2f, 0x68, 0x31, 0x3e])],
    ]) {
      const entries = GOOD_ENTRIES.map((e) => (e.name === badFile ? { ...e, data: badBuf } : e));
      withRelease({ entries }, (rel) => {
        assertRejected(runVerify(rel), `node invalid utf8 ${badFile}`);
        if (HAS_PYTHON) {
          assertRejected(runVerify(rel, [], { GP_VERIFY_JSON: 'python3' }), `python invalid utf8 ${badFile}`);
          const rAct = spawnSync('bash', [ACTION_VERIFY], {
            encoding: 'utf8',
            env: { ...process.env, GP_DIR: rel.dir, GP_SUMS: 'SHA256SUMS', GP_MANIFEST: 'release-manifest.json', GP_COMMIT: COMMIT },
          });
          assertRejected(rAct, `action invalid utf8 ${badFile}`);
        }
      });
    }
  });

  if (HAS_PYTHON) {
    await t.test('Python fallback and action verify.sh reject CONTTYPE (type 7), trailing tar garbage, forbidden names, no-space sourceMappingURL, leaked anvil key, mismatched build-info, and duplicate SBOM bom-ref', () => {
      // 1. CONTTYPE '7'
      withRelease({ entries: [...GOOD_ENTRIES, { name: 'ghostpay-web/contig.bin', type: '7', data: Buffer.from('x') }] }, (rel) => {
        assertRejected(runVerify(rel, [], { GP_VERIFY_JSON: 'python3' }), 'python CONTTYPE');
        assertRejected(spawnSync('bash', [ACTION_VERIFY], {
          encoding: 'utf8',
          env: { ...process.env, GP_DIR: rel.dir, GP_SUMS: 'SHA256SUMS', GP_MANIFEST: 'release-manifest.json', GP_COMMIT: COMMIT },
        }), 'action CONTTYPE');
      });

      // 2. Truncated tar EOF / non-zero garbage after single EOF zero block
      const rawBlocks = Buffer.concat([
        ...GOOD_ENTRIES.map(tarEntry),
        Buffer.alloc(512, 0),
        tarEntry({ name: 'ghostpay-web/hidden.js', data: Buffer.from('evil') }),
      ]);
      withRelease({ rawTarball: gzipSync(rawBlocks) }, (rel) => {
        assertRejected(runVerify(rel, [], { GP_VERIFY_JSON: 'python3' }), 'python trailing tar garbage');
        assertRejected(spawnSync('bash', [ACTION_VERIFY], {
          encoding: 'utf8',
          env: { ...process.env, GP_DIR: rel.dir, GP_SUMS: 'SHA256SUMS', GP_MANIFEST: 'release-manifest.json', GP_COMMIT: COMMIT },
        }), 'action trailing tar garbage');
      });

      // 3. Forbidden bundle file & no-space sourceMappingURL
      withRelease({
        entries: [
          ...GOOD_ENTRIES.slice(0, -2),
          { name: 'ghostpay-web/assets/app.js', data: Buffer.from('console.log(1);\n//#sourceMappingURL=app.js.map\n') },
          GOOD_ENTRIES[3],
          { name: 'ghostpay-web/.ds_store', data: Buffer.from('junk') },
        ],
      }, (rel) => {
        assertRejected(runVerify(rel, [], { GP_VERIFY_JSON: 'python3' }), 'python forbidden/.ds_store + no-space sourceMappingURL');
        assertRejected(spawnSync('bash', [ACTION_VERIFY], {
          encoding: 'utf8',
          env: { ...process.env, GP_DIR: rel.dir, GP_SUMS: 'SHA256SUMS', GP_MANIFEST: 'release-manifest.json', GP_COMMIT: COMMIT },
        }), 'action forbidden/.ds_store + no-space sourceMappingURL');
      });

      // 4. Leaked anvil key & mismatched build-info.json commit in action verify.sh
      const anvilEntries = [
        ...GOOD_ENTRIES.slice(0, -1),
        GOOD_ENTRIES[3],
        { name: 'ghostpay-web/build-info.json', data: Buffer.from(JSON.stringify({ app: 'ghostpay-web', commit: 'b'.repeat(40) })) },
      ];
      withRelease({ entries: anvilEntries }, (rel) => {
        assertRejected(spawnSync('bash', [ACTION_VERIFY], {
          encoding: 'utf8',
          env: { ...process.env, GP_DIR: rel.dir, GP_SUMS: 'SHA256SUMS', GP_MANIFEST: 'release-manifest.json', GP_COMMIT: COMMIT },
        }), 'action build-info commit mismatch');
      });

      // 5. Duplicate bom-ref & local file URL in SBOM
      const lockSha = sha256(readFileSync(join(repo, 'package-lock.json')));
      const sbomHash = sha256(Buffer.from(`ghostpay-sbom:${lockSha}`));
      const serial = `urn:uuid:${sbomHash.slice(0, 8)}-${sbomHash.slice(8, 12)}-4${sbomHash.slice(13, 16)}-8${sbomHash.slice(17, 20)}-${sbomHash.slice(20, 32)}`;
      withRelease({
        sbom: {
          bomFormat: 'CycloneDX',
          specVersion: '1.5',
          serialNumber: serial,
          metadata: { timestamp: new Date(EPOCH * 1000).toISOString() },
          components: [
            { 'bom-ref': 'dup-1', type: 'library', name: 'a', version: '1.0.0' },
            { 'bom-ref': 'dup-1', type: 'library', name: 'b', version: '1.0.0', externalReferences: [{ type: 'distribution', url: 'file:///home/leak/b.tgz' }] },
          ],
        },
      }, (rel) => {
        assertRejected(runVerify(rel, [], { GP_VERIFY_JSON: 'python3' }), 'python duplicate bom-ref + local file URL');
        assertRejected(spawnSync('bash', [ACTION_VERIFY], {
          encoding: 'utf8',
          env: { ...process.env, GP_DIR: rel.dir, GP_SUMS: 'SHA256SUMS', GP_MANIFEST: 'release-manifest.json', GP_COMMIT: COMMIT },
        }), 'action duplicate bom-ref + local file URL');
      });
    });
  }
});
