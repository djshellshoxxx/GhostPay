// node --test scripts/qualification/tor-recovery/scenarios.keys.test.mjs
//
// Recovery scenarios for key material: the seller keystore and the spec 18 stealth exports, recovered with the
// independent script scripts/recovery/stealth-export-recover.mjs (owned by #931) used strictly as a black box in a
// network-less sandbox. Node on Linux only; synthetic keys only; none of this ran in Tor Browser.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fixtureSet } from './lib/context.mjs';
import { CLASS, record } from './lib/evidence.mjs';
import { runRecover, vendorRecoveryKit } from './lib/recover-cli.mjs';
import { makeSandbox, repoRoot } from './lib/sandbox.mjs';
import { decryptSellerKeystore, wipe } from '../../recovery/stealth-export-recover.mjs';

const fx = await fixtureSet();
const boxes = [];
const newBox = () => {
  const box = makeSandbox();
  boxes.push(box);
  return box;
};
after(() => boxes.forEach((b) => b.cleanup()));
const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const announcementArgs = (entries) => entries.flatMap((e) => ['--scan-announcement', JSON.stringify(e.announcement)]);
const REFUSAL = (code, message) => `error: ${code}: ${message}\n`;
const WRONG = REFUSAL('wrongPassphraseOrModified', 'wrong passphrase, or the file was modified');
const keystore = fx.vectorKeystore;
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

/** Recovered one-time keys by address from a script run that used --reveal-private-keys. */
function recovered(run) {
  const out = JSON.parse(run.stdout.toString());
  const list = out.announcements ?? out.payments ?? [];
  return new Map(list.filter((e) => e.owned !== false).map((e) => [e.stealthAddress, e.privateKey]));
}
const wanted = new Map(fx.spec18.expected.map((e) => [e.stealthAddress, e.privateKey]));

for (const [id, name, emulates] of [
  ['SC-01k', 'complete browser storage loss', 'no browser state at all; only the keystore file and its passphrase'],
  ['SC-02k', 'browser restart', 'a new process with no memory of the previous one'],
  ['SC-03k', 'New Identity', 'all browser state cleared; nothing of the old session exists'],
  ['SC-04k', 'new installation on a new profile and home directory', 'fresh HOME, TMPDIR, working directory and environment'],
]) {
  test(`${id} ${name}: the seller keystore alone recovers every vector payment key, offline, writing nothing`, async () => {
    const box = newBox();
    const run = await runRecover(box, {
      file: keystore.path, passphrase: keystore.passphrase, args: [...announcementArgs(fx.spec18.expected), '--reveal-private-keys'], strace: 'network,file',
    });
    assert.equal(run.status, 0, run.stderr.toString());
    assert.equal(run.method.netns, true, 'the run must be inside the network-less namespace');
    assert.deepEqual(run.trace.external, [], 'no non-local endpoint was attempted');
    assert.equal(run.trace.inetSockets, 0);
    assert.deepEqual(run.trace.writes.filter((w) => !w.path.startsWith('/dev/')), [], 'nothing was written anywhere');
    assert.deepEqual([run.changes.home, run.changes.tmp, run.changes.cwd], [0, 1, 2].map(() => ({ added: [], changed: [], removed: [] })));
    assert.deepEqual(recovered(run), wanted, 'every recovered one-time private key equals the published vector key');
    const out = JSON.parse(run.stdout.toString());
    assert.equal(out.metaAddress, keystore.meta.metaAddress);
    assert.ok(!run.stdout.toString().includes(keystore.secrets.spendingKey.slice(2)) && !run.stdout.toString().includes(keystore.secrets.viewingKey.slice(2)), 'master keys are never printed');
    record(id, {
      scenario: name, emulates, classification: CLASS.node, networkDenied: run.method.netns, netMethod: 'unshare -rn + strace -f -e trace=network,file',
      outcome: 'all 4 vector payment keys recovered offline from the keystore alone; no file written; master keys not printed', elapsedMs: run.elapsedMs,
      requires: 'the announcements (ephemeral public keys); these come from chain data or from a spec 18 export, not from the keystore',
    });
  });
}

