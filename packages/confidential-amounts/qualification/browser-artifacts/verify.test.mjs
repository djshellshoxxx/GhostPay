import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { test } from 'node:test';
import { ArtifactCheckError, LIMITS, embeddedPayloads, sha256, verifyOutput } from './verify.mjs';

const wasm = (seed) => Buffer.concat([Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]), Buffer.from(Array.from({ length: 512 }, (_, i) => (i + seed) % 251))]);
const tfhe = wasm(0);
const tkms = wasm(7);
const otherTfhe = wasm(11);
const thread = Buffer.from('self.onmessage = () => {}; /* synthetic thread-worker fixture */'.repeat(5));
const artifact = (id, family, version, kind, bytes) => ({ id, family, version, kind, size: bytes.length, sha256: sha256(bytes) });
const catalog = [artifact('tfhe/pinned/wasm', 'tfhe', 'pinned', 'wasm', tfhe), artifact('tfhe/pinned/worker', 'tfhe', 'pinned', 'worker', thread), artifact('tkms/pinned/wasm', 'tkms', 'pinned', 'wasm', tkms), artifact('tfhe/other/wasm', 'tfhe', 'other', 'wasm', otherTfhe)];
const literal = (bytes, gzip = true) => JSON.stringify((gzip ? gzipSync(bytes) : bytes).toString('base64'));
const required = { main: ['tfhe/pinned/wasm', 'tfhe/pinned/worker', 'tkms/pinned/wasm'], worker: ['tfhe/pinned/wasm', 'tfhe/pinned/worker'] };
const code = (expected) => (error) => error instanceof ArtifactCheckError && error.code === expected;

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'p13-artifact-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const contents = {
    'entry.js': "import './tfhe.js'; import './tkms.js'; export const worker = () => new Worker(new URL('worker.js', import.meta.url));",
    'tfhe.js': `export const wasm = ${literal(tfhe)}; export const thread = ${literal(thread, false)};`,
    'tkms.js': `export const wasm = ${literal(tkms)};`,
    'worker.js': `const wasm = ${literal(tfhe)}; const thread = ${literal(thread, false)};`,
  };
  const files = [];
  for (const [fileName, body] of Object.entries(contents)) {
    await writeFile(join(directory, fileName), body);
    files.push({ fileName, size: Buffer.byteLength(body), sha256: sha256(body), imports: fileName === 'entry.js' ? ['tfhe.js', 'tkms.js'] : [], dynamicImports: [] });
  }
  return { directory, files, entryFile: 'entry.js', workerEntries: ['worker.js'], catalog, required };
}

// Update the locally captured file hash too: these tests must reach payload pinning, not only file-integrity checks.
async function replaceBuiltFile(input, fileName, body) {
  await writeFile(join(input.directory, fileName), body);
  const file = input.files.find((item) => item.fileName === fileName);
  file.size = Buffer.byteLength(body);
  file.sha256 = sha256(body);
}

test('verifies selected embedded WASM and thread-worker bytes in both build graphs', async (t) => {
  const input = await fixture(t);
  const result = await verifyOutput(input);
  assert.equal(result.status, 'verified-offline-build');
  assert.equal(result.checks.length, 5);
  assert.equal(result.embedded.length, 5);
});

for (const [mutation, expected] of [['missing', 'OUTPUT_MISSING'], ['tampered', 'OUTPUT_HASH_MISMATCH'], ['truncated', 'OUTPUT_SIZE_MISMATCH']]) {
  test(`refuses a ${mutation} emitted worker`, async (t) => {
    const input = await fixture(t);
    const path = join(input.directory, 'worker.js');
    const bytes = await readFile(path);
    if (mutation === 'missing') await rm(path);
    else if (mutation === 'truncated') await writeFile(path, bytes.subarray(1));
    else { bytes[0] ^= 1; await writeFile(path, bytes); }
    await assert.rejects(verifyOutput(input), code(expected));
  });
}

test('a correct main-thread payload cannot replace a missing offload payload', async (t) => {
  const input = await fixture(t);
  await replaceBuiltFile(input, 'worker.js', `const thread = ${literal(thread, false)};`);
  await assert.rejects(verifyOutput(input), code('REQUIRED_EMBEDDED_ARTIFACT_MISSING'));
});

test('a bundled newer version cannot stand in for the pinned worker WASM', async (t) => {
  const input = await fixture(t);
  await replaceBuiltFile(input, 'worker.js', `const wasm = ${literal(otherTfhe)}; const thread = ${literal(thread, false)};`);
  await assert.rejects(verifyOutput(input), code('REQUIRED_EMBEDDED_ARTIFACT_MISSING'));
});

