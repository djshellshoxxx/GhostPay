import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { it, vi } from 'vitest';
import { defaultLoader, handleWorkerRequest, loadArtifacts, prove, readProveResult, validateProveRequest, verify, ProverError, type Groth16Engine, type ProveRequest, type ProverArtifacts } from './prover.js';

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

// --- Lead verification of 6c7f0a5b: owned copies, fail-closed try, loader type, Windows paths, snapshots. ---
const validSignals = (): string[] => signals(9);
const countingEngine = () => {
  const state = { calls: 0, seen: undefined as undefined | { s0: unknown; a0: unknown; sameS: boolean; sameP: boolean } };
  return { state, make: (s: string[], p: object) => engine({ verify: async (_vk, gotS, gotP) => {
    state.calls++;
    await new Promise((r) => setTimeout(r, 0));
    state.seen = { s0: gotS[0], a0: (gotP as { pi_a: string[] }).pi_a[0], sameS: gotS === s, sameP: gotP === p };
    return true;
  } }) };
};

it('verify hands the engine owned copies, not the caller references mutated after the call', async () => {
  const s = validSignals();
  const p = proof();
  const c = countingEngine();
  const pending = verify('withdraw', {}, p, s, { engine: c.make(s, p) });
  s[0] = '01';
  p.pi_a[0] = (base + 1n).toString();
  assert.equal(await pending, true);
  assert.deepEqual(c.state.seen, { s0: '1', a0: '1', sameS: false, sameP: false });
});

it('verify reads each signal once, so a re-reading Proxy cannot swap a checked value', async () => {
  let reads = 0;
  const s = new Proxy(validSignals(), { get(t, k, r) { if (k === '0' && reads++ > 0) return scalar.toString(); return Reflect.get(t, k, r) as unknown; } });
  let got: readonly string[] = [];
  const ok = await verify('withdraw', {}, proof(), s, { engine: engine({ verify: (_vk, gotS) => { got = [...gotS]; return Promise.resolve(true); } }) });
  assert.equal(ok, true);
  assert.equal(got[0], '1');
});

it('verify resolves false without calling the engine on throwing getters and lengths', async () => {
  let calls = 0;
  const opts = { engine: engine({ verify: () => { calls++; return Promise.resolve(true); } }) };
  const hostileProof = { ...proof(), get pi_a(): string[] { throw new Error('boom'); } };
  const hostileSignals = new Proxy(validSignals(), { get(t, k, r) { if (k === 'length') throw new Error('len'); return Reflect.get(t, k, r) as unknown; } });
  assert.equal(await verify('withdraw', {}, hostileProof, validSignals(), opts), false);
  assert.equal(await verify('withdraw', {}, proof(), hostileSignals, opts), false);
  assert.equal(calls, 0);
});

it('refuses a loader that returns an ArrayBuffer instead of a Uint8Array', async () => {
  const f = fixture();
  const buffers = { 'mem:wasm': new Uint8Array(f.wasm).buffer, 'mem:zkey': new Uint8Array(f.zkey).buffer };
  const result = loadArtifacts(f.artifacts, { loader: (url) => Promise.resolve(buffers[url as keyof typeof buffers] as unknown as Uint8Array) });
  await assert.rejects(result, code('ARTIFACT_LOAD'));
});

it('does not accept a result for a circuit selected during artifact loading (no expectedSignals)', async () => {
  const f = fixture();
  const req: ProveRequest = { kind: 'withdraw', chainId: 31337, inputs: { fixture: '1' }, artifacts: f.artifacts };
  const result = prove(req, { loader: (url) => { (req as { kind: string }).kind = 'commitment'; return f.loader(url); },
    engine: engine({ fullProve: () => Promise.resolve({ proof: proof(), publicSignals: signals(4) }) }) });
  await assert.rejects(result, code('BAD_PROOF'));
});

it('refuses a response that reports a followed redirect', async () => {
  vi.stubGlobal('fetch', () => Promise.resolve({ ok: true, redirected: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(1)) }));
  try {
    await assert.rejects(defaultLoader('http://127.0.0.1/x'), code('ARTIFACT_LOAD'));
  } finally { vi.unstubAllGlobals(); }
});

