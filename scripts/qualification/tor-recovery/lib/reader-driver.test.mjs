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