test('unreachable good payloads do not satisfy the entry graph', async (t) => {
  const input = await fixture(t);
  input.files.find((file) => file.fileName === 'entry.js').imports = [];
  await assert.rejects(verifyOutput(input), code('REQUIRED_EMBEDDED_ARTIFACT_MISSING'));
});

test('rejects a newly built unknown WASM even with matching output-file hash', async (t) => {
  const input = await fixture(t);
  await replaceBuiltFile(input, 'tkms.js', `const wasm = ${literal(wasm(19))};`);
  await assert.rejects(verifyOutput(input), code('UNKNOWN_EMBEDDED_WASM'));
});

test('requires the SDK offload worker reference and exactly one identified entry', async (t) => {
  const input = await fixture(t);
  await replaceBuiltFile(input, 'entry.js', "import './tfhe.js'; import './tkms.js';");
  await assert.rejects(verifyOutput(input), code('WORKER_REFERENCE_MISSING'));
  await assert.rejects(verifyOutput({ ...input, workerEntries: [] }), code('WORKER_SHAPE_UNSUPPORTED'));
});

test('rejects dangling build-graph imports', async (t) => {
  const input = await fixture(t);
  input.files[0].imports.push('not-emitted.js');
  await assert.rejects(verifyOutput(input), code('OUTPUT_REFERENCE_MISSING'));
});

test('rejects paths escaping the output directory and symlink artifacts', async (t) => {
  const input = await fixture(t);
  await assert.rejects(verifyOutput({ ...input, files: [{ ...input.files[0], fileName: '../escape.js' }] }), code('OUTPUT_PATH_INVALID'));
  await rm(join(input.directory, 'worker.js'));
  await symlink(join(input.directory, 'tfhe.js'), join(input.directory, 'worker.js'));
  await assert.rejects(verifyOutput(input), code('OUTPUT_PATH_INVALID'));
});

test('rejects truncated gzip instead of silently skipping it', () => {
  const truncated = gzipSync(tfhe).subarray(0, -8).toString('base64');
  assert.throws(() => embeddedPayloads(`const wasm = '${truncated}';`, catalog), code('EMBEDDED_DECODE_FAILED'));
});

test('caps the output of each gzip payload', () => {
  const oversized = Buffer.alloc(LIMITS.decodedBytes + 1, 7);
  assert.throws(() => embeddedPayloads(`const wasm = ${literal(oversized)};`, catalog), code('EMBEDDED_DECODE_FAILED'));
});

test('caps cumulative decompression work per file and across files', () => {
  const large = Buffer.alloc(12 * 1024 * 1024);
  tfhe.copy(large, 0, 0, 8);
  const item = artifact('tfhe/large/wasm', 'tfhe', 'large', 'wasm', large);
  const body = `const wasm = ${literal(large)};`;
  assert.throws(() => embeddedPayloads(body.repeat(3), [item]), code('EMBEDDED_BUDGET_EXCEEDED'));
  const budget = { decodedBytes: LIMITS.decodedTotalBytes - 1 };
  assert.throws(() => embeddedPayloads(body, [item], budget), code('EMBEDDED_BUDGET_EXCEEDED'));
});

test('rejects noncanonical base64 even when decoded bytes match a known pin', () => {
  const base64 = tfhe.toString('base64');
  assert.ok(base64.endsWith('=='));
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const index = base64.length - 3;
  const changed = base64.slice(0, index) + alphabet[alphabet.indexOf(base64[index]) ^ 1] + '==';
  assert.deepEqual(Buffer.from(changed, 'base64'), tfhe);
  assert.throws(() => embeddedPayloads(`const wasm = '${changed}';`, catalog), code('EMBEDDED_ENCODING_INVALID'));
});

test('rejects an artifact catalog with the right digest but wrong size', () => {
  assert.throws(() => embeddedPayloads(`const wasm = ${literal(tfhe)};`, [{ ...catalog[0], size: tfhe.length + 1 }]), code('EMBEDDED_SIZE_MISMATCH'));
});

test('recognizes the emitted quote forms and ignores unrelated ABI-like literals', () => {
  const encoded = gzipSync(tfhe).toString('base64');
  for (const quote of ['"', "'", '`']) {
    const result = embeddedPayloads(`const data = ${quote}${encoded}${quote}; const abi = '${'ab'.repeat(80)}';`, catalog);
    assert.equal(result.length, 1);
    assert.equal(result[0].id, 'tfhe/pinned/wasm');
  }
});
