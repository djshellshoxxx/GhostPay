// node --test scripts/qualification/tor-recovery/scenarios.journal.faults.test.mjs
//
// Fault scenarios for the payment-attempt journal reader: wrong passphrase, corruption, what the format can prove,
// interrupted and repeated recovery, and recovery on a clean machine. Chromium/Node on Linux only: none of it is Tor
// Browser evidence. Fixtures are synthetic and made by the application's own exporter.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { scanTreeDetailed } from './lib/canary.mjs';
import { fixtureSet } from './lib/context.mjs';
import { CLASS, record } from './lib/evidence.mjs';
import { JOURNAL_DOMAIN, oracleOpen } from './lib/journal-oracle.mjs';
import { MESSAGES, viewFromDom, viewFromPlaintext } from './lib/journal-view.mjs';
import { loadOpenJournalBackup } from './lib/library-bundle.mjs';
import { runReader } from './lib/reader-driver.mjs';
import { makeRng } from './lib/rng.mjs';
import { makeSandbox, reapStragglers, repoRoot } from './lib/sandbox.mjs';

const fx = await fixtureSet();
const pass = fx.journal.passphrase;
const base = fx.journal.files.older;
const body = base.slice(JOURNAL_DOMAIN.length);
const boxes = [];
const newBox = () => {
  const box = makeSandbox();
  boxes.push(box);
  return box;
};
after(() => boxes.forEach((b) => b.cleanup()));
const open = (label, file, passphrase = pass, extra = {}) => ({ type: 'open', label, file, passphrase, ...extra });
const flip = (text, at) => text.slice(0, at) + (text[at] === '0' ? '1' : '0') + text.slice(at + 1);
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const expectedNewer = viewFromPlaintext(await oracleOpen(fx.journal.files.newer, pass));

