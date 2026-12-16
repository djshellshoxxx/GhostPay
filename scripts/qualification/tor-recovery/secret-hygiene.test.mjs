// node --test scripts/qualification/tor-recovery/secret-hygiene.test.mjs
//
// B3.3 secret hygiene. Canary secrets (the fixture passphrases, master keys, payment private keys and decrypted
// journal values, in utf8/utf16/hex/base64/url/json encodings) are fed to the recovery tools, and every place a run
// could leave them is searched:
//   - stdout and stderr,
//   - the sandbox HOME, TMPDIR and working directory after the run (file names, link targets and bytes),
//   - every payload the traced process wrote to a file (strace -f -y, write/writev/pwrite64), and
//   - for the reader, the whole Chromium profile.
// Each negative result is paired with a positive control that proves the same scan finds a canary when it is there.
// NOT scanned: process memory, swap, core dumps, the kernel page cache, terminal scrollback, shell history, and writes
// larger than strace's 1 MiB capture limit (counted and reported). Node and Chromium on Linux; not Tor Browser.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { scanBuffer, scanTreeDetailed, snapshotTree } from './lib/canary.mjs';
import { fixtureSet } from './lib/context.mjs';
import { CLASS, record } from './lib/evidence.mjs';
import { fixtureCanaries } from './lib/hygiene.mjs';
import { runReader } from './lib/reader-driver.mjs';
import { runRecover } from './lib/recover-cli.mjs';
import { makeSandbox, runSandboxed } from './lib/sandbox.mjs';

const fx = await fixtureSet();
const canaries = fixtureCanaries(fx);
const everything = Object.values(canaries).flat();
const boxes = [];
const newBox = () => {
  const box = makeSandbox();
  boxes.push(box);
  return box;
};
after(() => boxes.forEach((b) => b.cleanup()));

const vector = fx.vectorKeystore;
const announcementArgs = fx.spec18.expected.flatMap((e) => ['--scan-announcement', JSON.stringify(e.announcement)]);
const names = (hits) => hits.map((h) => `${h.label}/${h.variant}`);

/** Everything one traced run could have left behind, scanned for `watch`. */
function leaks(box, run, watch) {
  const found = {
    stdout: names(scanBuffer(run.stdout, watch)),
    stderr: names(scanBuffer(run.stderr, watch)),
    fileWrites: run.trace.fileWriteEvents().flatMap((e) => names(scanBuffer(e.data, watch)).map((n) => `${n} -> ${e.target}`)),
    trees: ['home', 'tmp', 'cwd'].flatMap((where) => scanTreeDetailed(box[where], watch).hits.map((h) => `${h.label}/${h.variant} in ${where}/${h.path}`)),
  };
  return found;
}
/** Chromium's crash-reporter directory is the only thing it creates in HOME besides the profile; it must hold no dump. */
const BROWSER_OWN = /^(?:profile(?:\/|$)|\.config(?:\/google-chrome-for-testing(?:\/Crash Reports(?:\/(?:attachments|completed|new|pending|settings\.dat))?)?)?$)/;
const outsideProfile = (run) => run.changes.home.added.filter((p) => !BROWSER_OWN.test(p));
const dumps = (box) => ['home', 'tmp', 'cwd'].flatMap((where) => [...snapshotTree(box[where]).keys()].filter((p) => /\.(?:dmp|dump|core)$|(?:^|\/)core(?:\.\d+)?$/.test(p)));
const treeStats = (box) => ['home', 'tmp', 'cwd'].map((where) => scanTreeDetailed(box[where], []));

test('HYG-00 control: each scan stage finds a canary that is really there', async () => {
  const box = newBox();
  const watch = [...canaries.paymentKeys];
  const run = await runRecover(box, { file: vector.path, passphrase: vector.passphrase, args: [...announcementArgs, '--reveal-private-keys'], strace: 'write', fdPaths: true });
  assert.equal(run.status, 0, run.stderr.toString());
  const found = leaks(box, run, watch);
  assert.equal(new Set(found.stdout.map((n) => n.split('/')[0])).size, 4, 'all four revealed payment keys are found on stdout');
  const echoed = run.trace.writeEvents.filter((e) => scanBuffer(e.data, watch).length > 0);
  assert.ok(echoed.length > 0 && echoed.every((e) => e.fd === 1), 'the traced write payloads carry them on descriptor 1 only');
  assert.ok(echoed.every((e) => e.kind !== 'file'), 'and that descriptor is not a file');
  // A file write, if one happened, would be caught: plant one and rescan with the same functions.
  const code = `require('node:fs').writeFileSync(process.env.TMPDIR + '/planted', ${JSON.stringify(canaries.paymentKeys[0].value)})`;
  const planted = await runSandboxed({ sandbox: box, command: process.execPath, args: ['-e', code], strace: 'write', fdPaths: true });
  assert.equal(planted.status, 0, planted.stderr.toString());
  const hit = leaks(box, planted, watch);
  assert.equal(hit.fileWrites.length, 1, 'a planted write of a canary to a file is reported by the trace scan');
  assert.equal(hit.trees.length, 1, 'and by the directory scan');
});

