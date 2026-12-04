import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PINS, REQUIRED_PINS, loadBrowserProofFixtures, verifyContentPins } from './browser-proof-fixtures.mjs';

const PKG = 'packages/pool-circuits';
const manifest = `${PKG}/SHA256SUMS`;
const vectors = 'test-vectors/shielded-pool.json';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function setup(t, change) {
  const root = mkdtempSync(join(tmpdir(), 'ghostpay-proof-fixtures-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  const write = (path, bytes) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), bytes); };
  const entries = [];
  for (const [stem, count] of [['commitment', 4], ['withdraw32', 9]]) {
    for (const [path, bytes] of [[`build/${stem}_js/${stem}.wasm`, Buffer.from(`${stem} wasm`)], [`build/${stem}_final.zkey`, Buffer.from(`${stem} zkey`)], [`vkeys/${stem}.vkey.json`, Buffer.from(JSON.stringify({ protocol: 'groth16', curve: 'bn128', nPublic: count }))]]) {
      write(`${PKG}/${path}`, bytes);
      entries.push(`${sha256(bytes)}  ${path}`);
    }
  }
  const vector = { version: 1, ragequitExample: { input: { value: '1' }, publicSignals: ['1', '2', '3', '4'] }, withdrawExample: { input: { withdrawnValue: '1' }, publicSignals: Array(9).fill('1') } };
  if (change) change(vector, entries, write);
  write(manifest, entries.join('\n') + '\n');
  write(vectors, JSON.stringify(vector));
  git('init', '-q'); git('add', '.'); git('-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '-qm', 'reviewed fixture');
  return { root, sha: git('rev-parse', 'HEAD').toString().trim(), write };
}

test('loads both circuits with exact checked buffers and reviewed signal counts', (t) => {
  const { root, sha } = setup(t);
  const fixtures = loadBrowserProofFixtures(root, sha);
  assert.deepEqual(fixtures.map(f => [f.kind, f.chainId, f.label, f.expectedSignals.length]), [['commitment', 31337, 'INSECURE-LOCAL', 4], ['withdraw', 31337, 'INSECURE-LOCAL', 9]]);
  for (const f of fixtures) {
    assert.equal(sha256(f.wasm.bytes), f.wasm.sha256);
    assert.equal(sha256(f.zkey.bytes), f.zkey.sha256);
    assert.equal(f.verificationKey.nPublic, f.expectedSignals.length);
  }
});

test('rejects a moving ref instead of a reviewed commit', (t) => {
  const { root } = setup(t);
  assert.throws(() => loadBrowserProofFixtures(root, 'HEAD'), /full reviewed commit SHA/);
});

test('rejects a regenerated manifest even if new artifact bytes match it', (t) => {
  const { root, sha, write } = setup(t);
  const path = 'build/commitment_final.zkey';
  const replacement = Buffer.from('different setup');
  write(`${PKG}/${path}`, replacement);
  const lines = readFileSync(join(root, manifest), 'utf8').split('\n').map(l => l.endsWith(`  ${path}`) ? `${sha256(replacement)}  ${path}` : l);
  write(manifest, lines.join('\n'));
  assert.throws(() => loadBrowserProofFixtures(root, sha), /manifest differs/);
});

for (const path of ['build/commitment_js/commitment.wasm', 'build/withdraw32_final.zkey', 'vkeys/withdraw32.vkey.json']) {
  test(`rejects changed ${path}`, (t) => {
    const { root, sha, write } = setup(t);
    write(`${PKG}/${path}`, 'changed');
    assert.throws(() => loadBrowserProofFixtures(root, sha), /artifact hash mismatch/);
  });
}

test('rejects a missing artifact instead of skipping the proof', (t) => {
  const { root, sha } = setup(t);
  rmSync(join(root, PKG, 'build/withdraw32_final.zkey'));
  assert.throws(() => loadBrowserProofFixtures(root, sha), /ENOENT/);
});

test('rejects changed synthetic witness or expected signals', (t) => {
  const { root, sha, write } = setup(t);
  write(vectors, '{}');
  assert.throws(() => loadBrowserProofFixtures(root, sha), /vectors differ/);
});

test('rejects duplicate reviewed digest entries', (t) => {
  const { root, sha } = setup(t, (_v, entries) => entries.push(entries[0]));
  assert.throws(() => loadBrowserProofFixtures(root, sha), /duplicate/);
});

test('rejects absent reviewed digest entries', (t) => {
  const { root, sha } = setup(t, (_v, entries) => entries.shift());
  assert.throws(() => loadBrowserProofFixtures(root, sha), /Missing reviewed digest/);
});

for (const invalid of ['01', '-1', '1\n', '21888242871839275222246405745257275088548364400416034343698204186575808495617']) {
  test(`rejects noncanonical or out-of-field expected signal ${invalid}`, (t) => {
    const { root, sha } = setup(t, (v) => { v.ragequitExample.publicSignals[0] = invalid; });
    assert.throws(() => loadBrowserProofFixtures(root, sha), /Invalid reviewed synthetic vector/);
  });
}

test('rejects wrong expected signal count', (t) => {
  const { root, sha } = setup(t, (v) => v.withdrawExample.publicSignals.pop());
  assert.throws(() => loadBrowserProofFixtures(root, sha), /Invalid reviewed synthetic vector/);
});

test('content pins: the committed pin file covers and matches the reviewed artifacts and harness', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  assert.equal(verifyContentPins(root), REQUIRED_PINS.length);
});

test('content pins: drift, gaps, duplicates, traversal and malformed lines fail closed', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ghostpay-content-pins-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = { 'a/one.txt': 'one', 'b/two.txt': 'two' };
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
  const line = (path, text = files[path]) => `${sha256(Buffer.from(text))}  ${path}`;
  const run = (lines, required = Object.keys(files)) => { writeFileSync(join(root, 'pins'), lines.join('\n') + '\n'); return verifyContentPins(root, 'pins', required); };
  assert.equal(run([line('a/one.txt'), line('b/two.txt')]), 2);
  assert.throws(() => run([line('a/one.txt'), line('b/two.txt', 'changed')]), /Content pin mismatch: b\/two.txt/);
  assert.throws(() => run([line('a/one.txt')]), /Missing content pin: b\/two.txt/);
  assert.throws(() => run([line('a/one.txt'), line('a/one.txt'), line('b/two.txt')]), /duplicate/);
  assert.throws(() => run([line('a/one.txt'), line('b/two.txt'), `${'0'.repeat(64)}  ../outside`]), /Malformed/);
  assert.throws(() => run([line('a/one.txt'), line('b/two.txt'), `${'0'.repeat(64)}  /etc/passwd`]), /Malformed/);
  assert.throws(() => run([line('a/one.txt'), line('b/two.txt'), `${'0'.repeat(64)} a/one.txt`]), /Malformed/);
  assert.throws(() => run([line('a/one.txt'), line('b/two.txt'), `${'0'.repeat(64)}  missing.txt`]), /ENOENT/);
  assert.equal(PINS, 'packages/pool-circuits/scripts/browser-proof-pins.sha256');
});
