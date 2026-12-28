// node --test scripts/testnet/sign-manifest.test.mjs   (needs `npm run build:libs`; no network)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { CANONICAL_ANNOUNCER, MAX_MANIFEST_BYTES, loadDeployment, manifestDigest, verifyObjectManifestSignature } from '@ghostpay/chain-adapters';

const script = fileURLToPath(new URL('sign-manifest.mjs', import.meta.url));
const run = (args, testKey = '') => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, GHOSTPAY_MANIFEST_SIGNING_KEY: testKey } });
const hex = (bytes) => Buffer.from(bytes).toString('hex');
const a = (n) => `0x${n.toString(16).padStart(40, '0')}`;
const h = (n) => `0x${n.toString(16).padStart(64, '0')}`;
const manifest = {
  chainId: 84532, announcer: CANONICAL_ANNOUNCER, router: a(2), sweepRelayer: a(3), feeRecipient: a(4), feeBps: 25,
  deployTx: { router: h(1), sweepRelayer: h(2) }, solcVersion: '0.8.28+commit.7893614a', commit: 'ab'.repeat(20),
  bytecodeHashes: { router: h(3), sweepRelayer: h(4) }, date: '2026-01-01T00:00:00Z',
};

test('a throwaway key round-trips through the signer and the app verifier', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-sign-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const secret = secp256k1.utils.randomSecretKey();
  const publicKey = hex(secp256k1.getPublicKey(secret, true));
  const file = join(dir, '84532.json');
  const keyFile = join(dir, 'key');
  const unsigned = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(file, unsigned);
  writeFileSync(keyFile, `${hex(secret)}\n`, { mode: 0o600 });

  // Windows file modes do not enforce owner-only access. Exercise the alternative isolated
  // process input there, and pin the key-file refusal rather than trusting the mode bits.
  function localSign() {
    if (process.platform !== 'win32') return run([file, '--key-file', keyFile]);
    assertRefused(file, ['--key-file', keyFile], /POSIX/);
    return run([file], readFileSync(keyFile, 'utf8').trim());
  }
  const first = localSign();
  assert.equal(first.status, 0, first.stderr);
  assert.ok(first.stdout.includes(publicKey));
  assert.ok(!`${first.stdout}${first.stderr}`.includes(hex(secret)), 'the key is never printed');
  const signed = readFileSync(file, 'utf8');
  assert.equal(verifyObjectManifestSignature(loadDeployment(signed, 84532), [publicKey]).status, 'valid');

  // External signer: the same signature with a recovery byte and an uncompressed public key, as `cast` prints them.
  writeFileSync(file, unsigned);
  const uncompressed = `0x${hex(secp256k1.getPublicKey(secret, false)).slice(2)}`;
  const second = run([file, '--signature', `${JSON.parse(signed).signature}1b`, '--public-key', uncompressed]);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(readFileSync(file, 'utf8'), signed);

  // A published test key is refused and the file stays unsigned.
  writeFileSync(file, unsigned);
  writeFileSync(keyFile, `${'07'.repeat(32)}\n`);
  const third = localSign();
  assert.equal(third.status, 1);
  assert.match(third.stderr, /published test key/);
  assert.equal(readFileSync(file, 'utf8'), unsigned);
});

function fixture(t, { chainId = 84532, ...patch } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gp-offline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, String(chainId) + '.json');
  const unsigned = JSON.stringify({ ...manifest, chainId, ...patch });
  writeFileSync(file, unsigned, { mode: 0o600 });
  return { file, unsigned, dir };
}

function assertRefused(file, args, reason, envKey = '') {
  const before = readFileSync(file);
  const result = run([file, ...args], envKey);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, reason);
  assert.deepEqual(readFileSync(file), before);
  if (envKey) assert.ok(!result.stderr.includes(envKey));
}

test('digest mode is read-only and matches the structured verifier', (t) => {
  const { file, unsigned } = fixture(t);
  const result = run([file, '--digest']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), manifestDigest(loadDeployment(unsigned, 84532)));
  assert.equal(readFileSync(file, 'utf8'), unsigned);
});

for (const chainId of [1, 31337, 999999]) {
  test('refuses a disabled or unlisted chain before signing or digest output (' + chainId + ')', (t) => {
    const { file } = fixture(t, { chainId });
    assertRefused(file, ['--digest'], /enabled testnet/);
    assertRefused(file, [], /enabled testnet/, hex(secp256k1.utils.randomSecretKey()));
  });
}

test('refuses a mismatched chain, noncanonical announcer and oversized text', (t) => {
  const { file } = fixture(t, { announcer: a(5) });
  assertRefused(file, ['--digest'], /announcer/);
  writeFileSync(file, JSON.stringify({ ...manifest, chainId: 11155111 }));
  assertRefused(file, ['--digest'], /chain/i);
  writeFileSync(file, JSON.stringify(manifest) + ' '.repeat(MAX_MANIFEST_BYTES));
  assertRefused(file, ['--digest'], /size|large/i);
});

