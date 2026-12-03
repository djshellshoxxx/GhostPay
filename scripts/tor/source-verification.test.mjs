// Tor source authenticity: deploy/tor-static/verify-source.sh runs real gpg against
// synthetic throwaway keys (no network, no Tor key material). The Dockerfile wiring
// and the pinned fingerprints are asserted statically.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const verifier = fileURLToPath(new URL('../../deploy/tor-static/verify-source.sh', import.meta.url));
const dockerfilePath = fileURLToPath(new URL('../../deploy/tor-static/Dockerfile', import.meta.url));
const NAME = 'tor-0.4.9.17.tar.gz';
// Primary fingerprints from the Tor source repository README (see deploy/tor-static/README.md).
const PINNED = ['B74417EDDF22AC9F9E90F49142E86A2A11F48D36', '1C1BC007A9F607AA8152C040BEA7B180B1491921'];

const hasGpg = spawnSync('gpg', ['--version'], { encoding: 'utf8' }).status === 0;
if (!hasGpg && (process.env.CI || process.env.REQUIRE_GPG === '1')) {
  test('gpg is required in CI for the Tor source verification tests', () => assert.fail('gpg is not installed'));
}
const skip = hasGpg ? false : 'gpg unavailable locally; CI requires it';

function gpg(home, args, input) {
  const r = spawnSync('gpg', ['--batch', '--no-tty', '--homedir', home, ...args], { encoding: 'utf8', input });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
function newKey(home, name) {
  gpg(home, ['--passphrase', '', '--pinentry-mode', 'loopback', '--quick-generate-key', `${name} <${name}@example.invalid>`, 'ed25519', 'sign', '1d']);
  const colon = gpg(home, ['--with-colons', '--list-keys', name]);
  return colon.split('\n').find((line) => line.startsWith('fpr:')).split(':')[9];
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'ghostpay-tor-source-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'gnupg');
  spawnSync('mkdir', ['-m', '700', home]);
  const good = newKey(home, 'pinned-signer');
  const other = newKey(home, 'unpinned-signer');
  const bytes = Buffer.from('synthetic tarball bytes, not Tor');
  const sha = createHash('sha256').update(bytes).digest('hex');
  const f = { root, home, good, other, sha, archive: join(root, 'tor-source.tar.gz'), sums: join(root, 'sums'), sig: join(root, 'sums.asc') };
  await writeFile(f.archive, bytes);
  await writeFile(f.sums, `${sha}  ${NAME}\n`);
  return f;
}
function sign(f, key, target = f.sums, out = f.sig) {
  spawnSync('rm', ['-f', out]);
  gpg(f.home, ['--passphrase', '', '--pinentry-mode', 'loopback', '--local-user', key, '--detach-sign', '--armor', '--output', out, target]);
}
function verify(f, { fingerprints = [f.good], sha = f.sha, name = NAME, archive = f.archive } = {}) {
  return spawnSync('sh', [verifier, archive, name, sha, f.sums, f.sig, ...fingerprints], {
    encoding: 'utf8', env: { ...process.env, GNUPGHOME: f.home },
  });
}

test('a valid signature from a pinned primary key over the pinned hash and the archive bytes is accepted', { skip }, async (t) => {
  const f = await fixture(t);
  sign(f, f.good);
  const ok = verify(f);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, new RegExp(`signed by ${f.good}`));
  // Any one pinned signer suffices.
  assert.equal(verify(f, { fingerprints: [PINNED[0], f.good] }).status, 0);
});

function signAll(f, keys) {
  spawnSync('rm', ['-f', f.sig]);
  gpg(f.home, ['--passphrase', '', '--pinentry-mode', 'loopback', ...keys.flatMap((key) => ['--local-user', key]), '--detach-sign', '--armor', '--output', f.sig, f.sums]);
}
function revoke(f, key) {
  // gpg writes a revocation certificate for every generated key; its armor header is escaped with ':'.
  const cert = readFileSync(join(f.home, 'openpgp-revocs.d', `${key}.rev`), 'utf8').replace(/^:-----BEGIN/m, '-----BEGIN');
  gpg(f.home, ['--import'], cert);
}

test('a valid pinned signature is accepted when an unpinned co-signer key is absent (NO_PUBKEY)', { skip }, async (t) => {
  const f = await fixture(t);
  const cosigner = newKey(f.home, 'absent-cosigner');
  signAll(f, [f.good, cosigner]);
  gpg(f.home, ['--yes', '--delete-secret-and-public-key', cosigner]);
  const status = spawnSync('gpg', ['--batch', '--no-tty', '--homedir', f.home, '--status-fd', '1', '--verify', f.sig, f.sums], { encoding: 'utf8' });
  assert.match(status.stdout, /\[GNUPG:\] NO_PUBKEY /, 'the fixture really lacks the co-signer key');
  const ok = verify(f);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, new RegExp(`signed by ${f.good}`));
  // An absent co-signer never substitutes for the pinned signer.
  assert.equal(verify(f, { fingerprints: [cosigner] }).status, 1);
});

