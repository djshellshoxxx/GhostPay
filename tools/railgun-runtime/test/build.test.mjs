// The build: provenance, forbidden code, pins, licences, manifest, and the same output twice.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, checkBundle, checkInputs, ROOT } from '../build.mjs';
import { parseManifest } from '../src/manifest.mjs';
import { ARTIFACTS } from '../src/pins.mjs';
import { RUNTIME_CSP as SERVER_CSP } from '../serve/server.mjs';
import { RUNTIME_CSP } from '../src/csp.mjs';

const sha256 = (b, enc = 'hex') => createHash('sha256').update(b).digest(enc);
const files = (dir) => readdirSync(dir, { recursive: true }).filter((f) => statSync(join(dir, f)).isFile()).sort();
let dirs;
before(async () => {
  dirs = [0, 1].map(() => mkdtempSync(join(tmpdir(), 'rg-runtime-')));
  for (const d of dirs) await build({ out: d });
});
after(() => dirs?.forEach((d) => rmSync(d, { recursive: true, force: true })));
const read = (f) => readFileSync(join(dirs[0], f));
const manifest = () => parseManifest(read('manifest.json').toString());

test('RT-B04 build: two builds give the same files and the same worker hash', () => {
  assert.deepEqual(files(dirs[0]), files(dirs[1]));
  for (const f of files(dirs[0])) assert.equal(sha256(read(f)), sha256(readFileSync(join(dirs[1], f))), f);
});

test('RT-B02 build: the manifest names every file by its hash and nothing else is written', () => {
  const m = manifest();
  assert.equal(sha256(read('index.html')), m.index.sha256);
  assert.equal(sha256(read('host.js')), m.host.sha256);
  assert.equal(sha256(read(m.worker.file)), m.worker.sha256);
  const circuits = Object.entries(m.artifacts).flatMap(([s, a]) => [['wasm', a.wasm], ['zkey', a.zkey], ['vkey.json', a.vkey]].map(([f, h]) => [`artifacts/${s}/${f}`, h]));
  for (const [f, h] of circuits) assert.equal(sha256(read(f)), h, f);
  assert.deepEqual(files(dirs[0]), ['index.html', 'host.js', m.worker.file, 'manifest.json', 'LICENSES.txt', ...circuits.map(([f]) => f)].sort());
});

test('RT-B02 build: circuit pins equal OFFICIAL_V2_ARTIFACTS of settlement-railgun, sdk versions equal the pins', () => {
  const text = readFileSync(join(ROOT, '../../packages/settlement-railgun/src/artifacts.ts'), 'utf8');
  assert.deepEqual(manifest().artifacts, JSON.parse(JSON.stringify(ARTIFACTS)));
  for (const [shape, a] of Object.entries(ARTIFACTS)) {
    const at = text.indexOf(`'${shape}'`);
    assert.notEqual(at, -1, shape);
    const row = text.slice(at, text.indexOf('\n', at));
    for (const h of [a.wasm, a.zkey, a.vkey]) assert.ok(row.includes(h), `${shape} ${h}`);
  }
  const deps = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).dependencies;
  assert.deepEqual(manifest().sdk, { wallet: deps['@railgun-community/wallet'], engine: deps['@railgun-community/engine'], sharedModels: deps['@railgun-community/shared-models'], snarkjs: deps.snarkjs });
});

test('RT-B01 build: the page has one policy, before its only script, and that script is bound by hash', () => {
  const html = read('index.html').toString();
  assert.equal(html.match(/http-equiv/g).length, 1);
  assert.ok(html.includes(`content="${RUNTIME_CSP}"`), 'the policy that the self-check wants');
  assert.equal(SERVER_CSP, RUNTIME_CSP, 'same policy as the server sends');
  assert.equal(html.match(/<script/g).length, 1);
  assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('<script'));
  assert.ok(html.includes(`<script type="module" src="host.js" integrity="sha256-${sha256(read('host.js'), 'base64')}"></script>`));
  assert.equal(/<style|\sstyle=|\son[a-z]+=/i.test(html), false);
});

