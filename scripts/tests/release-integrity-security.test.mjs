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

test('14. signed git tag alone does not mark artifact authenticity verified or satisfy --require-authenticity', async () => {
  const { verifyRelease } = await import('../release/verify-release-core.mjs');
  const extDir = mkdtempSync(join(workRoot, 'tag-only-'));
  const signers = join(extDir, 'allowed_signers');
  writeFileSync(signers, 'rel@ghostpay.example namespaces="git,ghostpay-release" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyData123456789012345678901234567890\n');
  withRelease({}, (rel) => {
    const resTagOnly = verifyRelease({
      tarballPath: join(rel.dir, rel.tarball),
      sumsPath: join(rel.dir, 'SHA256SUMS'),
      expectedCommit: COMMIT,
      manifestPath: join(rel.dir, 'release-manifest.json'),
      lockfilePath: join(repo, 'package-lock.json'),
      allowedSignersPath: signers,
      verifyTag: true,
      repoDir: extDir,
      verifyTagRunner: () => ({ ok: true, format: 'ssh', principal: 'rel@ghostpay.example', fingerprint: 'SHA256:mock' }),
    });
    assert.equal(resTagOnly.ok, true, resTagOnly.errors.join('; '));
    assert.equal(resTagOnly.verdicts.tagAuthenticity, 'verified');
    assert.notEqual(resTagOnly.verdicts.authenticity, 'verified');
    assert.equal(resTagOnly.verdicts.authenticity, 'unverified');

    const resReqAuth = verifyRelease({
      tarballPath: join(rel.dir, rel.tarball),
      sumsPath: join(rel.dir, 'SHA256SUMS'),
      expectedCommit: COMMIT,
      manifestPath: join(rel.dir, 'release-manifest.json'),
      lockfilePath: join(repo, 'package-lock.json'),
      allowedSignersPath: signers,
      verifyTag: true,
      repoDir: extDir,
      requireAuthenticity: true,
      verifyTagRunner: () => ({ ok: true, format: 'ssh', principal: 'rel@ghostpay.example', fingerprint: 'SHA256:mock' }),
    });
    assert.equal(resReqAuth.ok, false);
    assert.equal(resReqAuth.verdicts.tagAuthenticity, 'verified');
    assert.equal(resReqAuth.verdicts.authenticity, 'failed');
  });
});

