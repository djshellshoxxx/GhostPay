// node --test scripts/qualification/tor-recovery/native-kit.test.mjs
// The kit is what the lead carries into the native Tor Browser run. These tests pin that the kit's bytes, hashes and
// expected observations are right by dry-running it in Chromium (NOT Tor Browser), and that the loopback server is as
// narrow as claimed. The native run itself is NOT performed by W3.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fixtureSet } from './lib/context.mjs';
import { CLASS, record } from './lib/evidence.mjs';
import { runReader } from './lib/reader-driver.mjs';
import { makeSandbox } from './lib/sandbox.mjs';
import { buildNativeKit } from './native-kit.mjs';
import { startLoopbackServer } from './serve-loopback.mjs';

const fx = await fixtureSet();
const box = makeSandbox();
const kitDir = join(box.root, 'kit');
const kit = await buildNativeKit(kitDir, fx);
after(() => box.cleanup());
const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const get = (port, path, headers = {}) => new Promise((resolve, reject) => {
  const req = request({ host: '127.0.0.1', port, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
  });
  req.on('error', reject);
  req.end();
});

test('NK-01 the manifest names every artifact with its exact path, size and sha256, and they match the files', () => {
  const manifest = JSON.parse(readFileSync(join(kitDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.schema, 1);
  const roles = manifest.artifacts.map((a) => a.role).sort();
  assert.deepEqual(roles, ['journal-empty', 'journal-newer', 'journal-older', 'journal-older-resaved', 'reader']);
  for (const a of manifest.artifacts) {
    assert.equal(a.path, join(kitDir, a.name), a.role);
    assert.equal(statSync(a.path).size, a.bytes, a.role);
    assert.equal(sha(a.path), a.sha256, a.role);
  }
  const resaved = readFileSync(manifest.artifacts.find((a) => a.role === 'journal-older-resaved').path, 'utf8');
  assert.equal(resaved, fx.journal.files.older.slice(0, 58) + fx.journal.files.older.slice(58).toUpperCase() + '\r\n', 'the re-saved copy is the older export with upper-case hex and a CRLF ending, as an editor would leave it');
  assert.equal(manifest.artifacts.find((a) => a.role === 'reader').sha256, fx.reader.sha256, 'the kit carries the reader build used by every other W3 test');
  assert.deepEqual(manifest.launchMethods.map((m) => m.method), ['file', 'loopback-http']);
  assert.equal(manifest.launchMethods[0].url, `file://${join(kitDir, 'reader.html')}`);
  assert.equal(manifest.passphrase, fx.journal.passphrase);
  assert.equal(kit.manifestPath, join(kitDir, 'manifest.json'));
  record('NK-01', { scenario: 'native kit manifest', classification: CLASS.static, kitFiles: manifest.artifacts.map((a) => ({ role: a.role, bytes: a.bytes, sha256: a.sha256 })), outcome: 'manifest hashes equal the files; reader hash equals the reader used by all W3 suites' });
});

test('NK-02 the loopback server serves exactly the reader, only to a loopback Host, with no caching, and listens on 127.0.0.1 only', async () => {
  const server = await startLoopbackServer({ file: join(kitDir, 'reader.html') });
  try {
    assert.equal(server.address, '127.0.0.1', 'the socket is bound to loopback, not to every interface');
    assert.equal(server.url, `http://127.0.0.1:${server.port}/reader.html`);
    const ok = await get(server.port, '/reader.html');
    assert.equal(ok.status, 200);
    assert.equal(createHash('sha256').update(ok.body).digest('hex'), fx.reader.sha256);
    assert.match(ok.headers['content-type'], /^text\/html/);
    assert.equal(ok.headers['cache-control'], 'no-store');
    assert.equal(ok.headers['x-content-type-options'], 'nosniff');
    for (const path of ['/', '/journal/newer.txt', '/../manifest.json', '/reader.html/../manifest.json', '/%2e%2e/manifest.json']) assert.equal((await get(server.port, path)).status, 404, path);
    assert.equal((await get(server.port, '/reader.html', { host: 'attacker.example' })).status, 421, 'a non-loopback Host header is refused (DNS rebinding)');
    const post = await new Promise((resolve) => { const r = request({ host: '127.0.0.1', port: server.port, path: '/reader.html', method: 'POST' }, (res) => resolve(res.statusCode)); r.end('x'); });
    assert.equal(post, 405);
  } finally {
    await server.close();
  }
});

test('NK-03 dry run in Chromium: the kit opens each journal from file:// and shows exactly what the manifest says to expect', async () => {
  const manifest = JSON.parse(readFileSync(join(kitDir, 'manifest.json'), 'utf8'));
  const byRole = Object.fromEntries(manifest.artifacts.map((a) => [a.role, a]));
  const open = (label, role, passphrase = manifest.passphrase) => ({ type: 'open', label, file: byRole[role].path, passphrase });
  const { run, result } = await runReader(box, {
    html: byRole.reader.path, profile: 'dry-run', strace: 'network',
    actions: [open('empty', 'journal-empty'), open('older', 'journal-older'), open('newer', 'journal-newer'), open('wrong', 'journal-newer', `${manifest.passphrase}-x`), open('older-resaved', 'journal-older-resaved')],
  });
  assert.equal(run.status, 0, run.stderr.toString());
  assert.deepEqual(run.trace.external, []);
  const [empty, older, newer, wrong, resavedOlder] = result.results;
  const expected = manifest.expected;
  for (const [name, seen] of [['empty', empty], ['older', older], ['newer', newer], ['older-resaved', resavedOlder]]) {
    assert.equal(seen.status, expected.opened, name);
    assert.ok(seen.evidenceText.startsWith(expected.scopeNote), `${name}: the opened view starts with the scope note the manifest announces`);
    assert.deepEqual(seen.headings, expected.journals[name].headings, name);
    assert.equal(seen.articles.length, expected.journals[name].articleCount, name);
  }
  assert.equal(wrong.evidenceText, '', 'a refusal shows no scope note and no record');
  assert.equal(wrong.status, expected.refused);
  const off = await runReader(box, { html: byRole.reader.path, profile: 'dry-run-no-script', javaScriptEnabled: false, probe: false, actions: [{ type: 'read', label: 'scripting off' }] });
  assert.equal(off.run.status, 0, off.run.stderr.toString());
  const offText = off.result.environment.bodyText.replace(/\s+/g, ' ');
  assert.ok(offText.includes(expected.noScript.heading), 'with scripting off the page shows the notice the manifest announces');
  for (const phrase of expected.noScript.mentions) assert.ok(offText.includes(phrase), `the no-script notice contains: ${phrase}`);
  assert.equal(off.result.results[0].status, '', 'and nothing else runs');
  assert.equal(wrong.articles.length, 0);
  assert.deepEqual(manifest.controls, {
    fileInput: { selector: '#journal-file', label: 'Encrypted journal file' },
    passphrase: { selector: '#passphrase', label: 'Journal passphrase' },
    submit: { selector: '#open-journal', text: 'Open journal' },
    clear: { selector: '#clear-journal', text: 'Clear' },
    status: { selector: '#status' },
  });
  record('NK-03', { scenario: 'native kit dry run', classification: CLASS.chromium, browser: result.browserVersion, outcome: 'empty, older, newer and a re-saved older journal open with the manifest\'s expected status, scope note, headings and article counts; a wrong passphrase gives the expected refusal and no note; with scripting off the announced no-script notice is shown', expected: expected.journals });
});