// Windows behaviour is simulated by overriding process.platform (the pool runs tests in forked processes).
it('reads drive-letter paths only on Windows and refuses UNC paths and file URLs with a host there', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gp-drive-'));
  const cwd = process.cwd();
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  assert.ok(desc);
  try {
    await mkdir(join(dir, 'C:'));
    await writeFile(join(dir, 'C:', 'a.bin'), Uint8Array.of(7, 7));
    await writeFile(join(dir, 'C:\\b.bin'), Uint8Array.of(8, 8));
    await writeFile(join(dir, 'C:a.bin'), Uint8Array.of(9));
    await writeFile(join(dir, 'unc.bin'), Uint8Array.of(6));
    const abs = join(dir, 'unc.bin');
    const unc = `/${abs}`; // "//tmp/..." is the same file on POSIX, an SMB host on Windows
    process.chdir(dir);
    // POSIX control: drive-letter strings are not paths; the doubled slash and localhost/empty-host URLs still read.
    await assert.rejects(defaultLoader('C:/a.bin'), code('ARTIFACT_LOAD'));
    await assert.rejects(defaultLoader('C:\\b.bin'), code('ARTIFACT_LOAD'));
    assert.deepEqual(await defaultLoader(unc), Uint8Array.of(6));
    assert.deepEqual(await defaultLoader(`file://localhost${abs}`), Uint8Array.of(6));
    assert.deepEqual(await defaultLoader(`file:///${abs}`), Uint8Array.of(6));
    Object.defineProperty(process, 'platform', { ...desc, value: 'win32' });
    assert.deepEqual(await defaultLoader('C:/a.bin'), Uint8Array.of(7, 7));
    assert.deepEqual(await defaultLoader('C:\\b.bin'), Uint8Array.of(8, 8));
    await assert.rejects(defaultLoader('C://127.0.0.1/a.bin'), code('ARTIFACT_LOAD'));
    await assert.rejects(defaultLoader('C:a.bin'), code('ARTIFACT_LOAD'));
    // file://localhost normalises to an empty host (a local path on Windows too), so it is not refused.
    assert.equal(new URL(`file://localhost${abs}`).hostname, '');
    for (const url of [unc, `\\\\host\\share\\a.bin`, `/\\host/share/a.bin`, `file:///${abs}`, 'file://host/share/a.bin']) {
      await assert.rejects(defaultLoader(url), code('ARTIFACT_LOAD'), url);
    }
  } finally {
    Object.defineProperty(process, 'platform', desc);
    process.chdir(cwd);
    await rm(dir, { recursive: true, force: true });
  }
});

it('covers the defensive shape branches of verify, prove and loadArtifacts', async () => {
  let calls = 0;
  const opts = { engine: engine({ verify: () => { calls++; return Promise.resolve(true); } }) };
  const p = proof();
  for (const bad of [null, 5, { ...p, pi_b: 'x' }, { ...p, pi_a: undefined }, { ...p, pi_b: [['1', '2'], 'row', ['1', '0']] }]) {
    assert.equal(await verify('withdraw', {}, bad as never, signals(9), opts), false);
  }
  assert.equal(await verify('other' as never, {}, p, signals(9), opts), false);
  assert.equal(calls, 0);
  // Explicit snarkjs metadata is carried through to the engine; anything else is refused.
  let got: unknown;
  assert.equal(await verify('withdraw', {}, { ...p, protocol: 'groth16', curve: 'bn128' }, signals(9),
    { engine: engine({ verify: (_vk, _s, gp) => { got = gp; return Promise.resolve(true); } }) }), true);
  assert.deepEqual(got, { ...p, protocol: 'groth16', curve: 'bn128' });
  assert.equal(await verify('withdraw', {}, { ...p, curve: 'bls12381' }, signals(9), opts), false);
  await assert.rejects(prove(null as never, { engine: engine() }), code('BAD_REQUEST'));
  const f = fixture();
  const onlyZkey = loadArtifacts(f.artifacts, { loader: (url) => (url === 'mem:zkey'
    ? Promise.resolve(new Uint8Array(f.zkey).buffer as unknown as Uint8Array) : f.loader(url)) });
  await assert.rejects(onlyZkey, code('ARTIFACT_LOAD'));
});