test('15. verify-tag.sh with explicit --allowed-signers does not fall back to default repo pgp-keys.asc', (t) => {
  if (!HAS_GPG) { t.skip('gpg missing'); return; }
  const tmpRepo = mkdtempSync(join(workRoot, 'vt-fallback-'));
  const gpgHome = mkdtempSync(join(workRoot, 'vt-gpg-'));
  spawnSync('chmod', ['700', gpgHome]);
  const gEnv = { ...process.env, GNUPGHOME: gpgHome };
  const batch = [
    '%no-protection',
    'Key-Type: eddsa',
    'Key-Curve: ed25519',
    'Name-Real: Fallback Trap Key',
    'Name-Email: trap@example.invalid',
    'Expire-Date: 0',
    '%commit',
  ].join('\n');
  assert.equal(spawnSync('gpg', ['--batch', '--gen-key'], { input: `${batch}\n`, env: gEnv }).status, 0);
  const pubArmored = spawnSync('gpg', ['--batch', '--armor', '--export', 'trap@example.invalid'], { encoding: 'utf8', env: gEnv });
  assert.equal(pubArmored.status, 0);

  mkdirSync(join(tmpRepo, 'scripts'), { recursive: true });
  mkdirSync(join(tmpRepo, '.github', 'release-signers'), { recursive: true });
  writeFileSync(join(tmpRepo, 'scripts', 'verify-tag.sh'), readFileSync(VERIFY_TAG));
  writeFileSync(join(tmpRepo, '.github', 'release-signers', 'allowed_signers'), '');
  writeFileSync(join(tmpRepo, '.github', 'release-signers', 'pgp-keys.asc'), pubArmored.stdout);
  const customSshSigners = join(workRoot, 'custom_ssh_signers');
  writeFileSync(customSshSigners, 'rel@example namespaces="git" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyData123456789012345678901234567890\n');

  const runGit = (args, extraEnv = {}) => spawnSync('git', args, { cwd: tmpRepo, encoding: 'utf8', env: { ...process.env, ...extraEnv } });
  assert.equal(runGit(['init', '-b', 'main']).status, 0);
  assert.equal(runGit(['config', 'user.email', 'trap@example.invalid']).status, 0);
  assert.equal(runGit(['config', 'user.name', 'Trap']).status, 0);
  assert.equal(runGit(['add', '.']).status, 0);
  assert.equal(runGit(['commit', '-m', 'init']).status, 0);
  const head = runGit(['rev-parse', 'HEAD']).stdout.trim();
  const fpOut = spawnSync('gpg', ['--batch', '--with-colons', '--fingerprint'], { encoding: 'utf8', env: gEnv }).stdout;
  const fpr = fpOut.split('\n').find((l) => l.startsWith('fpr:'))?.split(':')[9];
  assert.ok(fpr);
  assert.equal(runGit(['-c', 'gpg.format=openpgp', 'tag', '-s', '-u', fpr, 'v1.0.0', '-m', 'PGP tag'], gEnv).status, 0);

  try {
    // Passing --allowed-signers ONLY must NOT consult repo default pgp-keys.asc for a PGP-signed tag.
    const res = spawnSync('bash', [join(tmpRepo, 'scripts', 'verify-tag.sh'), '--allowed-signers', customSshSigners, 'v1.0.0', head], {
      cwd: tmpRepo,
      encoding: 'utf8',
    });
    assert.notEqual(res.status, 0, 'verify-tag.sh must fail closed when --allowed-signers is set without --pgp-keys on a PGP tag');

    // Symmetric check: passing --pgp-keys ONLY must NOT consult default repo allowed_signers for an SSH-signed tag.
    if (HAS_SSH) {
      const sshKey = join(workRoot, 'vt_ssh_only_ed25519');
      assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'ssh@only', '-f', sshKey]).status, 0);
      writeFileSync(join(tmpRepo, '.github', 'release-signers', 'allowed_signers'), `ssh@only namespaces="git" ${readFileSync(`${sshKey}.pub`, 'utf8').trim()}\n`);
      assert.equal(runGit(['commit', '--allow-empty', '-m', 'empty']).status, 0);
      assert.equal(runGit(['-c', 'gpg.format=ssh', '-c', `user.signingkey=${sshKey}`, 'tag', '-s', 'v1.0.1', '-m', 'SSH tag']).status, 0);
      const sshHead = runGit(['rev-parse', 'HEAD']).stdout.trim();
      const emptyPgp = join(workRoot, 'empty-pgp.asc');
      writeFileSync(emptyPgp, pubArmored.stdout);
      const resSsh = spawnSync('bash', [join(tmpRepo, 'scripts', 'verify-tag.sh'), '--pgp-keys', emptyPgp, 'v1.0.1', sshHead], {
        cwd: tmpRepo,
        encoding: 'utf8',
      });
      assert.notEqual(resSsh.status, 0, 'verify-tag.sh must fail closed when --pgp-keys is set without --allowed-signers on an SSH tag');
    }
  } finally {
    spawnSync('gpgconf', ['--homedir', gpgHome, '--kill', 'gpg-agent']);
  }
});

test('16. validateSbom verifies non-library components and requires sha512 hashes when lockfile records integrity', async () => {
  const { validateSbom } = await import('../release/verify-release-core.mjs');
  const depBytes = Buffer.from('module.exports = 1;\n');
  const lockBytes = Buffer.from(JSON.stringify({
    name: 'ghostpay-monorepo',
    lockfileVersion: 3,
    packages: {
      '': { name: 'ghostpay-monorepo', version: '0.1.0' },
      'node_modules/tiny-dep': {
        version: '1.0.0',
        integrity: `sha512-${createHash('sha512').update(depBytes).digest('base64')}`,
      },
    },
  }));
  const lockSha = sha256(lockBytes);

  // Non-library component ("framework") absent from lockfile must be rejected.
  const evilTypeRes = validateSbom(Buffer.from(JSON.stringify({
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    components: [{ type: 'framework', name: 'unpinned-fw', version: '1.0.0' }],
  })), { lockfileSha256: lockSha, lockfileBytes: lockBytes });
  assert.equal(evilTypeRes.ok, false);

  // Library component present in lockfile with integrity but omitting SBOM hashes must be rejected.
  const omittedHashRes = validateSbom(Buffer.from(JSON.stringify({
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    components: [{ type: 'library', name: 'tiny-dep', version: '1.0.0' }],
  })), { lockfileSha256: lockSha, lockfileBytes: lockBytes });
  assert.equal(omittedHashRes.ok, false);
});

