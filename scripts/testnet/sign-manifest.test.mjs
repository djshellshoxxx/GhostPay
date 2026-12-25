// node --test scripts/testnet/sign-manifest.test.mjs   (needs `npm run build:libs`; no network)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { CANONICAL_ANNOUNCER, loadDeployment, verifyObjectManifestSignature } from '@ghostpay/chain-adapters';

const script = fileURLToPath(new URL('sign-manifest.mjs', import.meta.url));
const run = (args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, GHOSTPAY_MANIFEST_SIGNING_KEY: '' } });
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

  const first = run([file, '--key-file', keyFile]);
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
  const third = run([file, '--key-file', keyFile]);
  assert.equal(third.status, 1);
  assert.match(third.stderr, /published test key/);
  assert.equal(readFileSync(file, 'utf8'), unsigned);
});
