import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { it } from 'vitest';
import { defaultLoader, loadArtifacts, prove, verify, ProverError, type Groth16Engine, type ProveRequest, type ProverArtifacts } from './prover.js';

const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const signals = (n: number): string[] => Array.from({ length: n }, (_, i) => String(i + 1));
const proof = () => ({ pi_a: ['1', '2', '1'], pi_b: [['1', '2'], ['3', '4'], ['1', '0']], pi_c: ['5', '6', '1'] });
const fixture = () => {
  const wasm = Buffer.from([1, 2, 3]);
  const zkey = Buffer.from([4, 5, 6]);
  const artifacts = { wasmUrl: 'mem:wasm', zkeyUrl: 'mem:zkey', sha256: { wasm: digest(wasm), zkey: digest(zkey) }, label: 'INSECURE-LOCAL' as ProverArtifacts['label'] };
  const request = { kind: 'withdraw' as ProveRequest['kind'], chainId: 31337, inputs: { fixture: '1' }, artifacts, expectedSignals: signals(9) };
  const loader = (url: string): Promise<Uint8Array> => Promise.resolve(url === 'mem:wasm' ? wasm : zkey);
  return { wasm, zkey, artifacts, request, loader };
};
const engine = (over: Partial<Groth16Engine> = {}): Groth16Engine => ({
  fullProve: () => Promise.resolve({ proof: proof(), publicSignals: signals(9) }),
  verify: () => Promise.resolve(true), ...over,
});
const code = (expected: string) => (error: unknown): boolean => error instanceof ProverError && error.code === expected;

it('loads an absolute native path and a correctly encoded file URL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pool-prover-hardening-'));
  try {
    const path = join(dir, 'artifact #% ü.bin');
    await writeFile(path, Uint8Array.of(1, 2, 3));
    assert.deepEqual(await defaultLoader(path), Uint8Array.of(1, 2, 3));
    assert.deepEqual(await defaultLoader(pathToFileURL(path).href), Uint8Array.of(1, 2, 3));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const addr = server.address();
  assert.ok(addr !== null && typeof addr !== 'string');
  return `http://127.0.0.1:${String(addr.port)}`;
};
const close = async (server: Server): Promise<void> => {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => { if (error !== undefined) reject(error); else resolve(); });
    server.closeAllConnections();
  });
};
it('refuses every redirect without contacting the destination, retains direct HTTP', async () => {
  let hits = 0;
  const target = createServer((_rq, rs) => { hits++; rs.end(Buffer.from([9])); });
  let destination = '';
  const source = createServer((rq, rs) => {
    if (rq.url === '/ok') { rs.end(Buffer.from([1])); return; }
    const status = Number(rq.url?.slice(1));
    rs.writeHead(status, { Location: destination }); rs.end();
  });
  try {
    destination = await listen(target);
    const origin = await listen(source);
    assert.deepEqual(await defaultLoader(`${origin}/ok`), Uint8Array.of(1));
    const results = await Promise.allSettled([301, 302, 303, 307, 308].map((status) => defaultLoader(`${origin}/${String(status)}`)));
    assert.equal(hits, 0);
    for (const result of results) {
      assert.equal(result.status, 'rejected');
      if (result.status === 'rejected') assert.ok(code('ARTIFACT_LOAD')(result.reason));
    }
  } finally { await Promise.all([close(source), close(target)]); }
});

it('snapshots both URLs, ceremony label and digest pins before invoking loaders', async () => {
  const f = fixture();
  const urls: string[] = [];
  const result = loadArtifacts(f.artifacts, { loader: (url) => {
    urls.push(url);
    if (url === 'mem:wasm') {
      f.artifacts.zkeyUrl = 'mem:changed';
      f.artifacts.label = 'TESTNET-CEREMONY';
      f.artifacts.sha256.zkey = '0'.repeat(64);
    }
    return f.loader(url);
  } });
  const loaded = await result;
  assert.deepEqual(urls, ['mem:wasm', 'mem:zkey']);
  assert.equal(loaded.label, 'INSECURE-LOCAL');
  assert.deepEqual(loaded.zkey, Uint8Array.of(4, 5, 6));
});

