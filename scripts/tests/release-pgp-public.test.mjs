// Static public fixtures signed with a throwaway signing subkey. Ordinary tests
// need only the verifier. The existing offline integration suite also tests signing.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyDetachedSignature } from '../release/verify-release-core.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/release-pgp/', import.meta.url));
const payload = Buffer.from('GhostPay offline release verification fixture\n');
const primary = '05F509CB49B36B9D04CC170824F20684CB339635';
const skip = spawnSync('gpg', ['--version']).error?.code === 'ENOENT' && 'gpg not installed';

function verify(pgpKeysPath, overrides) {
  return verifyDetachedSignature({
    payloadBytes: payload,
    signaturePath: join(fixtures, 'payload.sig.asc'),
    pgpKeysPath,
    ...overrides,
  });
}

test('offline PGP authenticates pinned release bytes using the primary fingerprint', { skip }, () => {
  const key = join(fixtures, 'signer.asc');
  const result = verify(key);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.fingerprint, primary);
  const changed = Buffer.from(payload);
  changed[0] ^= 1;
  assert.match(verify(key, { payloadBytes: changed }).error, /signature verification failed/);
  assert.match(verify(join(fixtures, 'other.asc')).error, /signature verification failed/);
  assert.match(verify(key, { artifactDirs: [fixtures] }).error, /outside the artifact directory/);
  const expiredSignature = verify(key, { signaturePath: join(fixtures, 'expired-signature.asc') });
  assert.equal(expiredSignature.ok, false);
  assert.match(expiredSignature.error, /signature verification failed|expired/);
});

test('a valid signer followed by an unreadable certificate fails the whole import', { skip }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-incomplete-ring-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ring = join(dir, 'pins.asc');
  const truncated = '-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nxv8A\n-----END PGP PUBLIC KEY BLOCK-----\n';
  writeFileSync(ring, readFileSync(join(fixtures, 'signer.asc'), 'utf8') + truncated);
  const result = verify(ring);
  assert.equal(result.ok, false);
  assert.match(result.error, /PGP verification error/);
});

for (const encoding of ['armored', 'binary']) {
  test(`offline PGP merges ${encoding} certificate revisions before trusting a signer`, { skip }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'gp-keyring-test-'));
    try {
      const ring = join(dir, 'public-keys');
      function writeRing(names) {
        const blocks = names.map((name) => {
          const armor = readFileSync(join(fixtures, `${name}.asc`));
          if (encoding === 'armored') return armor;
          const decoded = spawnSync('gpg', ['--batch', '--homedir', dir, '--dearmor'], { input: armor });
          assert.equal(decoded.status, 0, decoded.stderr.toString());
          return decoded.stdout;
        });
        writeFileSync(ring, Buffer.concat(blocks));
      }

      writeRing(['other', 'signer', 'signer']);
      assert.equal(verify(ring).fingerprint, primary);
      for (const state of ['revoked', 'expired']) {
        for (const order of [[state], ['signer', state], [state, 'signer']]) {
          writeRing(order);
          const result = verify(ring);
          assert.equal(result.ok, false, order.join(', '));
          assert.match(result.error, new RegExp(state));
          assert.equal(result.revoked, state === 'revoked');
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