it('BH-07 rejects null/bad worker messages, non-array expectedSignals, and null/bad loadArtifacts cleanly without TOCTOU', async () => {
  const fx = fixture();

  // handleWorkerRequest(null) & invalid id
  assert.deepEqual(await handleWorkerRequest(null as unknown as never), { id: -1, ok: false, code: 'BAD_REQUEST' });
  assert.deepEqual(await handleWorkerRequest({ id: 'bad' as unknown as number, req: fx.request }), { id: -1, ok: false, code: 'BAD_REQUEST' });

  // non-array expectedSignals
  assert.throws(
    () => validateProveRequest({ ...fx.request, expectedSignals: '1,2,3' as unknown as string[] }),
    code('BAD_REQUEST'),
  );
  await assert.rejects(
    () => prove({ ...fx.request, expectedSignals: { 0: '1', length: 9 } as unknown as string[] }, { loader: fx.loader, engine: engine() }),
    code('BAD_REQUEST'),
  );
  await assert.rejects(
    () => prove(fx.request, null as unknown as Parameters<typeof prove>[1]),
    code('BAD_REQUEST'),
  );

  // null/bad loadArtifacts
  await assert.rejects(() => loadArtifacts(null as unknown as ProverArtifacts), code('BAD_REQUEST'));
  await assert.rejects(() => loadArtifacts({ ...fx.artifacts, wasmUrl: '' }, { loader: fx.loader }), code('BAD_REQUEST'));
  await assert.rejects(() => loadArtifacts({ ...fx.artifacts, sha256: null as unknown as ProverArtifacts['sha256'] }, { loader: fx.loader }), code('BAD_REQUEST'));
  await assert.rejects(() => loadArtifacts(fx.artifacts, null as unknown as Parameters<typeof loadArtifacts>[1]), code('BAD_REQUEST'));

  // Proxy getter TOCTOU on readProveResult (valid on first read, invalid/tampered on second)
  let proofReads = 0;
  let signalReads = 0;
  let elemReads = 0;
  const sigProxy = new Proxy(signals(9), {
    get(target, prop, recv) {
      if (prop === '0') {
        elemReads += 1;
        return elemReads === 1 ? '1' : '999';
      }
      return Reflect.get(target, prop, recv) as unknown;
    },
  });
  const badProof = { pi_a: ['999', '999', '999'], pi_b: [['1', '2'], ['3', '4'], ['1', '0']], pi_c: ['5', '6', '1'] };
  const resultProxy = {
    get proof() {
      proofReads += 1;
      return proofReads === 1 ? proof() : badProof;
    },
    get publicSignals() {
      signalReads += 1;
      return signalReads === 1 ? sigProxy : ['999', ...signals(8)];
    },
  };
  const checked = readProveResult(resultProxy, 'withdraw', signals(9));
  assert.equal(proofReads, 1);
  assert.equal(signalReads, 1);
  assert.equal(elemReads, 1);
  assert.equal(checked.proof.pi_a[0], '1');
  assert.equal(checked.publicSignals[0], '1');
  assert.throws(() => readProveResult({ proof: proof(), publicSignals: signals(9) }, 'withdraw', signals(2)), code('BAD_PROOF'));
});

it('SEC-02 defaultLoader sends strict fetch policy and enforces 64 MiB download caps', async () => {
  let seenInit: RequestInit | undefined;
  vi.stubGlobal('fetch', (_input: RequestInfo | URL, init?: RequestInit) => {
    seenInit = init;
    return Promise.resolve(new Response(Uint8Array.of(1, 2, 3), { status: 200 }));
  });
  try {
    assert.deepEqual(await defaultLoader('https://artifacts.example/w.wasm'), Uint8Array.of(1, 2, 3));
    assert.equal(seenInit?.redirect, 'error');
    assert.equal(seenInit?.credentials, 'omit');
    assert.equal(seenInit?.referrerPolicy, 'no-referrer');
    assert.equal(seenInit?.cache, 'no-store');

    vi.stubGlobal('fetch', () => Promise.resolve(new Response(null, { status: 200, headers: { 'content-length': String(64 * 1024 * 1024 + 1) } })));
    await assert.rejects(() => defaultLoader('https://artifacts.example/too-big-header.wasm'), code('ARTIFACT_LOAD'));

    const oneMiB = new Uint8Array(1024 * 1024);
    let cancelled = false;
    let emitted = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        if (emitted < 70) {
          emitted += 1;
          ctrl.enqueue(oneMiB);
        } else {
          ctrl.close();
        }
      },
      cancel() { cancelled = true; },
    });
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(stream, { status: 200 })));
    await assert.rejects(() => defaultLoader('https://artifacts.example/too-big-stream.wasm'), code('ARTIFACT_LOAD'));
    assert.equal(cancelled, true);

    vi.stubGlobal('fetch', () => Promise.resolve({
      ok: true,
      redirected: false,
      headers: new Headers(),
      body: null,
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(4)),
    } as unknown as Response));
    assert.deepEqual(await defaultLoader('https://artifacts.example/nobody.wasm'), new Uint8Array(4));

    vi.stubGlobal('fetch', () => Promise.resolve({
      ok: true,
      redirected: false,
      headers: new Headers(),
      body: null,
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(64 * 1024 * 1024 + 1)),
    } as unknown as Response));
    await assert.rejects(() => defaultLoader('https://artifacts.example/nobody-big.wasm'), code('ARTIFACT_LOAD'));
  } finally {
    vi.unstubAllGlobals();
  }
});

it('SEC-05 snapshotArray reads length once on untrusted publicSignals Proxy', () => {
  let lenReads = 0;
  const sigProxy = new Proxy(signals(9), {
    get(target, prop, recv) {
      if (prop === 'length') {
        lenReads += 1;
        return lenReads === 1 ? 9 : 20;
      }
      return Reflect.get(target, prop, recv) as unknown;
    },
  });
  const checked = readProveResult({ proof: proof(), publicSignals: sigProxy }, 'withdraw', signals(9));
  assert.equal(lenReads, 1);
  assert.equal(checked.publicSignals.length, 9);
});