it('rejects substituted bytes even when the loader rewrites their expected digest', async () => {
  const f = fixture();
  const changed = Uint8Array.of(7, 8, 9);
  let engineCalls = 0;
  const result = prove(f.request, { loader: (url) => {
    if (url === 'mem:wasm') { f.artifacts.sha256.wasm = digest(changed); return Promise.resolve(changed); }
    return f.loader(url);
  }, engine: engine({ fullProve: () => { engineCalls++; return Promise.resolve({ proof: proof(), publicSignals: signals(9) }); } }) });
  await assert.rejects(result, code('ARTIFACT_HASH'));
  assert.equal(engineCalls, 0);
});

it('passes owned verified bytes and initial criteria to the engine despite caller mutation', async () => {
  const f = fixture();
  const result = await prove(f.request, { loader: f.loader, engine: engine({ fullProve: (_input, wasm, zkey) => {
    f.wasm.fill(99); f.zkey.fill(99);
    f.request.expectedSignals.fill('99');
    assert.deepEqual(wasm, Uint8Array.of(1, 2, 3));
    assert.deepEqual(zkey, Uint8Array.of(4, 5, 6));
    return Promise.resolve({ proof: proof(), publicSignals: signals(9) });
  } }) });
  assert.deepEqual(result.publicSignals, signals(9));
});

it('does not accept a result for a different circuit selected after the operation began', async () => {
  const f = fixture();
  const result = prove(f.request, { loader: f.loader, engine: engine({ fullProve: () => {
    f.request.kind = 'commitment'; f.request.expectedSignals = signals(4);
    return Promise.resolve({ proof: proof(), publicSignals: signals(4) });
  } }) });
  await assert.rejects(result, code('BAD_PROOF'));
});

it('refuses malformed verification input before calling the engine, accepts a valid control', async () => {
  let calls = 0;
  const opts = { engine: engine({ verify: () => { calls++; return Promise.resolve(true); } }) };
  const malformed = signals(9); malformed[0] = '-1';
  const badProof = proof(); badProof.pi_b[0] = ['1'];
  assert.equal(await verify('withdraw', {}, proof(), malformed, opts), false);
  assert.equal(await verify('withdraw', {}, badProof, signals(9), opts), false);
  assert.equal(await verify('withdraw', {}, proof(), null as never, opts), false);
  assert.equal(calls, 0);
  assert.equal(await verify('withdraw', {}, proof(), signals(9), opts), true);
  assert.equal(calls, 1);
});

// These are transport-boundary checks with a stub engine, not valid Groth16 proofs.
const scalar = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const base = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;
for (const kind of ['withdraw', 'commitment'] as const) {
  const cases = [
    { name: 'largest reduced elements', signal: scalar - 1n, coordinate: base - 1n, ok: true },
    { name: 'scalar modulus', signal: scalar, coordinate: 1n, ok: false },
    { name: 'scalar modulus plus one', signal: scalar + 1n, coordinate: 1n, ok: false },
    { name: 'base modulus', signal: 1n, coordinate: base, ok: false },
    { name: 'base modulus plus one', signal: 1n, coordinate: base + 1n, ok: false },
    { name: 'coordinate at scalar modulus', signal: 1n, coordinate: scalar, ok: true },
  ];
  for (const c of cases) {
    it(`${kind}: verifier boundary ${c.name}`, async () => {
      let calls = 0;
      const s = signals(kind === 'withdraw' ? 9 : 4);
      s[0] = String(c.signal);
      const p = proof(); p.pi_a[0] = String(c.coordinate);
      const opts = { engine: engine({ verify: () => { calls++; return Promise.resolve(true); } }) };
      assert.equal(await verify(kind, {}, p, s, opts), c.ok);
      assert.equal(calls, c.ok ? 1 : 0);
    });
  }
}