test('SC-05k/06k missing and outdated records: exports that omit or predate payments cannot say so; the master key recovers them from chain announcements', async () => {
  const box = newBox();
  const run = (file, extra = []) => runRecover(box, { file, passphrase: fx.spec18.passphrase, args: ['--expected-chain', String(fx.spec18.chainId), '--reveal-private-keys', ...extra] });
  const all = await run(fx.spec18.paths.allDiscovered);
  const some = await run(fx.spec18.paths.selected);
  const one = await run(fx.spec18.paths.single);
  const lie = await run(fx.spec18.paths.understated);
  for (const r of [all, some, one, lie]) assert.equal(r.status, 0, r.stderr.toString());
  assert.equal(recovered(all).size, 4);
  assert.equal(recovered(some).size, 3);
  assert.equal(recovered(one).size, 1);
  assert.equal(recovered(lie).size, 1);
  const header = (r) => { const o = JSON.parse(r.stdout.toString()); return { scope: o.scope, count: o.count }; };
  assert.deepEqual(header(some), { scope: 'selected', count: 3 });
  assert.deepEqual(header(lie), { scope: 'all-discovered', count: 1 }, 'a file that understates its own contents is internally consistent and accepted');
  // The omitted payment is absent from the selected file...
  assert.ok(!recovered(some).has(fx.spec18.omittedFromSelected.stealthAddress));
  // ...and is recovered from the master backup plus its public announcement, with no other input.
  const master = await runRecover(box, { file: fx.spec18.paths.master, passphrase: fx.spec18.passphrase, args: [...announcementArgs(fx.spec18.expected), '--reveal-private-keys'] });
  assert.equal(master.status, 0, master.stderr.toString());
  assert.deepEqual(recovered(master), wanted);
  for (const r of [all, some, one, lie, master]) assert.doesNotMatch(r.stdout.toString(), /\b(complete(?:ly|ness)?|all payments|nothing (?:is )?missing)\b/i, 'the script must not claim completeness');
  record('SC-05k', {
    scenario: 'missing local records and outdated exports, spec 18', classification: CLASS.node,
    outcome: 'selected (3 of 4), single (1 of 4) and an understated all-discovered (1 of 4) export all decode cleanly with consistent counts; none can reveal what it omits; master key + announcements recover all 4',
    completenessSource: 'chain announcements scanned with the master (viewing) key: requires network access to public chain data (broadcast is a separate, later step)',
  });
});

test('SC-05k-G2 gap (OPEN, todo): owner PR 931 (scripts/recovery/stealth-export-recover.mjs) must say that the all-discovered label is the exporter\'s statement; it is a todo here because this branch does not own that script', { todo: 'owner #931 (C04, scripts/recovery/stealth-export-recover.mjs): add a note to keypair output that scope is the exporter\'s statement and not an authenticated inventory; the file is outside this branch\'s paths; remove this todo option when #931 lands the note' }, async () => {
  const box = newBox();
  const lie = await runRecover(box, { file: fx.spec18.paths.understated, passphrase: fx.spec18.passphrase });
  const out = JSON.parse(lie.stdout.toString());
  assert.match(`${out.note} ${out.verified}`, /not (?:an )?(?:authenticated )?(?:inventory|proof of completeness)|may not (?:be|include)/i);
});

