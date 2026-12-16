// node --test scripts/qualification/tor-recovery/lib/reader-driver.test.mjs
// Checks the driver itself: it must open a real export, report a refusal faithfully, and its probe must catch the
// accesses it exists to rule out (positive control with a page that deliberately misbehaves).
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { buildReader, makeJournalFixtures } from './fixtures.mjs';
import { runReader } from './reader-driver.mjs';
import { makeSandbox } from './sandbox.mjs';

let box;
let reader;
let fixtures;
before(async () => {
  box = makeSandbox();
  reader = buildReader(join(box.root, 'reader.html'));
  fixtures = await makeJournalFixtures({ seed: 'driver-seed' });
  for (const [name, text] of Object.entries(fixtures.files)) writeFileSync(join(box.root, `${name}.txt`), text);
});
after(() => box.cleanup());

test('a real export opens and the structured evidence is returned; no storage, network or download API is touched', async () => {
  const { run, result } = await runReader(box, { html: reader.path, actions: [{ type: 'open', label: 'newer', file: join(box.root, 'newer.txt'), passphrase: fixtures.passphrase }] });
  assert.equal(run.status, 0, run.stderr.toString());
  const [open] = result.results;
  assert.deepEqual(open.headings, ['Active attempts (2)', 'Dismissed payments (1)']);
  assert.equal(open.articles.length, 3);
  assert.equal(open.passphraseValue, '');
  assert.deepEqual(result.probe, []);
  assert.deepEqual(result.pageErrors, []);
  assert.equal(result.environment.protocol, 'file:');
  assert.equal(result.environment.isSecureContext, true);
});

test('a wrong passphrase gives the single generic refusal and no evidence', async () => {
  const { result } = await runReader(box, { html: reader.path, actions: [{ type: 'open', label: 'wrong', file: join(box.root, 'newer.txt'), passphrase: 'not the passphrase at all 123' }] });
  assert.equal(result.results[0].status, 'Unable to open this journal. Check the file and passphrase.');
  assert.equal(result.results[0].evidenceText, '');
  assert.deepEqual(result.results[0].articles, []);
});

test('positive control: the probe records storage, network and download activity from a misbehaving page', async () => {
  const bad = join(box.root, 'bad.html');
  writeFileSync(bad, '<!doctype html><title>bad</title><script>localStorage.setItem("k","v"); sessionStorage.getItem("k"); try { indexedDB.open("x") } catch {} fetch("http://192.0.2.1/").catch(() => {}); try { new WebSocket("ws://192.0.2.1/") } catch {} navigator.sendBeacon("http://192.0.2.1/", "x"); const u = URL.createObjectURL(new Blob(["x"])); document.cookie = "a=b";</script>');
  const { result } = await runReader(box, { html: bad, actions: [], profile: 'profile-bad' });
  for (const expected of ['localStorage', 'Storage.setItem', 'sessionStorage', 'Storage.getItem', 'indexedDB', 'IDBFactory.open', 'fetch', 'new WebSocket', 'sendBeacon', 'URL.createObjectURL', 'document.cookie=']) {
    assert.ok(result.probe.includes(expected), `probe missed ${expected}: ${result.probe}`);
  }
  assert.ok(result.requests.some((u) => u.startsWith('http://192.0.2.1/')), 'the request log must show the attempted fetch');
});

test('javaScriptEnabled:false runs no page script: a real export and the right passphrase produce no status and no evidence', async () => {
  const open = { type: 'open', label: 'inert', file: join(box.root, 'newer.txt'), passphrase: fixtures.passphrase, noSettle: true, noSettleMs: 600 };
  const { run, result } = await runReader(box, { html: reader.path, javaScriptEnabled: false, probe: false, actions: [open] });
  assert.equal(run.status, 0, run.stderr.toString());
  const [view] = result.results;
  assert.equal(view.status, '', 'no script wrote a status');
  assert.equal(view.articles.length, 0);
  assert.equal(view.fileCount, 1, 'the file was chosen: the form accepted it, nothing read it');
  assert.match(result.environment.bodyText, /Offline payment journal reader/);
  assert.deepEqual(result.pageErrors, []);
  // Control: the same actions with scripting on do open the journal.
  const on = await runReader(box, { html: reader.path, profile: 'profile-on', probe: false, actions: [{ ...open, noSettle: false }] });
  assert.match(on.result.results[0].status, /^Journal opened\./);
});
