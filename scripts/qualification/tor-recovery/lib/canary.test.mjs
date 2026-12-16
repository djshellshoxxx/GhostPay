// node --test scripts/qualification/tor-recovery/lib/canary.test.mjs
// The canary scanner is the instrument behind the secret-hygiene claims, so it gets positive controls: each encoding
// a program could plausibly leave behind must be found, and unrelated data must not be flagged.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { diffSnapshots, scanBuffer, scanTree, snapshotTree } from './canary.mjs';

const SECRET = 'canary-passphrase-Zk3Qm9-violet';
const canaries = [{ label: 'passphrase', value: SECRET }];
const labels = (hits) => hits.map((h) => `${h.label}:${h.variant}`).sort();

test('raw, UTF-16LE, hex, URL-encoded and JSON-escaped forms are found', () => {
  const hex = Buffer.from(SECRET).toString('hex');
  assert.deepEqual(labels(scanBuffer(Buffer.from(`x ${SECRET} y`), canaries)), ['passphrase:utf8']);
  assert.deepEqual(labels(scanBuffer(Buffer.from(`x ${SECRET} y`, 'utf16le'), canaries)), ['passphrase:utf16le']);
  assert.deepEqual(labels(scanBuffer(Buffer.from(`k="${hex}"`), canaries)), ['passphrase:hex']);
  assert.deepEqual(labels(scanBuffer(Buffer.from(`q=${encodeURIComponent('canary passphrase&Zk3Qm9=violet')}`), [{ label: 'p', value: 'canary passphrase&Zk3Qm9=violet' }])), ['p:urlencoded']);
  assert.deepEqual(labels(scanBuffer(Buffer.from('{"a":"say \\"hi\\" canary\\nsecret-AAAA"}'), [{ label: 'j', value: 'say "hi" canary\nsecret-AAAA' }])), ['j:json']);
});

test('base64 is found at every one of the three alignments', () => {
  for (const pad of ['', 'a', 'ab']) {
    const text = Buffer.from(`${pad}${SECRET}tail`).toString('base64');
    assert.ok(scanBuffer(Buffer.from(text), canaries).some((h) => h.variant === 'base64'), `pad ${pad.length}`);
  }
});

test('unrelated data and near misses are not flagged', () => {
  assert.deepEqual(scanBuffer(Buffer.from('nothing to see here, 0xabc'), canaries), []);
  assert.deepEqual(scanBuffer(Buffer.from(SECRET.slice(0, -1)), canaries), []);
  assert.deepEqual(scanBuffer(Buffer.alloc(0), canaries), []);
});

test('a canary too short to be unique is refused so a scan cannot pass by accident', () => {
  assert.throws(() => scanBuffer(Buffer.from('abc'), [{ label: 'short', value: 'abc' }]), /at least 12/);
});

test('scanTree reports the file, the variant and also names that contain a canary', () => {
  const dir = mkdtempSync(join(tmpdir(), 'w3-canary-'));
  try {
    mkdirSync(join(dir, 'a', 'b'), { recursive: true });
    writeFileSync(join(dir, 'a', 'b', 'leak.bin'), Buffer.concat([Buffer.from('xx'), Buffer.from(SECRET, 'utf16le')]));
    writeFileSync(join(dir, 'clean.txt'), 'harmless');
    writeFileSync(join(dir, `name-${SECRET}.tmp`), 'x');
    symlinkSync('/etc/hostname', join(dir, 'link'));
    const hits = scanTree(dir, canaries);
    assert.deepEqual(hits.map((h) => `${h.path}|${h.variant}`).sort(), [`a/b/leak.bin|utf16le`, `name-${SECRET}.tmp|path`]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('snapshot diff lists added, changed and removed entries and ignores untouched ones', () => {
  const dir = mkdtempSync(join(tmpdir(), 'w3-snap-'));
  try {
    writeFileSync(join(dir, 'keep'), '1');
    writeFileSync(join(dir, 'change'), '1');
    writeFileSync(join(dir, 'remove'), '1');
    const before = snapshotTree(dir);
    writeFileSync(join(dir, 'change'), '22');
    rmSync(join(dir, 'remove'));
    mkdirSync(join(dir, 'new'));
    writeFileSync(join(dir, 'new', 'file'), 'x');
    const diff = diffSnapshots(before, snapshotTree(dir));
    assert.deepEqual(diff.added.sort(), ['new', 'new/file']);
    assert.deepEqual(diff.changed, ['change']);
    assert.deepEqual(diff.removed, ['remove']);
    assert.deepEqual(diffSnapshots(snapshotTree(dir), snapshotTree(dir)), { added: [], changed: [], removed: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sockets and fifos left by a killed program are listed without being opened', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'w3-special-'));
  const server = net.createServer();
  try {
    await new Promise((resolve) => server.listen(join(dir, 'SingletonSocket'), resolve));
    assert.equal(spawnSync('mkfifo', [join(dir, 'pipe')]).status, 0);
    writeFileSync(join(dir, 'plain'), 'x');
    const snap = snapshotTree(dir);
    assert.deepEqual([...snap.keys()].sort(), ['SingletonSocket', 'pipe', 'plain']);
    assert.equal(snap.get('SingletonSocket').type, 'special');
    assert.equal(snap.get('pipe').type, 'special');
    assert.deepEqual(scanTree(dir, canaries), []);
    assert.deepEqual(diffSnapshots(snap, snapshotTree(dir)), { added: [], changed: [], removed: [] });
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