test('SC-07k incorrect passphrase and hostile parameters: one fixed refusal, nothing printed, bounded time and memory', async () => {
  const box = newBox();
  const text = readFileSync(keystore.path, 'utf8');
  const file = (name, content) => {
    const path = join(box.root, name);
    writeFileSync(path, content);
    return path;
  };
  const wrong = await runRecover(box, { file: keystore.path, passphrase: `${keystore.passphrase}-x`, trackPeakRss: true });
  const tamper = JSON.parse(text);
  tamper.ciphertext = tamper.ciphertext.slice(0, 20) + (tamper.ciphertext[20] === '0' ? '1' : '0') + tamper.ciphertext.slice(21);
  const tampered = await runRecover(box, { file: file('tampered.json', JSON.stringify(tamper, null, 2)), passphrase: keystore.passphrase, trackPeakRss: true });
  const good = await runRecover(box, { file: keystore.path, passphrase: keystore.passphrase, trackPeakRss: true });
  assert.equal(good.status, 0);
  for (const r of [wrong, tampered]) {
    assert.equal(r.status, 1);
    assert.equal(r.stdout.length, 0, 'nothing on stdout');
    assert.equal(r.stderr.toString(), WRONG, 'wrong passphrase and tampering are indistinguishable');
  }
  const hostile = [];
  for (const [label, mutate, code] of [
    ['N = 2^30', (o) => { o.kdfParams.N = 2 ** 30; }, 'invalidFile'],
    ['r = 1024', (o) => { o.kdfParams.r = 1024; }, 'invalidFile'],
    ['p = 1000', (o) => { o.kdfParams.p = 1000; }, 'invalidFile'],
    ['N not a power of two', (o) => { o.kdfParams.N = 100_000; }, 'invalidFile'],
    ['unknown version', (o) => { o.v = 2; }, 'unsupportedVersion'],
  ]) {
    const o = JSON.parse(text);
    mutate(o);
    const r = await runRecover(box, { file: file(`${label.replace(/\W+/g, '-')}.json`, JSON.stringify(o, null, 2)), passphrase: keystore.passphrase, trackPeakRss: true });
    assert.equal(r.status, 1, label);
    assert.equal(r.stdout.length, 0, label);
    assert.match(r.stderr.toString(), new RegExp(`^error: ${code}:`), label);
    assert.ok(r.elapsedMs < 2500, `${label}: refused before any key derivation (${r.elapsedMs} ms)`);
    assert.ok(r.peakRssKb < 200 * 1024, `${label}: no large allocation (${r.peakRssKb} kB)`);
    hostile.push({ label, code, ms: r.elapsedMs, peakRssKb: r.peakRssKb });
  }
  const oversize = await runRecover(box, { file: file('big.json', `${text.trim().slice(0, -1)},"pad":"${'a'.repeat(9000)}"}`), passphrase: keystore.passphrase, trackPeakRss: true });
  assert.match(oversize.stderr.toString(), /^error: (tooLarge|invalidFile):/);
  assert.ok(wrong.peakRssKb < 700 * 1024, `a failed attempt peaks at ${wrong.peakRssKb} kB`);
  assert.ok(wrong.elapsedMs < 20_000);
  record('SC-07b', {
    scenario: 'incorrect passphrase, tampering and hostile KDF parameters, recovery script', classification: CLASS.node,
    outcome: 'wrong passphrase and ciphertext tampering give the identical single-line refusal; hostile cost parameters are refused before any key derivation',
    wrongPassphraseMs: wrong.elapsedMs, tamperedMs: tampered.elapsedMs, successfulMs: good.elapsedMs,
    peakRssKbWrongPassphrase: wrong.peakRssKb, peakRssKbSuccess: good.peakRssKb, hostile,
    noRateLimit: 'unlimited offline attempts; the brake is scrypt N=2^17 r=8 p=1 per attempt',
  });
});

test('SC-07c passphrase channel: argv and environment are never a passphrase source, and a refusal never echoes the passphrase', async () => {
  const box = newBox();
  const decoy = `${keystore.passphrase}`;
  const viaArgv = await runRecover(box, { file: keystore.path, args: [decoy] });
  assert.equal(viaArgv.status, 2);
  assert.equal(viaArgv.stdout.length, 0);
  assert.ok(!viaArgv.stderr.toString().includes(decoy), 'the usage error must not echo argv');
  assert.match(viaArgv.stderr.toString(), /^error: only one file may be given\n/);
  const viaEnv = await runRecover(box, { file: keystore.path, input: '', env: { GHOSTPAY_PASSPHRASE: decoy, PASSPHRASE: decoy, PASSWORD: decoy } });
  assert.equal(viaEnv.status, 2);
  assert.equal(viaEnv.stdout.length, 0);
  assert.match(viaEnv.stderr.toString(), /^error: no passphrase on standard input\n/);
  const wrong = `${decoy}-wrong`;
  const refused = await runRecover(box, { file: keystore.path, passphrase: wrong });
  for (const stream of [refused.stdout.toString(), refused.stderr.toString()]) assert.ok(!stream.includes(wrong) && !stream.includes(decoy));
  record('SC-07c', {
    scenario: 'passphrase channel, recovery script', classification: CLASS.node,
    outcome: 'a passphrase on argv is treated as a second file operand (exit 2, not echoed); passphrase environment variables are ignored (exit 2, no decrypt); a refused wrong passphrase is not echoed',
  });
});