test('17. verifySignedPolicy supports monotonic generatedAt floor and optional required expiresAt', async () => {
  const { verifySignedPolicy } = await import('../release/verify-release-core.mjs');
  if (!HAS_SSH) return;
  const dir = mkdtempSync(join(workRoot, 'pol-floor-'));
  const key = join(dir, 'pol_ed25519');
  assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'pol@test', '-f', key]).status, 0);
  const pub = readFileSync(`${key}.pub`, 'utf8').trim();
  const signers = join(dir, 'allowed_signers');
  writeFileSync(signers, `pol@test namespaces="git,ghostpay-release,ghostpay-release-policy" ${pub}\n`);

  const polPath = join(dir, 'policy.json');
  const sigPath = join(dir, 'policy.json.sig');
  writeFileSync(polPath, JSON.stringify({
    schemaVersion: 1,
    generatedAt: '2026-12-01T00:00:00Z',
    minimumVersion: 'v1.0.0',
  }));
  assert.equal(spawnSync('ssh-keygen', ['-Y', 'sign', '-f', key, '-n', 'ghostpay-release-policy', polPath]).status, 0);

  const staleGenRes = verifySignedPolicy({
    policyPath: polPath,
    policySigPath: sigPath,
    allowedSignersPath: signers,
    version: 'v1.2.3',
    commit: COMMIT,
    minGeneratedAtMs: Date.parse('2026-12-05T00:00:00Z'),
  });
  assert.equal(staleGenRes.ok, false);

  const noExpiryRes = verifySignedPolicy({
    policyPath: polPath,
    policySigPath: sigPath,
    allowedSignersPath: signers,
    version: 'v1.2.3',
    commit: COMMIT,
    requireExpiry: true,
  });
  assert.equal(noExpiryRes.ok, false);
});

test('18. CLI rejects dangling flags and strips OSC/ANSI/bidi/newlines from diagnostics', async () => {
  const { sanitizeDiagnosticText } = await import('../release/verify-release-core.mjs');
  const cleaned = sanitizeDiagnosticText('bad \x1b]8;;https://evil.test\x07link\x1b[31mANSI\x1b[0m\u202ebidi\x00null\x07bell\r\nFAIL  forged');
  assert.equal(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(cleaned), false);
  assert.equal(cleaned, 'bad linkANSIbidinullbell FAIL  forged');

  withRelease({}, (rel) => {
    const rTag = runVerify(rel, ['--tag', 'v1.2.3']);
    assert.notEqual(rTag.status, 0);
    const rAnc = runVerify(rel, ['--ancestor-of', 'refs/heads/main']);
    assert.notEqual(rAnc.status, 0);
    const sigFile = join(workRoot, 'dangling.sig');
    writeFileSync(sigFile, 'dummy');
    const rPolSig = runVerify(rel, ['--policy-sig', sigFile]);
    assert.notEqual(rPolSig.status, 0);
    const rMinGen = runVerify(rel, ['--policy-min-generated-at', '2026-12-05T00:00:00Z']);
    assert.notEqual(rMinGen.status, 0);
    const rReqExp = runVerify(rel, ['--require-policy-expiry']);
    assert.notEqual(rReqExp.status, 0);
  });
});

test('19. composite action release-verify selftest.sh passes', () => {
  if (!HAS_PYTHON) return;
  const selftest = join(repo, '.github', 'actions', 'release-verify', 'selftest.sh');
  const res = spawnSync('bash', [selftest], { encoding: 'utf8' });
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
});