test('a signature by a revoked pinned key is refused, even alongside a valid unpinned co-signer', { skip }, async (t) => {
  const f = await fixture(t);
  signAll(f, [f.good, f.other]);
  assert.equal(verify(f).status, 0);
  revoke(f, f.good);
  const status = spawnSync('gpg', ['--batch', '--no-tty', '--homedir', f.home, '--status-fd', '1', '--verify', f.sig, f.sums], { encoding: 'utf8' });
  assert.match(status.stdout, /\[GNUPG:\] REVKEYSIG /, 'the fixture really revoked the pinned key');
  const refused = verify(f);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /no valid signature from a pinned/);
  // Another pinned signer that is not revoked still suffices.
  assert.equal(verify(f, { fingerprints: [f.good, f.other] }).status, 0);
  assert.match(verify(f, { fingerprints: [f.good, f.other] }).stdout, new RegExp(`signed by ${f.other}`));
});

test('a valid signature from an unpinned key is refused', { skip }, async (t) => {
  const f = await fixture(t);
  sign(f, f.other);
  const refused = verify(f);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /no valid signature from a pinned/);
  assert.equal(verify(f, { fingerprints: PINNED }).status, 1);
});

test('tampered checksum list, wrong pinned hash, tampered archive and wrong name are refused', { skip }, async (t) => {
  const f = await fixture(t);
  sign(f, f.good);
  assert.equal(verify(f).status, 0);

  await writeFile(f.sums, `${'0'.repeat(64)}  ${NAME}\n`);
  assert.match(verify(f, { sha: '0'.repeat(64) }).stderr, /no valid signature/, 'edited after signing');
  await writeFile(f.sums, `${f.sha}  ${NAME}\n`);

  const wrongPin = verify(f, { sha: '1'.repeat(64) });
  assert.equal(wrongPin.status, 1);
  assert.match(wrongPin.stderr, /does not match the pinned SHA-256/);

  const tampered = join(f.root, 'tampered.tar.gz');
  await writeFile(tampered, 'different bytes');
  const bad = verify(f, { archive: tampered });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /archive does not match/);

  const renamed = verify(f, { name: 'tor-0.4.9.16.tar.gz' });
  assert.equal(renamed.status, 1);
  assert.match(renamed.stderr, /does not match the pinned SHA-256/);
});

test('a validly signed list with extra entries is refused', { skip }, async (t) => {
  const f = await fixture(t);
  await writeFile(f.sums, `${f.sha}  ${NAME}\n${'2'.repeat(64)}  other.tar.gz\n`);
  sign(f, f.good);
  const result = verify(f);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /exactly one entry/);
});

test('a missing, empty or linked signature and malformed arguments fail closed', { skip }, async (t) => {
  const f = await fixture(t);
  sign(f, f.good);
  await writeFile(f.sig, '');
  assert.equal(verify(f).status, 1);
  await rm(f.sig);
  assert.equal(verify(f).status, 1);
  sign(f, f.good, f.sums, join(f.root, 'real.asc'));
  await symlink(join(f.root, 'real.asc'), f.sig);
  assert.match(verify(f).stderr, /missing or is a link/);
  for (const bad of ['b74417eddf22ac9f9e90f49142e86a2a11f48d36', 'B74417ED', `${f.good} --evil`, '']) {
    const result = verify(f, { fingerprints: [bad] });
    assert.equal(result.status, 1, bad);
  }
  assert.equal(verify(f, { fingerprints: [] }).status, 1);
  assert.equal(verify(f, { sha: 'ABC' }).status, 1);
  for (const name of ['../tor.tar.gz', 'a b', '$(id)', '']) assert.equal(verify(f, { name }).status, 1, name);
});

test('the Dockerfile verifies the pinned signature before extraction and pins both keys over HTTPS', async () => {
  const dockerfile = await readFile(dockerfilePath, 'utf8');
  assert.ok(dockerfile.indexOf('verify-source.sh tor-source.tar.gz') < dockerfile.indexOf('tar --extract'));
  assert.ok(dockerfile.indexOf('COPY verify-source.sh') < dockerfile.indexOf('verify-source.sh tor-source.tar.gz'));
  for (const fingerprint of PINNED) assert.equal(dockerfile.split(fingerprint).length - 1, 2, `${fingerprint}: fetched, then passed to the verifier`);
  assert.match(dockerfile, /gnupg/);
  assert.ok(dockerfile.includes('tor-0.4.9.17.tar.gz.sha256sum.asc'));
  assert.ok(dockerfile.includes('ff372c41ee7013557fe5b7acd96c909950b27a7959c59fcb87c02591682fabe2'));
  assert.doesNotMatch(dockerfile, /http:\/\/|--insecure|\s-k\s|--no-check|keyserver|gpg[^\n]*--(?:trust|always-trust|no-verify)/i);
  // gnupg is a build-stage tool only; the runtime stage must not gain it or the verifier.
  const runtime = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '));
  assert.doesNotMatch(runtime, /gnupg|verify-source|keys\.openpgp/);
});

test('the signed Tor keys and their provenance are documented with the verified outcome', async () => {
  const readme = await readFile(fileURLToPath(new URL('../../deploy/tor-static/README.md', import.meta.url)), 'utf8');
  const thirdParty = await readFile(fileURLToPath(new URL('../../THIRD_PARTY.md', import.meta.url)), 'utf8');
  for (const fingerprint of PINNED) {
    assert.ok(readme.includes(fingerprint), `README documents ${fingerprint}`);
    assert.ok(thirdParty.includes(fingerprint), `THIRD_PARTY documents ${fingerprint}`);
  }
  assert.doesNotMatch(readme, /No local upstream signature verification is claimed/);
});