test('SC-08k corrupted backup: every single-character change and every truncation of a real keystore is refused, never decoded to other keys', async () => {
  const vectors = JSON.parse(readFileSync(join(repoRoot, 'test-vectors/seller-keystore-v1.json'), 'utf8'));
  const text = vectors.files.valid.text;
  const original = await decryptSellerKeystore(text, vectors.passphrase);
  const originalKeys = `${Buffer.from(original.spendingKey).toString('hex')}:${Buffer.from(original.viewingKey).toString('hex')}`;
  wipe(original.spendingKey, original.viewingKey);
  const codes = {};
  let accepted = 0;
  const attempt = async (mutated) => {
    try {
      const r = await decryptSellerKeystore(mutated, vectors.passphrase);
      const same = `${Buffer.from(r.spendingKey).toString('hex')}:${Buffer.from(r.viewingKey).toString('hex')}` === originalKeys;
      wipe(r.spendingKey, r.viewingKey);
      assert.ok(same, 'a changed file decoded to different keys');
      accepted++;
    } catch (error) {
      if (error.name !== 'RecoveryError') throw error;
      codes[error.code] = (codes[error.code] ?? 0) + 1;
    }
  };
  const hexDigits = '0123456789abcdef';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const replacement = hexDigits.includes(c) && /^[0-9a-f]+$/.test(text.slice(Math.max(0, i - 3), i + 4)) ? hexDigits[(hexDigits.indexOf(c) + 1) % 16] : String.fromCharCode(c.charCodeAt(0) ^ 1);
    await attempt(text.slice(0, i) + replacement + text.slice(i + 1));
  }
  const flips = text.length;
  for (let keep = 0; keep < text.length; keep++) await attempt(text.slice(0, keep));
  const total = flips + text.length;
  const refused = Object.values(codes).reduce((a, b) => a + b, 0);
  assert.equal(refused + accepted, total);
  assert.equal(accepted, 0, 'no single-character change or truncation may be accepted');
  assert.ok(codes.wrongPassphraseOrModified > 100 && codes.invalidFile > 100, `mutations must reach both the parser and the authentication step: ${JSON.stringify(codes)}`);
  record('SC-08b', {
    scenario: 'corrupted keystore, exhaustive single-character flips and truncations (vector keystore at N=2^14)', classification: CLASS.node,
    cases: total, refused, accepted, refusalCodes: codes, outcome: 'every case refused with a fixed code; none decoded to other keys',
  });
});

test('SC-09k inventory: header-only inspection is explicitly unauthenticated, and the keystore carries no payment inventory at all', async () => {
  const box = newBox();
  const inspect = await runRecover(box, { file: keystore.path, args: ['--inspect'] });
  assert.equal(inspect.status, 0, inspect.stderr.toString());
  const out = JSON.parse(inspect.stdout.toString());
  assert.match(out.note, /not authenticated until the file is decrypted/);
  assert.deepEqual(Object.keys(out.header).sort(), ['cipher', 'kdf', 'metaAddress', 'signer', 'spendingPublicKey', 'version', 'viewingPublicKey']);
  const parsed = JSON.parse(readFileSync(keystore.path, 'utf8'));
  assert.deepEqual(Object.keys(parsed).sort(), ['cipher', 'ciphertext', 'iv', 'kdf', 'kdfParams', 'meta', 'v']);
  assert.equal(Buffer.from(parsed.ciphertext, 'hex').length, 258, 'fixed ciphertext size: it holds three keys and nothing else');
  record('SC-09b', {
    scenario: 'authenticated inventory, keystore and spec 18', classification: CLASS.node,
    outcome: 'seller keystore: three keys, no inventory; header (meta-address, signer) is bound into the AEAD but only verifiable by decrypting; --inspect says so. spec 18 keypair files carry scope and count labels chosen by the exporter; no file proves it lists every payment.',
  });
});

test('SC-10k interrupted recovery: killing the script at any moment prints no partial output, writes nothing, and a rerun gives the full result', async () => {
  const args = [...announcementArgs(fx.spec18.expected), '--reveal-private-keys'];
  const box = newBox();
  const baseline = await runRecover(box, { file: keystore.path, passphrase: keystore.passphrase, args });
  assert.equal(baseline.status, 0, baseline.stderr.toString());
  const delays = [0, 25, 60, 120, 200, 300, 400, 550, 700, 900];
  const results = [];
  for (const [i, delay] of delays.entries()) {
    const victim = newBox();
    const run = await runRecover(victim, { file: keystore.path, passphrase: keystore.passphrase, args, killAfterMs: delay, killSignal: i % 3 === 2 ? 'SIGTERM' : 'SIGKILL' });
    const finished = run.status === 0;
    if (!finished) assert.ok(run.signal !== null || run.status !== null, 'terminated by the signal');
    assert.ok(run.stdout.length === 0 || run.stdout.equals(baseline.stdout), `kill at ${delay} ms left partial output`);
    assert.deepEqual([run.changes.home, run.changes.tmp, run.changes.cwd], [0, 1, 2].map(() => ({ added: [], changed: [], removed: [] })), `kill at ${delay} ms left files`);
    const again = await runRecover(victim, { file: keystore.path, passphrase: keystore.passphrase, args });
    assert.equal(again.status, 0, again.stderr.toString());
    assert.ok(again.stdout.equals(baseline.stdout), 'the rerun must equal the uninterrupted result byte for byte');
    results.push({ delay, finished, stdoutBytes: run.stdout.length });
  }
  assert.ok(results.some((r) => !r.finished), 'at least one kill must land before completion or the test proves nothing');
  record('SC-10b', {
    scenario: 'interrupted recovery, recovery script', classification: CLASS.node,
    outcome: 'stdout is empty or the complete result; no file created in HOME, TMPDIR or cwd; rerun byte-identical to an uninterrupted run',
    kills: results, baselineMs: baseline.elapsedMs,
  });
});

