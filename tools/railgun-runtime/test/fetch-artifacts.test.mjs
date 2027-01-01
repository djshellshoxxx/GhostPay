// Download and cache of the circuit files, with a fake network. RT-B02: only bytes with the pinned hash are stored.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync } from 'node:zlib';
import { fetchArtifacts } from '../fetch-artifacts.mjs';

const sha = (b) => createHash('sha256').update(b).digest('hex');
const FILES = { wasm: Buffer.from('w'), zkey: Buffer.from('z'), 'vkey.json': Buffer.from('{}') };
const pins = { '01x02': { wasm: sha(FILES.wasm), zkey: sha(FILES.zkey), vkey: sha(FILES['vkey.json']) } };
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
function setup(change = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rg-artifacts-'));
  dirs.push(dir);
  const urls = [];
  const files = { ...FILES, ...change };
  const fetch = async (url) => {
    urls.push(url);
    const name = url.includes('wasm') ? 'wasm' : url.includes('zkey') ? 'zkey' : 'vkey.json';
    if (files[name] === null) return { ok: false, status: 504 };
    const body = url.endsWith('.br') ? brotliCompressSync(files[name]) : files[name];
    return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array(body).buffer };
  };
  const cache = join(dir, 'cache');
  const harness = join(dir, 'harness');
  return { urls, cache, harness, run: () => fetchArtifacts({ cache, harness, pins, fetch }), stored: (n) => join(cache, '01x02', n) };
}

test('RT-B02 artifacts: downloads are checked, stored and not asked for again', async () => {
  const s = setup();
  await s.run();
  for (const [n, b] of Object.entries(FILES)) assert.deepEqual(readFileSync(s.stored(n)), b);
  assert.equal(s.urls.length, 3);
  assert.ok(s.urls.every((u) => u.startsWith('https://')));
  await s.run();
  assert.equal(s.urls.length, 3);
  writeFileSync(s.stored('zkey'), 'changed');
  await s.run();
  assert.equal(s.urls.length, 4, 'a changed file in the cache is replaced');
  assert.deepEqual(readFileSync(s.stored('zkey')), FILES.zkey);
});

test('RT-B02 artifacts: wrong bytes and a failed download are refused and not stored', async () => {
  const wrong = setup({ zkey: Buffer.from('other') });
  await assert.rejects(wrong.run(), /wrong SHA-256/);
  assert.equal(existsSync(wrong.stored('zkey')), false);
  await assert.rejects(setup({ wasm: null }).run(), /failed: 504/);
});

test('RT-B02 artifacts: a copy of the harness is used only with the right hash', async () => {
  const s = setup();
  const shared = join(s.harness, '.cache', 'artifacts', 'artifacts-v2.1', '01x02');
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, 'wasm'), FILES.wasm);
  writeFileSync(join(shared, 'zkey'), 'other');
  await s.run();
  assert.equal(s.urls.some((u) => u.includes('wasm')), false);
  assert.equal(s.urls.some((u) => u.includes('zkey')), true);
  assert.deepEqual(readFileSync(s.stored('zkey')), FILES.zkey);
});
