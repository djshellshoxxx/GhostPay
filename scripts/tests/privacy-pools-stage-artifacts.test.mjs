// Offline tests for scripts/privacy-pools/stage-artifacts.mjs: synthetic circuit files, a fake upstream
// checkout and a fake fetch. Nothing is downloaded.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { ARTIFACT_NAMES, readArtifactPins } from '../privacy-pools/manifest-pins.mjs';
import { main, stageArtifacts, UPSTREAM_COMMIT, UPSTREAM_PATHS } from '../privacy-pools/stage-artifacts.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RAW = `https://raw.githubusercontent.com/0xbow-io/privacy-pools-core/${UPSTREAM_COMMIT}/`;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const content = (name) => `synthetic bytes of ${name}`;
const pins = Object.fromEntries(ARTIFACT_NAMES.map((name) => [name, sha256(content(name))]));

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pp-stage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function checkout(t, override = {}) {
  const dir = tempDir(t);
  for (const name of ARTIFACT_NAMES) {
    const path = join(dir, UPSTREAM_PATHS[name]);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, override[name] ?? content(name));
  }
  return dir;
}

test('the manifest in this repository pins all six circuit files', () => {
  const real = readArtifactPins();
  assert.deepEqual(Object.keys(real).sort(), [...ARTIFACT_NAMES].sort());
  for (const digest of Object.values(real)) assert.match(digest, /^[0-9a-f]{64}$/);
});

test('readArtifactPins refuses a missing or conflicting digest', () => {
  const lines = ARTIFACT_NAMES.map((name) => `'${name}': '${pins[name]}',`);
  assert.deepEqual(readArtifactPins(lines.join('\n')), pins);
  assert.throws(() => readArtifactPins(lines.slice(1).join('\n')), /commitment\.wasm/);
  assert.throws(
    () => readArtifactPins([...lines, `'withdraw.zkey': '${'0'.repeat(64)}',`].join('\n')),
    /two digests/,
  );
});

test('the keys come from the trusted setup, never from the development keys in build/', () => {
  for (const name of ARTIFACT_NAMES) {
    const [circuit, extension] = name.split('.');
    assert.equal(
      UPSTREAM_PATHS[name],
      extension === 'wasm'
        ? `packages/circuits/build/${circuit}/${circuit}_js/${circuit}.wasm`
        : `packages/circuits/trusted-setup/final-keys/${name}`,
    );
  }
});

test('copies the six files from a checkout into pp-artifacts with a notices file', async (t) => {
  const out = tempDir(t);
  const result = await stageArtifacts({ outDir: out, from: checkout(t), pins });
  assert.equal(result.dir, join(out, 'pp-artifacts'));
  assert.deepEqual(readdirSync(out), ['pp-artifacts']);
  assert.deepEqual(readdirSync(result.dir).sort(), ['NOTICES.txt', ...ARTIFACT_NAMES].sort());
  for (const name of ARTIFACT_NAMES)
    assert.equal(readFileSync(join(result.dir, name), 'utf8'), content(name));
  const notices = readFileSync(join(result.dir, 'NOTICES.txt'), 'utf8');
  for (const required of [
    /Apache License, Version 2\.0/,
    /0xbow-io\/privacy-pools-core/,
    new RegExp(UPSTREAM_COMMIT),
    /circomlib[^\n]*GPL-3\.0/,
    /snarkjs[^\n]*GPL-3\.0/,
    /DO NOT PUBLISH/,
  ]) {
    assert.match(notices, required);
  }
  for (const name of ARTIFACT_NAMES) assert.ok(notices.includes(`${pins[name]}  ${name}`), name);
});

test('staging again replaces the previous copy and leaves no temporary directory', async (t) => {
  const out = tempDir(t);
  const from = checkout(t);
  await stageArtifacts({ outDir: out, from, pins });
  writeFileSync(join(out, 'pp-artifacts', 'stale.zkey'), 'old');
  await stageArtifacts({ outDir: out, from, pins });
  assert.deepEqual(readdirSync(out), ['pp-artifacts']);
  assert.ok(!existsSync(join(out, 'pp-artifacts', 'stale.zkey')));
});