test('HYG-01 recovery script, default run: no passphrase, master key, payment key or record value appears anywhere', async () => {
  const box = newBox();
  const run = await runRecover(box, { file: vector.path, passphrase: vector.passphrase, args: announcementArgs, strace: 'file,write', fdPaths: true });
  assert.equal(run.status, 0, run.stderr.toString());
  const found = leaks(box, run, everything);
  assert.deepEqual(found, { stdout: [], stderr: [], fileWrites: [], trees: [] });
  assert.deepEqual(run.trace.fileWriteEvents().filter((e) => !e.target.startsWith('/dev/')), [], 'not a single byte was written to a file');
  assert.equal(run.trace.truncatedWrites, 0, 'no write exceeded the capture limit');
  const parsed = JSON.parse(run.stdout.toString());
  assert.equal(parsed.announcements.length, 4);
  assert.ok(parsed.announcements.every((a) => a.owned === true && a.privateKey === undefined), 'ownership is reported without the key');
  record('HYG-01', {
    scenario: 'secret hygiene, recovery script default run', classification: CLASS.node,
    canaries: everything.length, scanned: ['stdout', 'stderr', 'file write payloads (strace -f -y, 1 MiB capture)', 'HOME, TMPDIR and cwd after the run'],
    fileWrites: run.trace.fileWriteEvents().length, writeEvents: run.trace.writeEvents.length, truncatedWrites: run.trace.truncatedWrites,
    outcome: 'zero hits; the script wrote no file; ownership reported without printing any key',
  });
});

test('HYG-02 recovery script with --reveal-private-keys: payment keys appear on stdout only; the master keys, signing key and passphrase appear nowhere', async () => {
  const box = newBox();
  const run = await runRecover(box, { file: vector.path, passphrase: vector.passphrase, args: [...announcementArgs, '--reveal-private-keys'], strace: 'file,write', fdPaths: true });
  assert.equal(run.status, 0, run.stderr.toString());
  const neverPrinted = [...canaries.passphrases, ...canaries.masterKeys, ...canaries.records];
  assert.deepEqual(leaks(box, run, neverPrinted), { stdout: [], stderr: [], fileWrites: [], trees: [] });
  const payment = leaks(box, run, canaries.paymentKeys);
  assert.equal(new Set(payment.stdout.map((n) => n.split('/')[0])).size, 4, 'the revealed payment keys are on stdout, as requested');
  assert.deepEqual([payment.stderr, payment.fileWrites, payment.trees], [[], [], []], 'and nowhere else');
  const out = JSON.parse(run.stdout.toString());
  assert.deepEqual(Object.keys(out).sort(), ['announcements', 'format', 'metaAddress', 'note', 'signer', 'spendingPublicKey', 'verified', 'viewingPublicKey']);
  assert.match(out.note, /Seller keys are never printed/);
  record('HYG-02', {
    scenario: 'secret hygiene, --reveal-private-keys', classification: CLASS.node,
    outcome: 'the 4 payment keys are on stdout only (positive control for the scan); master keys, signing key and passphrase absent from every scanned place',
    note: 'a revealed payment key is a bearer secret for that one address; whoever holds stdout holds it. The usage text warns about viewing-key holders and payers.',
  });
});

test('HYG-03 recovery script failures never echo what the user typed or the decrypted material', async () => {
  const box = newBox();
  const wrong = `${vector.passphrase}-typo`;
  const text = vector.text;
  const tampered = JSON.parse(text);
  tampered.ciphertext = `${tampered.ciphertext.slice(0, 40)}${tampered.ciphertext[40] === 'a' ? 'b' : 'a'}${tampered.ciphertext.slice(41)}`;
  const tamperedPath = join(box.root, 'tampered.json');
  writeFileSync(tamperedPath, JSON.stringify(tampered, null, 2));
  const watch = [...everything, { label: 'typed.wrong', value: wrong }];
  const runs = [
    await runRecover(box, { file: vector.path, passphrase: wrong, strace: 'file,write', fdPaths: true }),
    await runRecover(box, { file: tamperedPath, passphrase: vector.passphrase, strace: 'file,write', fdPaths: true }),
    await runRecover(box, { file: box.root, passphrase: vector.passphrase, strace: 'file,write', fdPaths: true }),
    await runRecover(box, { file: join(box.root, 'missing.json'), passphrase: vector.passphrase, strace: 'file,write', fdPaths: true }),
  ];
  assert.deepEqual(runs.map((r) => r.status), [1, 1, 2, 2]);
  const hits = runs.map((r) => leaks(box, r, watch));
  for (const found of hits) assert.deepEqual(found, { stdout: [], stderr: [], fileWrites: [], trees: [] });
  record('HYG-03', {
    scenario: 'secret hygiene, failure paths of the recovery script', classification: CLASS.node,
    cases: ['wrong passphrase', 'tampered ciphertext', 'path is a directory', 'file missing'], statuses: runs.map((r) => r.status),
    outcome: 'zero hits for the typed passphrase, the right passphrase and every key in stdout, stderr, file writes and directories',
  });
});

