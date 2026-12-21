// Regression tests for scripts/repro-check.sh using lightweight stubbed repositories.
// Run: node --test scripts/tests/release-repro-check.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPRO = join(repo, 'scripts', 'repro-check.sh');
const COMMON = join(repo, 'scripts', 'lib-common.sh');

const root = mkdtempSync(join(tmpdir(), 'gp-reprotest-'));
after(() => rmSync(root, { recursive: true, force: true }));

function setupStubRepo(name, buildMode) {
  const rdir = join(root, name);
  mkdirSync(join(rdir, 'scripts'), { recursive: true });
  writeFileSync(join(rdir, 'scripts', 'lib-common.sh'), readFileSync(COMMON));
  writeFileSync(join(rdir, 'scripts', 'repro-check.sh'), readFileSync(REPRO));
  chmodSync(join(rdir, 'scripts', 'repro-check.sh'), 0o755);

  const lockSha = createHash('sha256').update('{}').digest('hex');
  writeFileSync(join(rdir, 'scripts', 'release-build.sh'), `#!/usr/bin/env bash
set -euo pipefail
mkdir -p "$OUT_DIR"
ver="\${VERSION:-repro}"
tarball="ghostpay-web-\${ver}.tar.gz"
tmpd="$(mktemp -d)"
trap 'rm -rf -- "$tmpd"' EXIT
mkdir -p "$tmpd/ghostpay-web"
if [ "${buildMode}" = "nonrepro" ]; then
  printf 'path=%s\n' "$(pwd)" > "$tmpd/ghostpay-web/index.html"
else
  printf '<!doctype html><title>Deterministic</title>\n' > "$tmpd/ghostpay-web/index.html"
fi
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@\${SOURCE_DATE_EPOCH:-1700000000}" -C "$tmpd" -cf - ghostpay-web | gzip -n -9 > "$OUT_DIR/$tarball"
printf '{"bomFormat":"CycloneDX","specVersion":"1.5","components":[]}\n' > "$OUT_DIR/sbom.cdx.json"
if [ "${buildMode}" = "tools-differ" ]; then
  printf '{"schemaVersion":1,"commit":"%s","lockfile":{"sha256":"%s"},"tools":{"forge":"built in %s"}}\n' "$GP_COMMIT" "${lockSha}" "$(pwd)" > "$OUT_DIR/release-manifest.json"
else
  printf '{"schemaVersion":1,"commit":"%s","lockfile":{"sha256":"%s"}}\n' "$GP_COMMIT" "${lockSha}" > "$OUT_DIR/release-manifest.json"
fi
`, { mode: 0o755 });

  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  };
  const g = (...args) => spawnSync('git', args, { cwd: rdir, env: gitEnv, encoding: 'utf8' });
  assert.equal(g('init', '-q', '-b', 'main').status, 0);
  assert.equal(g('add', '.').status, 0);
  assert.equal(g('commit', '-q', '-m', 'init').status, 0);
  return { rdir, commit: g('rev-parse', 'HEAD').stdout.trim() };
}

test('repro-check.sh succeeds on byte-identical dual builds, emits JSON report, and validates --compare-against', () => {
  const { rdir, commit } = setupStubRepo('repro-good', 'repro');
  const jsonReport = join(root, 'repro-good.json');
  const res = spawnSync('bash', [join(rdir, 'scripts', 'repro-check.sh'), '--head', '--json', jsonReport], {
    cwd: rdir,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /REPRODUCIBLE: both builds are byte-identical/);
  const report = JSON.parse(readFileSync(jsonReport, 'utf8'));
  assert.equal(report.reproducible, true);
  assert.equal(report.commit, commit);
  assert.equal(report.artifacts.tarball.match, true);
  assert.equal(report.artifacts.sbom.match, true);

  // External comparison against a mismatched directory fails cleanly.
  const badExt = join(root, 'bad-ext');
  mkdirSync(badExt);
  writeFileSync(join(badExt, 'ghostpay-web-repro.tar.gz'), 'tampered');
  writeFileSync(join(badExt, 'sbom.cdx.json'), '{}');
  const resCmp = spawnSync('bash', [join(rdir, 'scripts', 'repro-check.sh'), '--head', '--compare-against', badExt], {
    cwd: rdir,
    encoding: 'utf8',
  });
  assert.equal(resCmp.status, 1);
  assert.match(resCmp.stdout, /DIFF {2}external-compare/);
});

test('repro-check.sh fails closed when two isolated builds differ', () => {
  const { rdir } = setupStubRepo('repro-bad', 'nonrepro');
  const jsonReport = join(root, 'repro-bad.json');
  const res = spawnSync('bash', [join(rdir, 'scripts', 'repro-check.sh'), '--head', '--json', jsonReport], {
    cwd: rdir,
    encoding: 'utf8',
  });
  assert.equal(res.status, 1, res.stdout);
  assert.match(res.stdout, /NOT reproducible/);
  const report = JSON.parse(readFileSync(jsonReport, 'utf8'));
  assert.equal(report.reproducible, false);
  assert.equal(report.artifacts.tarball.match, false);
});

test('repro-check.sh supports --help and rejects invalid arguments with nonzero exit', () => {
  const help = spawnSync('bash', [REPRO, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  const bad = spawnSync('bash', [REPRO, '--invalid-flag'], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
});

// SUPPLY-CHAIN-CI-07 (BL-02): the CI release build job installs no Foundry, so the manifest's `tools` block differs
// between machines (and a CI-built one reads forge as not-installed). The reproducibility gate must not compare it.
test('repro-check.sh does not compare the manifest tools block', () => {
  const { rdir } = setupStubRepo('repro-tools', 'tools-differ');
  const res = spawnSync('bash', [join(rdir, 'scripts', 'repro-check.sh'), '--head'], {
    cwd: rdir,
    encoding: 'utf8',
    env: { ...process.env, KEEP: '1' },
  });
  const kept = /^kept (.+)$/m.exec(res.stdout)?.[1];
  assert.ok(kept, res.stdout);
  try {
    const forge = ['a-first/ghostpay', 'b-second/nested/GhostPay-repro']
      .map((run) => JSON.parse(readFileSync(join(kept, run, 'release-out', 'release-manifest.json'), 'utf8')).tools.forge);
    assert.notEqual(forge[0], forge[1], 'the two builds must record different tools for this test to prove anything');
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /REPRODUCIBLE: both builds are byte-identical/);
  } finally {
    rmSync(kept, { recursive: true, force: true });
  }
});