test('a digest mismatch writes nothing and keeps the earlier good copy', async (t) => {
  const out = tempDir(t);
  await stageArtifacts({ outDir: out, from: checkout(t), pins });
  const tampered = checkout(t, { 'withdraw.zkey': 'tampered' });
  await assert.rejects(stageArtifacts({ outDir: out, from: tampered, pins }), /withdraw\.zkey.*SHA-256/);
  assert.deepEqual(readdirSync(out), ['pp-artifacts']);
  assert.equal(readFileSync(join(out, 'pp-artifacts', 'withdraw.zkey'), 'utf8'), content('withdraw.zkey'));

  const empty = tempDir(t);
  await assert.rejects(stageArtifacts({ outDir: join(empty, 'fresh'), from: tampered, pins }));
  assert.ok(!existsSync(join(empty, 'fresh')));
});

test('downloads from the pinned commit when no checkout is given', async (t) => {
  const out = tempDir(t);
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(url);
    const name = ARTIFACT_NAMES.find((candidate) => url === `${RAW}${UPSTREAM_PATHS[candidate]}`);
    return name ? new Response(content(name)) : new Response('not found', { status: 404 });
  };
  await stageArtifacts({ outDir: out, pins, fetchImpl });
  assert.deepEqual(asked.sort(), ARTIFACT_NAMES.map((name) => `${RAW}${UPSTREAM_PATHS[name]}`).sort());
  assert.equal(
    readFileSync(join(out, 'pp-artifacts', 'commitment.wasm'), 'utf8'),
    content('commitment.wasm'),
  );
});

test('a failed download writes nothing', async (t) => {
  const out = join(tempDir(t), 'out');
  const fetchImpl = async () => new Response('rate limited', { status: 429 });
  await assert.rejects(stageArtifacts({ outDir: out, pins, fetchImpl }), /429/);
  assert.ok(!existsSync(out));
});

test('refuses to stage into a directory the web build publishes', async (t) => {
  const from = checkout(t);
  const repo = tempDir(t);
  mkdirSync(join(repo, 'apps', 'web', 'public'), { recursive: true });
  const elsewhere = tempDir(t);
  symlinkSync(join(repo, 'apps', 'web', 'public'), join(elsewhere, 'link'));
  for (const outDir of [
    join(repo, 'apps', 'web', 'public'),
    join(repo, 'apps', 'web', 'public', 'nested'),
    join(repo, 'apps', 'web', 'dist'),
    join(elsewhere, 'link'),
  ]) {
    await assert.rejects(stageArtifacts({ outDir, from, pins, repoRoot: repo }), /published/, outDir);
  }
  assert.deepEqual(readdirSync(join(repo, 'apps', 'web', 'public')), []);
  await stageArtifacts({
    outDir: join(repo, 'apps', 'web', 'dist-privacypools'),
    from,
    pins,
    repoRoot: repo,
  });
});

test('the command line needs one output directory and reports failures with a non-zero code', async (t) => {
  const from = checkout(t);
  const out = tempDir(t);
  const logs = [];
  const log = (line) => logs.push(line);
  assert.equal(await main([], { log }), 2);
  assert.equal(await main([out, 'extra'], { log }), 2);
  assert.equal(await main([out, '--nope'], { log }), 2);
  // Synthetic files do not match the repository pins.
  assert.equal(await main([out, '--from', from], { log }), 1);
  assert.match(logs.at(-1), /SHA-256/);
  assert.equal(await main([out, '--from', from], { log, pins }), 0);
  assert.match(logs.at(-1), /pp-artifacts/);
});

test('run directly, both scripts exit 2 with their usage on a bad command line', () => {
  for (const script of ['stage-artifacts.mjs', 'verify-sepolia-deployment.mjs']) {
    const result = spawnSync(process.execPath, [join(ROOT, 'scripts', 'privacy-pools', script), '--nope'], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(result.status, 2, `${script}: ${result.stderr}`);
    assert.match(result.stderr, /usage: /);
  }
});