test('SC-07 incorrect passphrase and damaged files: one generic refusal, no evidence, no lockout, one bounded key derivation per attempt', async () => {
  const box = newBox();
  const cases = [
    // KDF-reaching: the file has the right shape, so one scrypt runs and the authentication tag decides.
    ['wrong passphrase', base, 'a different passphrase of enough length', 'kdf'],
    ['flipped salt', JOURNAL_DOMAIN + flip(body, 2), pass, 'kdf'],
    ['flipped IV', JOURNAL_DOMAIN + flip(body, 40), pass, 'kdf'],
    ['flipped ciphertext', JOURNAL_DOMAIN + flip(body, 100), pass, 'kdf'],
    ['flipped tag', JOURNAL_DOMAIN + flip(body, body.length - 2), pass, 'kdf'],
    ['dropped last byte', base.slice(0, -2), pass, 'kdf'],
    ['appended byte', `${base}00`, pass, 'kdf'],
    // Shape failures: refused before any key derivation.
    ['wrong prefix', `X${base.slice(1)}`, pass, 'fast'],
    ['cut to prefix plus 10 hex', base.slice(0, JOURNAL_DOMAIN.length + 10), pass, 'fast'],
    ['odd length', base.slice(0, -1), pass, 'fast'],
    ['non-hex body', `${JOURNAL_DOMAIN}${'zz'.repeat(60)}`, pass, 'fast'],
    ['plain text', 'hello world', pass, 'fast'],
  ];
  const actions = [];
  for (const [label, text, phrase] of cases) {
    const file = join(box.root, `${label.replace(/\W+/g, '-')}.txt`);
    writeFileSync(file, text);
    actions.push(open(label, file, phrase));
  }
  // Pre-checks that never read the file: empty file, oversize file, empty passphrase.
  const empty = join(box.root, 'zero.txt');
  const big = join(box.root, 'big.txt');
  writeFileSync(empty, '');
  writeFileSync(big, base + 'a'.repeat(1_100_000));
  actions.push(open('empty file', empty), open('oversize file (1.1 MiB)', big), open('empty passphrase', fx.journal.paths.older, '', { noSettle: true }));
  // After every failure above a correct open must still work: nothing locks, nothing is remembered.
  actions.push(open('correct after failures', fx.journal.paths.newer));
  const { run, result } = await runReader(box, { html: fx.reader.path, actions });
  assert.equal(run.status, 0, run.stderr.toString());
  const byLabel = new Map(result.results.map((r) => [r.label, r]));

  for (const [label, , , kind] of cases) {
    const state = byLabel.get(label);
    assert.equal(state.status, MESSAGES.refused, `${label}: every refusal uses the same message, so the page is not an oracle`);
    assert.deepEqual([state.articles.length, state.evidenceText, state.passphraseValue], [0, '', ''], `${label}: no evidence, passphrase cleared`);
    assert.ok(state.ms < 30_000, `${label}: cost per attempt is bounded (${state.ms} ms)`);
    assert.equal(kind === 'kdf' || kind === 'fast', true);
  }
  for (const label of ['empty file', 'oversize file (1.1 MiB)']) {
    assert.equal(byLabel.get(label).status, MESSAGES.precheck, `${label}: refused by the pre-check without decrypting`);
    assert.ok(byLabel.get(label).ms < 5000);
  }
  // The passphrase field is `required`: the browser itself blocks submission, so nothing is decrypted and no message appears.
  assert.deepEqual([byLabel.get('empty passphrase').status, byLabel.get('empty passphrase').articles.length], ['', 0]);
  const final = byLabel.get('correct after failures');
  assert.equal(final.status, MESSAGES.opened);
  assert.deepEqual(viewFromDom(final), expectedNewer, 'no lockout and no residue from the failed attempts');

  const kdfMs = cases.filter((c) => c[3] === 'kdf').map((c) => byLabel.get(c[0]).ms);
  const fastMs = cases.filter((c) => c[3] === 'fast').map((c) => byLabel.get(c[0]).ms);
  assert.ok(median(kdfMs) > 2 * median(fastMs), `wrong passphrase and tampering both pay for one key derivation (median ${median(kdfMs)} ms) while a non-journal file does not (${median(fastMs)} ms)`);
  // The oracle agrees on every refusal class.
  for (const [label, text, phrase, kind] of cases.filter((c) => c[3] === 'kdf').slice(0, 3)) {
    await assert.rejects(oracleOpen(text, phrase), /authentication/, label);
    assert.equal(kind, 'kdf');
  }
  record('SC-07a', {
    scenario: 'incorrect passphrase and damaged file, journal reader', classification: CLASS.chromium, readerSha256: fx.reader.sha256,
    outcome: 'identical generic refusal for 12 failure classes; pre-check message for empty and oversize files; an empty passphrase is blocked by the browser form validation; correct open still works afterwards',
    medianMsKdfReaching: median(kdfMs), medianMsShapeRefusal: median(fastMs), maxMs: Math.max(...result.results.map((r) => r.ms)),
    sideChannel: 'a file that is not shaped like a journal is refused several times faster than one that reaches the key derivation (see the medians); this reveals file shape, never passphrase correctness',
    noRateLimit: 'attempts are unlimited and offline; the only brake is one scrypt N=2^17 r=8 per attempt (~0.7 s Node, see medianMsKdfReaching in Chromium)',
  });
});

