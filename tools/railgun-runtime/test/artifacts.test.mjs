// Circuit file source of the worker: hash check, recorded loads, unknown shapes. RT-B02 (artifact hash).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createArtifactSource } from '../src/artifacts.mjs';

const sha = (b) => createHash('sha256').update(b).digest('hex');
const FILES = { wasm: Buffer.from('wasm bytes'), zkey: Buffer.from('zkey bytes'), 'vkey.json': Buffer.from('{"protocol":"groth16"}') };
const PINS = { '01x02': { wasm: sha(FILES.wasm), zkey: sha(FILES.zkey), vkey: sha(FILES['vkey.json']) } };
const inputs = (n, m) => ({ nullifiers: Array(n).fill(0n), commitmentsOut: Array(m).fill(0n) });
function source(over = {}) {
  const urls = [];
  const failures = [];
  const files = { ...FILES, ...over };
  const s = createArtifactSource({
    base: 'http://127.0.0.1:1/railgun-runtime/', pins: PINS, onFailure: (c) => failures.push(c),
    fetch: async (u) => {
      urls.push(u);
      const f = files[u.split('/').pop()];
      return f === null ? { ok: false, arrayBuffer: async () => new ArrayBuffer(0) } : { ok: true, arrayBuffer: async () => new Uint8Array(f).buffer };
    },
  });
  return { s, urls, failures };
}

test('artifacts: gives the prover checked bytes from the own folder and records their digests', async () => {
  const { s, urls } = source();
  assert.deepEqual(s.shapes, ['01x02']);
  assert.throws(() => s.attest(1, 2), { code: 'artifact-mismatch' });
  s.markProof();
  const a = await s.getter.getArtifacts(inputs(1, 2));
  assert.deepEqual([Buffer.from(a.wasm).toString(), Buffer.from(a.zkey).toString(), a.vkey, a.dat], ['wasm bytes', 'zkey bytes', { protocol: 'groth16' }, undefined]);
  assert.deepEqual(urls.sort(), ['vkey.json', 'wasm', 'zkey'].map((f) => `http://127.0.0.1:1/railgun-runtime/artifacts/01x02/${f}`));
  assert.deepEqual(s.attest(1, 2), { vkey: '{"protocol":"groth16"}', zkeySha256: PINS['01x02'].zkey, wasmSha256: PINS['01x02'].wasm });
  await s.getter.getArtifacts(inputs(1, 2));
  assert.equal(urls.length, 3, 'checked bytes are kept in memory');
});

test('artifacts: the digest is of the latest proof only', async () => {
  const { s } = source();
  s.markProof();
  await s.getter.getArtifacts(inputs(1, 2));
  s.markProof(); // a newer proof that loaded nothing
  assert.throws(() => s.attest(1, 2), { code: 'artifact-mismatch' });
});

test('artifacts: bytes that changed in memory after the check are noticed before the next proof', async () => {
  const { s, failures } = source();
  const a = await s.getter.getArtifacts(inputs(1, 2));
  a.zkey[0] ^= 1;
  await assert.rejects(s.getter.getArtifacts(inputs(1, 2)), { code: 'artifact-mismatch' });
  assert.deepEqual(failures, ['artifact-mismatch']);
});

test('RT-B02 artifacts: a file with another hash, or none, is refused and latched', async () => {
  for (const over of [{ wasm: Buffer.from('x') }, { zkey: Buffer.from('x') }, { 'vkey.json': Buffer.from('{}') }, { zkey: null }]) {
    const { s, failures } = source(over);
    s.markProof();
    await assert.rejects(s.getter.getArtifacts(inputs(1, 2)), { code: 'artifact-mismatch' });
    assert.deepEqual(failures, ['artifact-mismatch']);
    assert.throws(() => s.attest(1, 2), { code: 'artifact-mismatch' });
  }
});

test('artifacts: an unknown shape is refused without a request and remembered for the error code', async () => {
  const { s, urls, failures } = source();
  s.getter.assertArtifactExists(1, 2);
  assert.equal(s.takeRefusal(), null);
  for (const [n, m] of [[1, 1], [4, 2], [13, 13], [0, 0]]) {
    assert.throws(() => s.getter.assertArtifactExists(n, m), { code: 'shape-unsupported' });
    assert.equal(s.takeRefusal(), 'shape-unsupported');
    assert.equal(s.takeRefusal(), null);
    await assert.rejects(s.getter.getArtifacts(inputs(n, m)), { code: 'shape-unsupported' });
  }
  assert.equal(urls.length, 0);
  assert.deepEqual(failures, []);
  await assert.rejects(s.getter.getArtifactsPOI(3, 3), { code: 'poi-unavailable' });
});