test('HYG-04 reader: passphrases and decrypted journal values reach no file, in the profile or anywhere else, after a wrong and a right passphrase', async () => {
  const box = newBox();
  const wrong = `${fx.journal.passphrase}-typo`;
  const watch = [...everything, { label: 'typed.wrong', value: wrong }];
  const { run, result } = await runReader(box, {
    html: fx.reader.path, strace: 'file,write', fdPaths: true,
    actions: [
      { type: 'open', label: 'wrong', file: fx.journal.paths.newer, passphrase: wrong },
      { type: 'open', label: 'right', file: fx.journal.paths.newer, passphrase: fx.journal.passphrase },
    ],
  });
  assert.equal(run.status, 0, run.stderr.toString());
  const [refused, opened] = result.results;
  assert.match(refused.status, /^Unable to open this journal\./);
  assert.match(opened.status, /^Journal opened\./);
  assert.equal(refused.passphraseValue, '');
  assert.equal(opened.passphraseValue, '', 'the passphrase field is cleared after every attempt');
  // Positive control: the decrypted values ARE on the page and in the harness stdout, so the scan can see them.
  const onPage = names(scanBuffer(run.stdout, canaries.records));
  assert.ok(onPage.length >= 3, `decrypted record values must be visible to the scan where they legitimately are: ${onPage}`);
  const found = {
    stderr: names(scanBuffer(run.stderr, watch)),
    passphraseOnStdout: names(scanBuffer(run.stdout, [...canaries.passphrases, { label: 'typed.wrong', value: wrong }])),
    fileWrites: run.trace.fileWriteEvents().flatMap((e) => names(scanBuffer(e.data, watch)).map((n) => `${n} -> ${e.target}`)),
    trees: ['home', 'tmp', 'cwd'].flatMap((where) => scanTreeDetailed(box[where], watch).hits.map((h) => `${h.label}/${h.variant} in ${where}/${h.path}`)),
  };
  assert.deepEqual(found, { stderr: [], passphraseOnStdout: [], fileWrites: [], trees: [] });
  assert.deepEqual(result.probe, [], 'no storage, clipboard, download or network API was touched');
  assert.deepEqual(outsideProfile(run), [], 'nothing but the profile and the crash-reporter directory was created in HOME (no download)');
  assert.deepEqual(dumps(box), [], 'no crash dump or core file, which would hold process memory');
  const stats = treeStats(box);
  const files = stats.reduce((n, s) => n + s.files, 0);
  const bytes = stats.reduce((n, s) => n + s.bytes, 0);
  assert.ok(files > 10, `the profile must be non-trivial for the scan to mean anything (${files} files)`);
  record('HYG-04', {
    scenario: 'secret hygiene, offline reader (wrong passphrase then right passphrase)', classification: CLASS.chromium, browser: result.browserVersion,
    canaries: watch.length, filesScanned: files, bytesScanned: bytes, fileWriteEvents: run.trace.fileWriteEvents().length, truncatedWrites: run.trace.truncatedWrites,
    decryptedValuesVisibleOnPage: onPage.length, passphraseFieldAfterAttempts: ['', ''],
    outcome: 'zero hits for either passphrase or any decrypted record value in the profile, HOME, TMPDIR, cwd and every file write payload; the values appear only on the page',
    limitation: 'the page itself legitimately shows decrypted values; screen capture, shoulder surfing and browser memory are outside the check',
  });
});

test('HYG-05 reader produces no unencrypted export: no download, clipboard or blob URL, and no file outside the profile', async () => {
  const box = newBox();
  const { run, result } = await runReader(box, {
    html: fx.reader.path, strace: 'file', fdPaths: true,
    actions: [{ type: 'open', label: 'newer', file: fx.journal.paths.newer, passphrase: fx.journal.passphrase }],
  });
  assert.equal(run.status, 0, run.stderr.toString());
  assert.deepEqual(result.probe, []);
  assert.deepEqual(outsideProfile(run), []);
  assert.deepEqual(dumps(box), []);
  assert.deepEqual(run.changes.cwd, { added: [], changed: [], removed: [] });
  const created = run.trace.writes.filter((w) => /\.(?:txt|json|csv|pdf|png)$/i.test(w.path) && !w.path.startsWith(`${box.home}/profile/`) && !w.path.startsWith('/dev/'));
  assert.deepEqual(created, [], 'the browser created no document-like file outside its profile');
  record('HYG-05', {
    scenario: 'no unencrypted export from the reader', classification: CLASS.chromium,
    outcome: 'no download or clipboard API call; no new file in HOME outside the profile or in the working directory',
  });
});