test('RT-B03 build: no dynamic code, no nested loader, no indexer address and no source map', () => {
  for (const f of ['host.js', manifest().worker.file]) {
    const text = read(f).toString();
    for (const s of ['new Function(', 'squids.live', 'railgun.org', 'thegraph.com', 'sourceMappingURL']) assert.equal(text.includes(s), false, `${f} holds ${s}`);
    assert.doesNotThrow(() => checkBundle(text));
  }
  assert.equal(files(dirs[0]).some((f) => f.endsWith('.map')), false);
});

test('RT-B03 build: the checks refuse each forbidden text and each foreign input', () => {
  for (const s of ['a;import("x")', 'import (x)', ';eval("1")', 'eval ("1")', 'new Function("return 1")', 'x=Function("return 1")', 'Function(a,b)', 'globalThis.eval("1")', 'self.Function("x")', 'if(eval(x)){y()}', '"https://rail-squid.squids.live/x"', '"https://base-indexer.railgun.org/graphql"', '"https://api.thegraph.com/subgraphs/name/x"', '//# sourceMappingURL=a.map', 'import("x").then()']) assert.throws(() => checkBundle(s), /forbidden/, s);
  assert.doesNotThrow(() => checkBundle('importx(1);x.evaluate(1);a.Functional(2);class P{eval(a,b){return this.eval(b)}}'));
  assert.doesNotThrow(() => checkInputs(['src/worker.mjs', 'node_modules/ethers/x.js', 'virtual:poseidon', '(disabled):node_modules/util/util.js']));
  for (const f of ['../../node_modules/ethers/x.js', '../railgun-qualification/node_modules/ethers/x.js', '/etc/passwd', 'serve/server.mjs', 'src/../../x.js', '(disabled):../x.js']) assert.throws(() => checkInputs([f]), /outside/, f);
});

test('RT-B05 build: the licence file lists every bundled package with its version and text', () => {
  const text = read('LICENSES.txt').toString();
  assert.match(text, /GPL-3\.0/);
  assert.match(text, /LGPL-3\.0/);
  assert.match(text, /no licence (?:text|statement) was found/i);
  assert.match(text, /never (?:be )?publish/i);
  const packages = readFileSync(join(dirs[0], 'LICENSES.txt'), 'utf8').match(/^== .+$/gm).map((l) => l.slice(3));
  const want = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).dependencies;
  for (const [name, version] of Object.entries(want)) if (!['process', 'path-browserify'].includes(name)) assert.ok(packages.some((p) => p.startsWith(`${name}@${version} `)), name);
  assert.ok(packages.length > 40, String(packages.length));
  // snarkjs and ffjavascript ship one prebuilt browser file each. The packages inside do not show up as own files.
  for (const inner of ['wasmcurves@0.2.2 (GPL-3.0)', 'fastfile@0.0.20 (GPL-3.0)', 'r1csfile@0.0.48 (GPL-3.0)', '@iden3/binfileutils@0.0.12 (GPL-3.0)', '@iden3/bigarray@0.0.2 (GPL-3.0)', 'circom_runtime@0.1.28 (Apache-2.0)', 'web-worker@1.2.0 (Apache-2.0)']) {
    assert.ok(packages.some((p) => p.startsWith(inner)), inner);
  }
  assert.equal(new Set(packages).size, packages.length);
  assert.equal(packages.some((p) => /graphql/.test(p)), false, 'the removed clients must not be in the bundle');
});

test('RT-B03 build: runtime sources write nothing to the console', () => {
  for (const f of readdirSync(join(ROOT, 'src'))) assert.equal(/\bconsole\b|\bdebugger\b/.test(readFileSync(join(ROOT, 'src', f), 'utf8')), false, f);
});

test('build: a missing or changed circuit file stops the build', async () => {
  const out = mkdtempSync(join(tmpdir(), 'rg-runtime-'));
  try {
    await assert.rejects(build({ out, cache: join(out, 'none') }), /npm run artifacts/);
    assert.equal(existsSync(join(out, 'manifest.json')), false);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