test('20. validateSbom rejects nested components absent from lockfile, malformed hex sha512, and conflicting duplicate hashes', async () => {
  const { validateSbom } = await import('../release/verify-release-core.mjs');
  const validHex = createHash('sha512').update('pkg').digest('hex');
  const validB64 = Buffer.from(validHex, 'hex').toString('base64');
  const lockBytes = Buffer.from(JSON.stringify({
    name: 'ghostpay-monorepo',
    lockfileVersion: 3,
    packages: {
      '': { name: 'ghostpay-monorepo', version: '0.1.0' },
      'node_modules/tiny-dep': { version: '1.0.0', integrity: `sha512-${validB64}` },
    },
  }));
  const lockSha = sha256(lockBytes);

  // Nested inside sbom.components[i].components
  const nestedRes = validateSbom(Buffer.from(JSON.stringify({
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    components: [{
      type: 'library',
      name: 'tiny-dep',
      version: '1.0.0',
      hashes: [{ alg: 'SHA-512', content: validHex }],
      components: [{ type: 'library', name: 'hidden-dep', version: '9.9.9' }],
    }],
  })), { lockfileSha256: lockSha, lockfileBytes: lockBytes });
  assert.equal(nestedRes.ok, false);

  // Nested inside metadata.component.components
  const metaNestedRes = validateSbom(Buffer.from(JSON.stringify({
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    metadata: { component: { type: 'application', name: 'ghostpay', version: '0.1.0', components: [{ type: 'library', name: 'hidden-meta-dep', version: '1.0.0' }] } },
    components: [],
  })), { lockfileSha256: lockSha, lockfileBytes: lockBytes });
  assert.equal(metaNestedRes.ok, false);

  // Trailing non-hex chars in sha512 content
  const trailingJunkRes = validateSbom(Buffer.from(JSON.stringify({
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    components: [{ type: 'library', name: 'tiny-dep', version: '1.0.0', hashes: [{ alg: 'SHA-512', content: `${validHex}zzzz` }] }],
  })), { lockfileSha256: lockSha, lockfileBytes: lockBytes });
  assert.equal(trailingJunkRes.ok, false);

  // Duplicate conflicting SHA-512 entries
  const dupConflictRes = validateSbom(Buffer.from(JSON.stringify({
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    components: [{
      type: 'library',
      name: 'tiny-dep',
      version: '1.0.0',
      hashes: [
        { alg: 'SHA-512', content: validHex },
        { alg: 'SHA-512', content: '00'.repeat(64) },
      ],
    }],
  })), { lockfileSha256: lockSha, lockfileBytes: lockBytes });
  assert.equal(dupConflictRes.ok, false);
});

test('21. verifySignedPolicy keeps status failed when hard policy errors co-occur with stale latestVersion', async () => {
  const { verifySignedPolicy } = await import('../release/verify-release-core.mjs');
  if (!HAS_SSH) return;
  const dir = mkdtempSync(join(workRoot, 'pol-prec-'));
  const key = join(dir, 'pol_ed25519');
  assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'pol@test', '-f', key]).status, 0);
  const pub = readFileSync(`${key}.pub`, 'utf8').trim();
  const signers = join(dir, 'allowed_signers');
  writeFileSync(signers, `pol@test namespaces="git,ghostpay-release,ghostpay-release-policy" ${pub}\n`);

  const polPath = join(dir, 'policy.json');
  const sigPath = join(dir, 'policy.json.sig');
  writeFileSync(polPath, JSON.stringify({
    schemaVersion: 1,
    generatedAt: '2026-12-01T00:00:00Z',
    minimumVersion: 'v1.0.0',
    latestVersion: 'v9.9.9',
  }));
  assert.equal(spawnSync('ssh-keygen', ['-Y', 'sign', '-f', key, '-n', 'ghostpay-release-policy', polPath]).status, 0);

  const res = verifySignedPolicy({
    policyPath: polPath,
    policySigPath: sigPath,
    allowedSignersPath: signers,
    version: 'v1.2.3',
    commit: COMMIT,
    minGeneratedAtMs: Date.parse('2026-12-05T00:00:00Z'),
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'failed');
});

test('22. verifyDetachedSignature verifies >64KiB payload via fd stdin without EPIPE', async () => {
  const { verifyDetachedSignature } = await import('../release/verify-release-core.mjs');
  if (!HAS_SSH) return;
  const dir = mkdtempSync(join(workRoot, 'big-sig-'));
  const key = join(dir, 'big_ed25519');
  assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'big@test', '-f', key]).status, 0);
  const pub = readFileSync(`${key}.pub`, 'utf8').trim();
  const signers = join(dir, 'allowed_signers');
  writeFileSync(signers, `big@test namespaces="ghostpay-release" ${pub}\n`);
  const payload = Buffer.alloc(96 * 1024, 0x41);
  const dataPath = join(dir, 'big.bin');
  writeFileSync(dataPath, payload);
  assert.equal(spawnSync('ssh-keygen', ['-Y', 'sign', '-f', key, '-n', 'ghostpay-release', dataPath]).status, 0);
  const res = verifyDetachedSignature({
    payloadBytes: payload,
    signaturePath: `${dataPath}.sig`,
    allowedSignersPath: signers,
    namespace: 'ghostpay-release',
  });
  assert.equal(res.ok, true, res.error);
});

