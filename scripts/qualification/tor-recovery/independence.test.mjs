// node --test scripts/qualification/tor-recovery/independence.test.mjs
//
// B3.2 independence proof. Recovery must not depend on a CDN, a hosted site, a server, browser storage or the network
// at all. Three kinds of evidence, each labelled for what it is:
//   static     the built reader and the recovery script (and the two packages it carries) name no network facility;
//   behavioural both tools run inside `unshare -rn` (no usable interface) with strace -f recording every socket call:
//              zero attempts to reach a non-local endpoint;
//   control    the same sandbox and trace DO see a deliberate connection attempt, so an empty result means something.
// None of this ran in Tor Browser. The reader runs in Chromium from file://; the script runs under Node on Linux.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { after, test } from 'node:test';
import { fixtureSet } from './lib/context.mjs';
import { CLASS, record } from './lib/evidence.mjs';
import { buildReader } from './lib/fixtures.mjs';
import { scanNodeSource } from './lib/node-scan.mjs';
import { runRecover, SCRIPT, vendorRecoveryKit } from './lib/recover-cli.mjs';
import { runReader } from './lib/reader-driver.mjs';
import { capabilities, makeSandbox, runSandboxed } from './lib/sandbox.mjs';
import { scanStaticArtifact } from './lib/static-scan.mjs';

const fx = await fixtureSet();
const boxes = [];
const newBox = () => {
  const box = makeSandbox();
  boxes.push(box);
  return box;
};
after(() => boxes.forEach((b) => b.cleanup()));

const javascriptFiles = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? javascriptFiles(join(dir, e.name)) : /\.(?:m?js|cjs)$/.test(e.name) ? [join(dir, e.name)] : []));

test('IND-01 the built reader is one self-contained file: no external reference, no network API, CSP pins the only script and style', () => {
  const scan = scanStaticArtifact(fx.reader.html);
  assert.deepEqual(scan.externalReferences, [], 'no src/href/action/import/url() that leaves the file');
  assert.deepEqual(scan.networkApis, [], 'no fetch, XHR, WebSocket, worker, beacon, service worker, dynamic import, eval');
  assert.deepEqual(scan.urlStrings, [], 'not even a URL string literal');
  assert.deepEqual(scan.csp.problems, []);
  assert.ok(scan.csp.scriptHashMatches && scan.csp.styleHashMatches, 'the CSP hashes match the inline script and style');
  assert.equal(scan.scripts.length, 1);
  assert.equal(scan.scripts[0].hasSrc, false);
  assert.deepEqual(scan.csp.directives['connect-src'], ["'none'"]);
  assert.deepEqual(scan.csp.directives['default-src'], ["'none'"]);
  // Browser storage: the bundle carries unreachable accessor code for local/session storage from the app's own
  // journal module. It must name nothing else, and the runtime probe in IND-03 shows it is never touched.
  const storage = [...new Set(scan.storageReferences.map((r) => r.api))].sort();
  assert.deepEqual(storage.filter((api) => !['localStorage', 'sessionStorage'].includes(api)), [], `unexpected storage API: ${storage}`);
  record('IND-01', {
    scenario: 'static independence of the built reader', classification: CLASS.static, readerSha256: fx.reader.sha256, readerBytes: fx.reader.bytes,
    externalReferences: 0, networkApis: 0, urlStrings: 0, cspProblems: 0, inlineScripts: scan.scripts.length, storageNamesInBundle: storage,
    csp: scan.csp.policy, outcome: 'no external reference, no network API, CSP hash-pinned',
  });
});

test('IND-02 the reader build is reproducible: a second build from the same checkout is byte-identical', () => {
  const box = newBox();
  const again = buildReader(join(box.root, 'reader.html'));
  assert.equal(again.sha256, fx.reader.sha256);
  assert.equal(again.bytes, fx.reader.bytes);
  record('IND-02', { scenario: 'reader build reproducibility', classification: CLASS.static, sha256: again.sha256, bytes: again.bytes, outcome: 'second build identical to the first' });
});

test('IND-03 the reader opens a journal from a lone file:// page with every network endpoint denied and traced: no socket leaves the host', async () => {
  const box = newBox();
  const lone = join(box.root, 'only-this-file');
  mkdirSync(lone);
  cpSync(fx.reader.path, join(lone, 'reader.html'));
  const { run, result } = await runReader(box, {
    html: join(lone, 'reader.html'), strace: 'network,file',
    actions: [{ type: 'open', label: 'newer', file: fx.journal.paths.newer, passphrase: fx.journal.passphrase }],
  });
  assert.equal(run.status, 0, run.stderr.toString());
  assert.equal(run.method.netns, true);
  assert.equal(run.method.strace, true);
  const [opened] = result.results;
  assert.match(opened.status, /^Journal opened\./);
  assert.deepEqual(run.trace.external, [], 'strace -f saw no connect/sendto/bind/listen towards a non-local endpoint');
  assert.deepEqual(result.requests.filter((u) => !u.startsWith('file://')), [], 'the browser issued no request except file://');
  assert.deepEqual(result.probe, [], 'no storage, network, clipboard or download API was touched by the page');
  assert.deepEqual(result.storage, { localStorageKeys: 0, sessionStorageKeys: 0, databases: [] }, 'no browser storage was written');
  assert.deepEqual(result.failed, [], 'no request failed (nothing tried to reach anything)');
  record('IND-03', {
    scenario: 'reader independent of network, hosted site and browser storage', classification: CLASS.chromium,
    browser: result.browserVersion, method: 'unshare -rn (no usable interface) + strace -f -e trace=network,file', tracedLines: run.traceText.split('\n').length,
    externalAttempts: run.trace.external.length, localSocketCalls: run.trace.local.length, inetSockets: run.trace.inetSockets,
    requests: result.requests, storage: result.storage, probe: result.probe,
    outcome: 'opened a real export from file://; zero non-local socket attempts; no non-file request; no storage API access',
    limitation: 'Chromium, not Tor Browser: the proxy-bound networking stack and the Safer/Safest script policy are not exercised',
  });
});