test('SC-08 corrupted backup: the application library, the node:crypto oracle and the file shape agree on every random corruption', async () => {
  const seed = fx.seed;
  const runs = Number(process.env.W3_RUNS ?? 40);
  const { openJournalBackup, dispose } = await loadOpenJournalBackup();
  const rng = makeRng(seed, 'sc08');
  const truth = await oracleOpen(base, pass);
  const hexDigits = '0123456789abcdef';
  const mutations = [
    () => { const at = JOURNAL_DOMAIN.length + rng.int(body.length); const d = rng.pick([...hexDigits].filter((c) => c !== base[at])); return { kind: 'flip', text: base.slice(0, at) + d + base.slice(at + 1) }; },
    () => ({ kind: 'truncate', text: base.slice(0, 1 + rng.int(base.length - 1)) }),
    () => ({ kind: 'append', text: base + rng.pick(['0', 'f', '\n', ' ', 'zz', '00', 'é']) }),
    () => { const at = rng.int(JOURNAL_DOMAIN.length); return { kind: 'prefix', text: base.slice(0, at) + String.fromCharCode(base.charCodeAt(at) ^ 1) + base.slice(at + 1) }; },
    () => { const at = rng.int(base.length); return { kind: 'insert', text: base.slice(0, at) + rng.pick(['\n', ' ', '0', 'g', 'A']) + base.slice(at) }; },
    () => ({ kind: 'drop-middle', text: base.slice(0, 80) + base.slice(80 + 2 * (1 + rng.int(8))) }),
  ];
  const outcomes = { accepted: 0, refused: 0 };
  const kinds = {};
  try {
    for (let i = 0; i < runs; i++) {
      const m = rng.pick(mutations)();
      const [fromLibrary, fromOracle] = await Promise.all([openJournalBackup(m.text, pass, 2 * 100_000 + 3), oracleOpen(m.text, pass)].map((p) => p.then((value) => ({ ok: true, value }), () => ({ ok: false }))));
      const context = `W3_SEED=${seed} run ${i} (${m.kind})`;
      assert.equal(fromLibrary.ok, fromOracle.ok, `library and oracle disagree on acceptance: ${context}`);
      if (fromLibrary.ok) {
        assert.equal(m.text, base, `a file that differs from the original was accepted: ${context}`);
        assert.equal(fromLibrary.value, truth);
        assert.equal(fromOracle.value, truth);
      }
      outcomes[fromLibrary.ok ? 'accepted' : 'refused']++;
      kinds[m.kind] = (kinds[m.kind] ?? 0) + 1;
    }
  } finally {
    dispose();
  }
  assert.equal(outcomes.refused > 0, true);
  record('SC-08a', {
    scenario: 'randomly corrupted journal export (library vs node:crypto oracle)', classification: CLASS.node, seed, runs, outcomes, kinds,
    outcome: 'every changed file refused by both implementations; plaintext never differs from the original when accepted',
  });
});

test('SC-09 inventory: the journal format authenticates its content only; no count, revision, time or manifest exists to prove completeness', async () => {
  const allowedRecordKeys = new Set(['id', 'key', 'chainId', 'account', 'kind', 'createdAt', 'status', 'hash', 'txDigest', 'nonce', 'replacements']);
  for (const [name, file] of Object.entries(fx.journal.files)) {
    const plain = JSON.parse(await oracleOpen(file, pass));
    assert.ok(Array.isArray(plain) && plain.length === 2 && plain.every(Array.isArray), `${name}: plaintext is exactly two lists`);
    for (const r of plain.flat()) assert.ok(Object.keys(r).every((k) => allowedRecordKeys.has(k)), `${name}: unexpected record field ${Object.keys(r)}`);
    assert.ok(file.startsWith(JOURNAL_DOMAIN) && /^[0-9a-f]+$/.test(file.slice(JOURNAL_DOMAIN.length)), `${name}: no header besides the fixed prefix`);
  }
  // Two authentic files of different content are structurally indistinguishable by freshness or completeness.
  const sizes = Object.fromEntries(Object.entries(fx.journal.files).map(([k, v]) => [k, v.length]));
  assert.ok(sizes.empty < sizes.older && sizes.older < sizes.newer);
  record('SC-09a', {
    scenario: 'authenticated inventory, journal', classification: CLASS.node,
    outcome: 'does not exist: the AEAD tag authenticates the plaintext bytes (two lists of attempt records) and the fixed prefix; there is no record count, revision, export time or manifest. An authentic older file is accepted exactly like a current one.',
    whatIsAuthenticated: 'integrity of the decrypted lists under the passphrase', whatIsNot: 'completeness, freshness, rollback, that the user still holds every file',
    exportSizesChars: sizes,
  });
});