test('SC-11k duplicate recovery attempts: sequential and concurrent runs give identical output and never change the input', async () => {
  const args = [...announcementArgs(fx.spec18.expected), '--reveal-private-keys'];
  const before = sha(keystore.path);
  const box = newBox();
  const sequential = [];
  for (let i = 0; i < 3; i++) sequential.push(await runRecover(box, { file: keystore.path, passphrase: keystore.passphrase, args }));
  const concurrent = await Promise.all([0, 1, 2].map(() => {
    const other = newBox();
    return runRecover(other, { file: keystore.path, passphrase: keystore.passphrase, args });
  }));
  for (const r of [...sequential, ...concurrent]) assert.equal(r.status, 0, r.stderr.toString());
  const outputs = new Set([...sequential, ...concurrent].map((r) => r.stdout.toString()));
  assert.equal(outputs.size, 1, 'six runs, one output');
  assert.equal(sha(keystore.path), before, 'the keystore file is never modified');
  assert.deepEqual(sequential[2].changes.home, { added: [], changed: [], removed: [] });
  record('SC-11b', {
    scenario: 'duplicate recovery attempts, recovery script', classification: CLASS.node,
    outcome: '3 sequential and 3 concurrent runs produced byte-identical output; input file hash unchanged; no state kept between runs',
    note: 'the script is read-only and stateless, so a repeated attempt cannot double-apply anything; spending the recovered keys is a separate user action',
  });
});

test('SC-12k separate computer: the script plus two vendored packages and the keystore recover the keys on a machine with nothing else', async () => {
  const box = newBox();
  const kitDir = join(box.root, 'carry');
  mkdirSync(kitDir);
  const script = vendorRecoveryKit(kitDir);
  cpSync(keystore.path, join(kitDir, 'ghostpay-keystore.json'));
  const flag = process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission';
  const run = await runRecover(box, {
    file: join(kitDir, 'ghostpay-keystore.json'), script, passphrase: keystore.passphrase, nodeFlags: [flag, `--allow-fs-read=${kitDir}`],
    args: [...announcementArgs(fx.spec18.expected), '--reveal-private-keys'], strace: 'file,process,network',
  });
  assert.equal(run.status, 0, run.stderr.toString());
  assert.deepEqual(recovered(run), wanted);
  const node = run.trace.accessedBy(/\/node$/);
  assert.ok(node.length > 20);
  const outside = node.filter((a) => [repoRoot, '/home/user/ghostpay', '/root/'].some((p) => a.path.startsWith(p)));
  assert.deepEqual(outside.map((a) => a.path), [], 'no read of the repository checkout or the invoking user profile');
  assert.deepEqual(run.trace.external, []);
  assert.ok(node.some((a) => a.path.startsWith(kitDir)));
  // Positive control: the same attribution must flag the repository when the script is run from it (otherwise the
  // empty `outside` list above would prove nothing).
  const inRepo = await runRecover(newBox(), { file: keystore.path, passphrase: keystore.passphrase, strace: 'file,process' });
  assert.equal(inRepo.status, 0, inRepo.stderr.toString());
  assert.ok(inRepo.trace.accessedBy(/\/node$/).some((a) => a.path.startsWith(repoRoot)), 'control run must be seen reading the repository');
  record('SC-12b', {
    scenario: 'recovery on a separate computer (emulated), recovery script', classification: CLASS.node,
    outcome: 'keys recovered with Node permission model limiting reads to the kit directory; no path under the repository or user profile opened',
    kit: 'stealth-export-recover.mjs + node_modules/@noble/{curves,hashes} + the keystore; requires Node >= 22 on the other machine',
    limitation: 'same physical machine and kernel (UNVERIFIED on a second computer); a person who has lost everything also needs Node and the two vendored packages: there is no single-file or browser-based key recovery tool in this base',
  });
});