test('IND-04 the recovery script and the packages it carries name no network, process or worker facility', () => {
  const own = scanNodeSource(readFileSync(SCRIPT, 'utf8'));
  assert.deepEqual(own.bannedImports, []);
  assert.deepEqual(own.unresolvedImports, []);
  assert.deepEqual(own.networkIdentifiers, []);
  assert.equal(own.environmentAccess, 0, 'the script reads no environment variable');
  assert.equal(own.bindingAccess, 0);
  const allowed = new Set(['node:crypto', 'node:fs', 'node:url', '@noble/curves/secp256k1.js', '@noble/hashes/sha3.js', '@noble/hashes/utils.js']);
  assert.deepEqual(own.imports.filter((i) => !allowed.has(i.specifier)).map((i) => i.specifier), [], 'only the listed imports');
  const box = newBox();
  const kit = join(box.root, 'kit');
  vendorRecoveryKit(kit);
  const files = javascriptFiles(join(kit, 'node_modules'));
  assert.ok(files.length > 20, `expected the vendored packages, found ${files.length} files`);
  const findings = [];
  for (const file of files) {
    const r = scanNodeSource(readFileSync(file, 'utf8'));
    for (const key of ['bannedImports', 'unresolvedImports', 'networkIdentifiers']) if (r[key].length > 0) findings.push({ file: relative(kit, file), key, values: r[key] });
  }
  assert.deepEqual(findings, [], 'the vendored @noble packages must not import network or process modules');
  record('IND-04', {
    scenario: 'static independence of the recovery script and carried packages', classification: CLASS.static,
    imports: own.imports.map((i) => i.specifier), vendoredJavaScriptFiles: files.length, vendoredBytes: files.reduce((n, f) => n + statSync(f).size, 0),
    outcome: 'no banned module, computed import, network global, environment read or binding access',
  });
});

test('IND-05 the recovery script runs from a Node CLI with every network endpoint denied and traced, from a directory holding only the kit', async () => {
  const box = newBox();
  const kitDir = join(box.root, 'kit');
  const script = vendorRecoveryKit(kitDir);
  cpSync(fx.vectorKeystore.path, join(kitDir, 'ghostpay-keystore.json'));
  const run = await runRecover(box, { file: join(kitDir, 'ghostpay-keystore.json'), script, passphrase: fx.vectorKeystore.passphrase, strace: 'network,file' });
  assert.equal(run.status, 0, run.stderr.toString());
  assert.equal(run.method.netns, true);
  assert.deepEqual(run.trace.external, []);
  assert.equal(run.trace.inetSockets, 0, 'the script never created an AF_INET or AF_INET6 socket');
  assert.deepEqual(run.trace.local, [], 'nor any local socket');
  record('IND-05', {
    scenario: 'recovery script independent of network', classification: CLASS.node, method: 'unshare -rn + strace -f -e trace=network,file',
    externalAttempts: 0, inetSockets: run.trace.inetSockets, localSocketCalls: run.trace.local.length, elapsedMs: run.elapsedMs,
    outcome: 'decrypted the keystore; no socket of any kind was created',
  });
});

test('IND-06 control: the same sandbox and trace do see a deliberate connection attempt, so the empty results above are meaningful', async () => {
  const caps = await capabilities();
  assert.ok(caps.netns && caps.strace, 'this control needs unshare -rn and strace');
  const box = newBox();
  const code = "const s = require('node:net').connect({ host: '192.0.2.1', port: 443 }); s.on('error', (e) => { console.log(e.code); process.exit(0); });";
  const run = await runSandboxed({ sandbox: box, command: process.execPath, args: ['-e', code], strace: 'network' });
  assert.equal(run.stdout.toString().trim(), 'ENETUNREACH', 'the namespace refuses the connection');
  assert.equal(run.trace.external.length, 1, 'the attempt is visible to the trace');
  assert.equal(run.trace.external[0].address, '192.0.2.1');
  const digest = createHash('sha256').update(run.traceText).digest('hex');
  record('IND-06', { scenario: 'sandbox honesty control', classification: CLASS.node, outcome: 'deliberate connect to 192.0.2.1:443 -> ENETUNREACH and recorded as external by strace', traceSha256: digest });
});
