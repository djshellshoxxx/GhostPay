import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertSanitizedReceipt,
  sanitizeDiagnostic,
  sanitizeEgressOrigin,
} from './tfhe-diagnostics.mjs';

test('sanitizeDiagnostic redacts paths, ports, PEM headers, 64-hex keys, tokens, and URL creds', () => {
  const repoRoot = '/home/alice/repo/GhostPay';
  const homeDir = '/home/alice';
  const pem = '-----BEGIN ' + 'PRIVATE ' + 'KEY-----abc';
  const privHex = '0x' + 'cd'.repeat(32);
  const ghp = 'ghp' + '_' + 'Z'.repeat(36);
  const aws = 'AKIA' + 'IOSFODNN7EXAMPLE';
  const sk = 'sk-' + 'proj-' + 'a1b2c3d4e5f6g7h8i9j0k1';
  const raw =
    `Error at ${repoRoot}/packages/foo.mjs and ${homeDir}/key.json ` +
    `http://user:pass@127.0.0.1:45123/path ` +
    `key=${privHex} ${pem} ${ghp} ${aws} ${sk} \x00\x07\nline2`;

  const clean = sanitizeDiagnostic(raw, { repoRoot, homeDir, maxChars: 240 });
  assert.ok(clean.length <= 240);
  assert.doesNotMatch(clean, /\/home\/alice/);
  assert.doesNotMatch(clean, /45123/);
  assert.doesNotMatch(clean, /user:pass/);
  assert.doesNotMatch(clean, new RegExp(privHex));
  assert.doesNotMatch(clean, /PRIVATE KEY/);
  assert.doesNotMatch(clean, new RegExp(ghp));
  assert.doesNotMatch(clean, new RegExp(aws));
  assert.doesNotMatch(clean, new RegExp(sk));
  assert.doesNotMatch(clean, /[\x00-\x1f]/);
  assert.match(clean, /<repository>/);
});

test('sanitizeDiagnostic bounds arbitrarily huge messages', () => {
  const giant = 'A'.repeat(1_000_000);
  const clean = sanitizeDiagnostic(new Error(giant), { maxChars: 160 });
  assert.ok(clean.length <= 160);
  assert.ok(clean.endsWith('...'));
});

test('sanitizeEgressOrigin masks loopback port and rejects non-origin garbage', () => {
  assert.equal(sanitizeEgressOrigin('http://127.0.0.1:54321'), 'http://127.0.0.1:<ephemeral>');
  assert.equal(sanitizeEgressOrigin('http://127.0.0.1:<ephemeral>'), 'http://127.0.0.1:<ephemeral>');
  assert.equal(sanitizeEgressOrigin('https://relayer.testnet.zama.org'), 'https://relayer.testnet.zama.org');
  assert.equal(sanitizeEgressOrigin('https://u:p@example.com:8443/x'), 'https://example.com:8443');
});

test('assertSanitizedReceipt allows clean receipts and rejects sensitive keys, raw blobs, and unmasked ports', () => {
  const clean = {
    schema: 'ghostpay.p13.tfhe-local-qualification/v2',
    provenance: {
      gitCommit: 'c421830afb2082118ca07a249b7d805ab302dc95',
      lockfileSha256: 'ff0cc82b4d74074d336de924d8fa57b24fb4b45ec04488c851ab3d8ea4a72505',
      dependencies: {
        '@zama-fhe/sdk': {
          version: '3.7.1',
          integrity: 'sha512-TDW76u6Tqu+/6tpwqJ3/fw2ZdUC/KAZ1WctuzDkncABbg0mOkM3xFyPyfsI7hfS6f4FnwdZKNlu0F4VdTVvJpg==',
        },
      },
      wasm: {
        sha256: 'dd349c2e34834527890a80e1b70bf5ee57a02aabb7f65e32a1bca654db9201ec',
      },
    },
    browser: {
      egressOrigins: ['http://127.0.0.1:<ephemeral>'],
    },
  };
  assert.doesNotThrow(() => assertSanitizedReceipt(clean));

  for (const key of ['clientKey', 'secretKey', 'privateKey', 'mnemonic', 'seedPhrase', 'ciphertext', 'rawProof', 'bytes', 'password', 'cookie', 'token']) {
    assert.throws(() => assertSanitizedReceipt({ ...clean, [key]: 'x' }), /sensitive key/i);
  }
  assert.throws(() => assertSanitizedReceipt({ ...clean, note: 'A'.repeat(200) }), /oversized/i);
  assert.throws(() => assertSanitizedReceipt({ ...clean, note: '0x' + 'ab'.repeat(32) }), /secret material/i);
  assert.throws(() => assertSanitizedReceipt({ ...clean, browser: { egressOrigins: ['http://127.0.0.1:44444'] } }), /ephemeral/i);

  // M-5: generic strings across any field must not leak home/Users paths or raw loopback ports
  assert.throws(() => assertSanitizedReceipt({ ...clean, reason: '/home/alice/secret' }), /local home|path/i);
  assert.throws(() => assertSanitizedReceipt({ ...clean, reason: '/Users/bob/wallet' }), /local home|path/i);
  assert.throws(() => assertSanitizedReceipt({ ...clean, reason: 'C:\\Users\\alice\\key' }), /local home|path/i);
  assert.throws(() => assertSanitizedReceipt({ ...clean, reason: 'connect http://127.0.0.1:41234' }), /ephemeral|loopback/i);
  const winRedacted = sanitizeDiagnostic('Error in C:\\Users\\alice\\repo\\foo');
  assert.doesNotMatch(winRedacted, /alice/i);
});