test('SC-10 interrupted recovery: killing the browser mid-decryption leaves no secret on disk and the next run succeeds unchanged', async () => {
  const box = newBox();
  const canaries = [
    { label: 'passphrase', value: pass }, { label: 'account', value: fx.journal.values.account }, { label: 'hash', value: fx.journal.values.originalHash },
    { label: 'intent-key', value: fx.journal.values.submittedKey },
  ];
  const killed = await runReader(box, {
    html: fx.reader.path, profile: 'profile-kill', timeoutMs: 120_000,
    actions: [open('killed mid-open', fx.journal.paths.newer, pass, { announce: true })],
    killOnOutput: { pattern: /OPENING/, delayMs: 250 },
  });
  const why = () => `status=${killed.run.status} signal=${killed.run.signal} ms=${killed.run.elapsedMs} stdout=${JSON.stringify(killed.run.stdout.toString().slice(0, 200))} stderr=${JSON.stringify(killed.run.stderr.toString().slice(0, 600))}`;
  assert.equal(killed.run.signal, 'SIGKILL', `the whole process group was killed (${why()})`);
  assert.equal(killed.result, undefined, 'no result line: the run never finished');
  const stragglers = reapStragglers(box);
  const afterKill = scanTreeDetailed(box.root, canaries);
  assert.deepEqual(afterKill.hits, [], 'no passphrase or record content in any file the killed run left behind');

  const rerun = await runReader(box, { html: fx.reader.path, profile: 'profile-kill', actions: [open('rerun', fx.journal.paths.newer)] });
  assert.equal(rerun.run.status, 0, rerun.run.stderr.toString());
  assert.deepEqual(viewFromDom(rerun.result.results[0]), expectedNewer);
  assert.equal(rerun.result.results[0].status, MESSAGES.opened);
  record('SC-10a', {
    scenario: 'interrupted recovery, journal reader (browser killed during key derivation)', classification: CLASS.chromium,
    outcome: 'killed run printed no result, left no canary bytes in the profile or temp files; rerun on the same profile shows the full evidence',
    filesScannedAfterKill: afterKill.files, bytesScannedAfterKill: afterKill.bytes, stragglersReaped: stragglers.length,
    note: 'the reader has no output file and no staging area: an interrupted run cannot leave a partial result',
  });
});

test('SC-11 duplicate recovery attempts: repeated opens are idempotent and never accumulate or merge records', async () => {
  const box = newBox();
  const { result } = await runReader(box, {
    html: fx.reader.path,
    actions: [open('newer #1', fx.journal.paths.newer), open('newer #2', fx.journal.paths.newer), open('older', fx.journal.paths.older), open('newer #3', fx.journal.paths.newer)],
  });
  const [one, two, older, three] = result.results;
  assert.deepEqual(viewFromDom(one), expectedNewer);
  assert.deepEqual(viewFromDom(two), viewFromDom(one), 'opening the same file twice shows the same records once');
  assert.deepEqual(viewFromDom(three), viewFromDom(one));
  assert.equal(older.articles.length, 1, 'opening an older file after a newer one replaces the view; nothing is merged');
  assert.deepEqual(result.probe, []);
  record('SC-11a', {
    scenario: 'duplicate recovery attempts, journal reader', classification: CLASS.chromium,
    outcome: 'four consecutive opens: identical view for the same file, replacement (not merge) for another file; no storage access',
  });
});

test('SC-12 separate computer: only the reader file, the export and the passphrase are needed; nothing is read from the repository or the original user profile', async () => {
  const box = newBox();
  const usb = join(box.root, 'usb');
  mkdirSync(usb);
  cpSync(fx.reader.path, join(usb, 'reader.html'));
  cpSync(fx.journal.paths.newer, join(usb, 'journal.txt'));
  const { run, result } = await runReader(box, {
    html: join(usb, 'reader.html'), profile: 'fresh-machine-profile', strace: 'file,process',
    actions: [open('on a clean machine', join(usb, 'journal.txt'))],
  });
  assert.equal(run.status, 0, run.stderr.toString());
  assert.deepEqual(viewFromDom(result.results[0]), expectedNewer);
  const browser = run.trace.accessedBy(/\/chrome[^/]*$|chrome-headless-shell$|chromium/);
  assert.ok(browser.length > 100, 'the trace must include the browser processes');
  const forbidden = ['/home/user/ghostpay', repoRoot, '/root/.cache', '/root/.config'];
  const touched = browser.filter((a) => forbidden.some((prefix) => a.path.startsWith(prefix)));
  assert.deepEqual(touched.map((a) => a.path), [], 'the browser must not touch the repository checkout or the invoking user\'s profile');
  const opened = browser.filter((a) => a.path.startsWith(usb)).map((a) => a.path);
  assert.ok(opened.some((p) => p.endsWith('reader.html')));
  record('SC-12a', {
    scenario: 'recovery on a separate computer (emulated: fresh HOME, TMPDIR, profile, cwd, minimal environment, files copied to an empty directory)', classification: CLASS.chromium,
    outcome: 'evidence displayed; browser processes opened no path under the repository checkout or the invoking user profile',
    browserFileAccessesTraced: browser.length, limitation: 'same physical machine and kernel; a second computer was not used (UNVERIFIED)',
  });
});