test('rejects duplicate flags, mixed modes, pasted keys and unsafe inputs without echoing values', (t) => {
  const { file } = fixture(t);
  const key = hex(secp256k1.utils.randomSecretKey());
  assertRefused(file, ['--digest', '--digest'], /duplicate|once/);
  assertRefused(file, ['--digest', '--key-file', 'unused'], /digest/);
  assertRefused(file, ['--digest'], /digest/, key);
  assertRefused(file, ['--key-file', 'unused'], /exactly one/, key);
  assertRefused(file, ['--public-key', 'invalid'], /together|exactly one/);
  assertRefused(file, ['--signature', 'invalid'], /together/);
  assertRefused(file, [], /exactly one/);
  assertRefused(file, ['--key-file=' + key], /private key/, key);
  assertRefused(file, [], /32 bytes/, 'secret-marker');
  assertRefused(file, [], /valid secp256k1/, '0'.repeat(64));
  assertRefused(file, ['--signature', '0xinvalid', '--public-key', 'invalid'], /--signature/);
});

test('accepts an offline environment key and refuses wrong external signatures, mismatched keys and re-signing', (t) => {
  const { file, unsigned, dir } = fixture(t);
  const secret = secp256k1.utils.randomSecretKey();
  const publicKey = hex(secp256k1.getPublicKey(secret, true));
  const result = run([file], hex(secret));
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!('' + result.stdout + result.stderr).includes(hex(secret)));
  const signed = readFileSync(file, 'utf8');
  assert.equal(verifyObjectManifestSignature(loadDeployment(signed, 84532), [publicKey]).status, 'valid');
  assert.deepEqual(readdirSync(dir), ['84532.json']);
  assertRefused(file, [], /already signed/, hex(secret));
  writeFileSync(file, unsigned);
  const other = hex(secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true));
  assertRefused(file, ['--signature', JSON.parse(signed).signature, '--public-key', other], /does not verify/);
  writeFileSync(file, JSON.stringify({ ...manifest, feeRecipient: a(9) }));
  assertRefused(file, ['--signature', JSON.parse(signed).signature, '--public-key', publicKey], /does not verify/);
});

test('refuses unsafe files and leaves the original unsigned copy intact', { skip: process.platform === 'win32' }, (t) => {
  const { file, unsigned, dir } = fixture(t);
  const key = join(dir, 'offline.key');
  writeFileSync(key, hex(secp256k1.utils.randomSecretKey()), { mode: 0o600 });
  chmodSync(key, 0o644);
  assertRefused(file, ['--key-file', key], /other users|0600/);
  chmodSync(key, 0o600);
  symlinkSync(key, join(dir, 'indirect.key'));
  assertRefused(file, ['--key-file', join(dir, 'indirect.key')], /regular|read|open/);
  const second = fixture(t);
  const link = join(second.dir, '11155111.json');
  writeFileSync(file, JSON.stringify({ ...manifest, chainId: 11155111 }));
  symlinkSync(file, link);
  assertRefused(link, ['--key-file', key], /regular|read|open/);
  assert.equal(readFileSync(second.file, 'utf8'), unsigned);
  writeFileSync(key, ' '.repeat(300) + hex(secp256k1.utils.randomSecretKey()));
  assertRefused(second.file, ['--key-file', key], /too large/);
});

test('rejects ambiguous JSON before producing a digest or signing', (t) => {
  const { file, unsigned } = fixture(t);
  for (const text of [
    unsigned.replace('{', '{"feeBps":500,'),
    unsigned.replace('"deployTx":{', '"deployTx":{"router":"0x00",'),
    unsigned.replace('{', '{"\\u0066eeBps":25,'),
  ]) {
    writeFileSync(file, text);
    assertRefused(file, ['--digest'], /ambiguous|invalid JSON/);
    assertRefused(file, [], /ambiguous|invalid JSON/, hex(secp256k1.utils.randomSecretKey()));
  }
});

test('a competing signer cannot overwrite a pending output or the unsigned input', (t) => {
  const { file, dir } = fixture(t);
  const pending = join(dir, '.84532.json.signing');
  writeFileSync(pending, 'reserved by another signing process');
  assertRefused(file, [], /signing output|already in progress/, hex(secp256k1.utils.randomSecretKey()));
  assert.equal(readFileSync(pending, 'utf8'), 'reserved by another signing process');
  assert.deepEqual(readdirSync(dir).sort(), ['.84532.json.signing', '84532.json']);
});

test('a failed receipt write after replacement still reports a committed manifest', (t) => {
  const { file, dir } = fixture(t);
  const secret = secp256k1.utils.randomSecretKey();
  const publicKey = hex(secp256k1.getPublicKey(secret, true));
  // Supply a read-only descriptor as stdout to fail writeSync deterministically.
  const sink = openSync(script, 'r');
  let result;
  try {
    result = spawnSync(process.execPath, [script, file], {
      stdio: ['ignore', sink, 'pipe'],
      encoding: 'utf8',
      env: { ...process.env, GHOSTPAY_MANIFEST_SIGNING_KEY: hex(secret) },
    });
  } finally {
    closeSync(sink);
  }
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /signed successfully, receipt unavailable/);
  assert.ok(!result.stderr.includes(hex(secret)));
  assert.equal(verifyObjectManifestSignature(loadDeployment(readFileSync(file, 'utf8'), 84532), [publicKey]).status, 'valid');
  assert.deepEqual(readdirSync(dir), ['84532.json']);
});
