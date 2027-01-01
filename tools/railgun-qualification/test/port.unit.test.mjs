// Offline unit tests for the port glue (no anvil, no network, no engine). Always run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Interface, Mnemonic, randomBytes } from 'ethers';
import { createWalletHandle } from '../src/port-engine.mjs';
import { RELAYED_SUBMISSION, createJsonRpcChainReader, createSnarkjsProofVerifier, faultyChainReader } from '../src/port.mjs';
import { RG, artifactDigestsHold, cachedArtifactDigests, testSealer } from '../src/port-testkit.mjs';
import { compareRuntime } from '../src/provenance.mjs';

const synthetic = () => Mnemonic.fromEntropy(randomBytes(16)).phrase; // SYNTHETIC, in-memory only

test('wallet handle never serialises or prints its secrets', () => {
  const mnemonic = synthetic();
  const h = createWalletHandle({ mnemonic, password: 'synthetic-pass' });
  const shown = JSON.stringify({ h }) + inspect(h, { depth: 5, showHidden: true });
  for (const word of mnemonic.split(' ')) assert.ok(!shown.includes(` ${word} `) && !shown.includes(mnemonic), 'mnemonic leaked');
  assert.ok(!shown.includes('synthetic-pass'), 'password leaked');
});

test('offline derivation: deterministic, and the BIP39 password and the index change the 0zk address', async () => {
  const mnemonic = synthetic();
  const a = await createWalletHandle({ mnemonic }).deriveAddressOffline();
  const b = await createWalletHandle({ mnemonic }).deriveAddressOffline();
  const pw = await createWalletHandle({ mnemonic, password: 'x' }).deriveAddressOffline();
  const idx = await createWalletHandle({ mnemonic, index: 1 }).deriveAddressOffline();
  assert.match(a, /^0zk1[02-9ac-hj-np-z]{123}$/);
  assert.equal(a, b);
  assert.notEqual(a, pw);
  assert.notEqual(a, idx);
  const fa = await RG.railgunWalletFingerprint(a);
  assert.match(fa, /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(fa, await RG.railgunWalletFingerprint(pw));
});

test('relayed submission is explicitly unsupported', () => {
  assert.equal(RELAYED_SUBMISSION.supported, false);
});

test('faultyChainReader fails only the selected calls', async () => {
  const base = { getChainId: async () => 31337, getBlockNumber: async () => 1n, getCode: async () => '0x00', getStorageAt: async () => '0x', call: async () => '0x01', getTransactionReceipt: async () => null };
  const r = faultyChainReader(base, (name) => name === 'getCode');
  assert.equal(await r.getChainId(), 31337);
  await assert.rejects(() => r.getCode('0x0000000000000000000000000000000000000001'), /injected RPC failure/);
});

test('R1-PORT faultyChainReader wraps every FINAL ChainReader method (estimateGas, getTransaction, getLogs included)', async () => {
  const names = ['getChainId', 'getBlockNumber', 'getCode', 'getStorageAt', 'call', 'estimateGas', 'getTransaction', 'getTransactionReceipt', 'getLogs'];
  const base = Object.fromEntries(names.map((n) => [n, async () => n]));
  const r = faultyChainReader(base, () => true);
  for (const n of names) await assert.rejects(() => r[n]({}), new RegExp(`injected RPC failure \\(${n}\\)`), n);
  const pass = faultyChainReader(base, () => false);
  for (const n of names) assert.equal(await pass[n]({}), n);
});

test('test sealer round-trips, binds the SealContext (open refuses another ctx), and is NOT encryption', async () => {
  const s = testSealer();
  const plain = new TextEncoder().encode('{"v":1}');
  const ctx = { intentDigest: `sha256:${'ab'.repeat(32)}`, version: 2, state: 'proving' };
  const sealed = await s.seal(plain, ctx);
  assert.deepEqual(await s.open(sealed, { ...ctx }), plain);
  assert.ok(new TextDecoder().decode(sealed).includes('{"v":1}'), 'plaintext visible: test-only wrapper');
  await assert.rejects(() => s.open(plain, ctx));
  await assert.rejects(() => s.open(sealed, { ...ctx, version: 3 }), /context/);
  await assert.rejects(() => s.open(sealed, { ...ctx, state: 'proved' }), /context/);
  await assert.rejects(() => s.open(sealed, { ...ctx, intentDigest: `sha256:${'cd'.repeat(32)}` }), /context/);
  await assert.rejects(() => s.open(sealed), /context/);
  assert.deepEqual(s.peek(sealed), { v: 1 });
});

test('provenance comparison: link placeholders and CBOR tail are normalised, code bytes are not', () => {
  const lib = 'aa'.repeat(20);
  const tail = (h) => `a2646970667358221220${h.repeat(32)}64736f6c63430008110033`;
  const code = (fill) => `6080604052${fill}5b00`;
  const build = `0x${code('5f'.repeat(20))}${tail('11')}`; // placeholder bytes at the link offset
  const chain = `0x${code(lib)}${tail('22')}`;
  const deployed = { linkReferences: { 'x.sol': { PoseidonT3: [{ start: 5, length: 20 }] } }, immutableReferences: {} };
  const ok = compareRuntime(build, chain, deployed);
  assert.equal(ok.verdict, 'MATCH MODULO LINKS+METADATA');
  assert.deepEqual(ok.linkedLibraries.PoseidonT3, [`0x${lib}`]);
  const exact = compareRuntime(chain, chain, deployed);
  assert.equal(exact.verdict, 'EXACT MATCH');
  const bad = compareRuntime(build.replace('6080604052', '6080604053'), chain, deployed);
  assert.equal(bad.verdict, 'MISMATCH');
  assert.equal(bad.differingCodeBytes, 1);
  assert.equal(bad.firstDifferenceOffset, 4);
});

// ------------------------------------------------------------------------------------------ R1 worker D (fix-d)

const HERE = dirname(fileURLToPath(import.meta.url));
const HARNESS = resolve(HERE, '..');
const nowSec = () => Math.floor(Date.now() / 1000);

/** Loopback JSON-RPC stub: records requests, answers from `answers[method]` (value or function of params). */
async function rpcStub(answers) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const j = JSON.parse(body);
      seen.push({ method: j.method, params: j.params });
      const a = answers[j.method];
      const result = typeof a === 'function' ? a(j.params) : a;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result === undefined ? { jsonrpc: '2.0', id: j.id, error: { code: -32601, message: 'no' } } : { jsonrpc: '2.0', id: j.id, result }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((r) => server.close(r)) };
}

test('W6S-05: no session-specific absolute paths in harness sources, tests or docs', () => {
  const bad = ['/home/' + 'user', '/tmp/' + 'claude'];
  const files = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (['node_modules', '.cache', 'evidence'].includes(e.name)) continue;
      const f = join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (/\.(mjs|js|md|json|html)$/.test(e.name) && !e.name.endsWith('package-lock.json')) files.push(f);
    }
  };
  walk(HARNESS);
  assert.ok(files.length > 20, `scanned ${files.length} files`);
  const hits = files.flatMap((f) => readFileSync(f, 'utf8').split('\n').map((l, i) => [f, i + 1, l]).filter(([, , l]) => bad.some((b) => l.includes(b))));
  assert.deepEqual(hits.map(([f, n]) => `${relative(HARNESS, f)}:${n}`), []);
});

test('W6S-05: tool binaries resolve from the env override, then PATH, else null (no hardcoded location)', async () => {
  const { resolveBin, REPO_ROOT, DEFAULT_FIXTURES } = await import('../src/paths.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'rgq-bin-'));
  const fake = join(dir, 'anvil');
  writeFileSync(fake, '#!/bin/sh\nexit 0\n');
  chmodSync(fake, 0o755);
  try {
    assert.equal(resolveBin('ANVIL_BIN', 'anvil', { ANVIL_BIN: fake, PATH: '' }), fake);
    assert.equal(resolveBin('ANVIL_BIN', 'anvil', { PATH: `/nonexistent${delimiter}${dir}` }), fake);
    assert.equal(resolveBin('ANVIL_BIN', 'anvil', { PATH: '/nonexistent' }), null);
    assert.equal(resolveBin('ANVIL_BIN', 'anvil', { ANVIL_BIN: join(dir, 'missing'), PATH: dir }), null, 'a set but missing override never falls back');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(REPO_ROOT, resolve(HARNESS, '..', '..'));
  assert.equal(DEFAULT_FIXTURES, join(REPO_ROOT, '.integration-fixtures'));
});

test('W6S-05: an anvil child is killed when its owning process exits without stop() (no leaked anvil)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rgq-anvil-'));
  const fake = join(dir, 'anvil');
  // Fake anvil: answers eth_chainId and web3_clientVersion on --port, never exits on its own.
  writeFileSync(fake, `#!${process.execPath}
const http = require('node:http');
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { const j = JSON.parse(b);
  res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result: j.method === 'eth_chainId' ? '0x7a69' : 'fake-anvil/0' })); }); }).listen(port, '127.0.0.1');
`);
  chmodSync(fake, 0o755);
  const script = `import { startAnvil } from ${JSON.stringify(pathToFileURL(join(HARNESS, 'src', 'anvil.mjs')).href)};
const a = await startAnvil({ bin: ${JSON.stringify(fake)} });
console.log(String(a.pid));
process.exit(3);`;
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    assert.fail(`child exited 0 unexpectedly: ${out}`);
  } catch (e) {
    assert.equal(e.status, 3, String(e.stderr));
    const pid = Number(String(e.stdout).trim());
    assert.ok(pid > 0);
    // A killed child of an exited parent is reparented and may stay a zombie (state Z) until pid 1 reaps it: dead.
    const running = () => {
      try {
        process.kill(pid, 0);
      } catch {
        return false;
      }
      try {
        return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0] !== 'Z';
      } catch {
        return true;
      }
    };
    let alive = true;
    for (let i = 0; i < 20 && alive; i++) {
      await new Promise((r) => setTimeout(r, 100));
      alive = running();
    }
    if (alive) process.kill(pid, 'SIGKILL');
    assert.equal(alive, false, `anvil pid ${pid} leaked after its owner exited`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R1-PORT ChainReader: estimateGas, getTransaction and getLogs over JSON-RPC (FINAL ChainReader)', async () => {
  const proxy = '0x610178da211fef7d417bc0e6fed39f05609ad788';
  const h = `0x${'AB'.repeat(32)}`;
  const stub = await rpcStub({
    eth_estimateGas: '0x5208',
    eth_getTransactionByHash: (p) => (p[0] === h ? { hash: h, from: '0xF39Fd6e51aad88F6F4ce6aB8827279cffFb92266', to: '0x610178dA211FEF7D417bC0e6FeD39F05609AD788', input: '0xABCD', blockNumber: '0x2' } : null),
    eth_getLogs: [{ address: '0x610178dA211FEF7D417bC0e6FeD39F05609AD788', topics: [`0x${'CC'.repeat(32)}`], data: '0xDD', blockNumber: '0x10', transactionHash: h, logIndex: '0x0' }],
  });
  try {
    const r = createJsonRpcChainReader(stub.url);
    assert.equal(await r.estimateGas({ to: proxy, data: '0x01', from: '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266' }), 21000n);
    assert.deepEqual(stub.seen.at(-1), { method: 'eth_estimateGas', params: [{ to: proxy, data: '0x01', from: '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266' }, 'latest'] });
    assert.deepEqual(await r.getTransaction(h), { hash: h.toLowerCase(), from: '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266', to: proxy, input: '0xabcd' });
    assert.equal(await r.getTransaction(`0x${'00'.repeat(32)}`), null);
    const logs = await r.getLogs({ address: proxy, fromBlock: 1n, toBlock: 20n, topic0: `0x${'cc'.repeat(32)}` });
    assert.deepEqual(stub.seen.at(-1), { method: 'eth_getLogs', params: [{ address: proxy, fromBlock: '0x1', toBlock: '0x14', topics: [`0x${'cc'.repeat(32)}`] }] });
    assert.deepEqual(logs, [{ address: proxy, topics: [`0x${'cc'.repeat(32)}`], data: '0xdd', blockNumber: 16n, transactionHash: h.toLowerCase() }]);
    await r.getLogs({ address: proxy, fromBlock: 0n, toBlock: 1n });
    assert.deepEqual(stub.seen.at(-1).params, [{ address: proxy, fromBlock: '0x0', toBlock: '0x1' }]);
  } finally {
    await stub.close();
  }
});

test('W6S-06 / W6-CRYPTO-06: the recording artifact getter hashes the exact bytes handed to the prover, cache hits included; a tampered cache changes the digest', async () => {
  const { recordingArtifactGetter } = await import('../src/port-engine.mjs');
  const zkey = Buffer.from('zkey-bytes');
  const wasm = Buffer.from('wasm-bytes');
  const cache = { '01x02': { zkey, wasm, vkey: { protocol: 'groth16' } } };
  let loads = 0;
  const base = {
    getArtifacts: async (inputs) => { loads += 1; return cache[`0${inputs.nullifiers.length}x0${inputs.commitmentsOut.length}`]; },
    getArtifactsPOI: async () => 'poi', assertArtifactExists: () => true,
  };
  const rec = recordingArtifactGetter(base);
  const inputs = { nullifiers: [1n], commitmentsOut: [1n, 2n] };
  const a1 = await rec.getter.getArtifacts(inputs);
  assert.equal(a1, cache['01x02'], 'returns the very object the base getter returned');
  const l1 = rec.latest('01x02');
  assert.equal(l1.zkeySha256, createHash('sha256').update(zkey).digest('hex'));
  assert.equal(l1.wasmSha256, createHash('sha256').update(wasm).digest('hex'));
  assert.deepEqual(l1.vkey, { protocol: 'groth16' });
  assert.equal(await rec.getter.getArtifactsPOI(3, 3), 'poi');
  // cache hit (same object again): recorded again, with a new sequence number
  await rec.getter.getArtifacts(inputs);
  const l2 = rec.latest('01x02');
  assert.ok(l2.seq > l1.seq);
  assert.equal(l2.zkeySha256, l1.zkeySha256);
  // tampered cache entry (one byte appended): the recorded digest is of the tampered bytes, not of the pinned file
  cache['01x02'] = { ...cache['01x02'], zkey: Buffer.concat([zkey, Buffer.from([0])]) };
  await rec.getter.getArtifacts(inputs);
  assert.notEqual(rec.latest('01x02').zkeySha256, l1.zkeySha256);
  assert.equal(rec.latest('01x02').zkeySha256, createHash('sha256').update(Buffer.concat([zkey, Buffer.from([0])])).digest('hex'));
  assert.equal(loads, 3);
  assert.equal(rec.latest('02x02'), null);
  // an artifact without wasm bytes is refused (no digest can be attested)
  cache['01x02'] = { zkey, wasm: undefined, dat: Buffer.from('x'), vkey: {} };
  await assert.rejects(() => rec.getter.getArtifacts(inputs), /wasm/);
});

test('W6S-06: the engine port attests only artifacts loaded during the latest proof, and refuses otherwise', async () => {
  const { createSdkEnginePort } = await import('../src/port.mjs');
  let latest = null;
  const sdk = fakeSdk();
  const e = createSdkEnginePort({ ...fakePortOptions(), sdk, artifactLoads: { latest: () => latest, seq: () => latest?.seq ?? 0 } });
  await assert.rejects(() => e.port.artifacts({ nullifiers: 1, commitments: 2 }), /no artifact load/);
  latest = { zkeySha256: 'aa'.repeat(32), wasmSha256: 'bb'.repeat(32), vkey: { k: 1 }, seq: 0 };
  await assert.rejects(() => e.port.artifacts({ nullifiers: 1, commitments: 2 }), /no artifact load/, 'a load from before any proof is not attested');
  await assert.rejects(() => e.port.artifacts({ nullifiers: 99, commitments: 2 }), /bad shape/);
});

test('RG-PRIV-02: startPortEngine refuses an engine DB that is not in-memory', async () => {
  const PE = await import('../src/port-engine.mjs');
  await assert.rejects(() => PE.startPortEngine({ storage: { leveldown: {}, meta: {} }, artifactDir: tmpdir() }), /in-memory/);
  await assert.rejects(() => PE.startPortEngine({ storage: null, artifactDir: tmpdir() }), /in-memory/);
  assert.equal(PE.portEngineRunning(), false);
});

/** SDK stub for offline port tests: every call recorded; long calls can hang until aborted. */
function fakeSdk(over = {}) {
  const calls = [];
  const rec = (n, v) => (...a) => { calls.push(n); return typeof v === 'function' ? v(...a) : v; };
  const sdk = {
    calls,
    gasEstimateForUnprovenTransfer: rec('gasEstimateForUnprovenTransfer', async () => ({ gasEstimate: 100n })),
    gasEstimateForUnprovenUnshield: rec('gasEstimateForUnprovenUnshield', async () => ({ gasEstimate: 100n })),
    generateTransferProof: rec('generateTransferProof', () => new Promise(() => {})),
    generateUnshieldProof: rec('generateUnshieldProof', () => new Promise(() => {})),
    populateProvedTransfer: rec('populateProvedTransfer', async () => { throw new Error('must not populate'); }),
    populateProvedUnshield: rec('populateProvedUnshield', async () => { throw new Error('must not populate'); }),
    refreshBalances: rec('refreshBalances', () => new Promise(() => {})),
    refreshReceivePOIsForWallet: rec('refreshReceivePOIsForWallet', async () => {}),
    refreshSpentPOIsForWallet: rec('refreshSpentPOIsForWallet', async () => {}),
    POIRequired: { isRequiredForNetwork: async () => false, getRequiredListKeys: async () => [] },
    ...over,
  };
  return sdk;
}
function fakePortOptions() {
  const reader = {
    getBlockNumber: async () => 5n,
    rpc: async (m) => (m === 'eth_getBlockByNumber' ? { baseFeePerGas: '0x1' } : '0x1'),
  };
  return { wallet: { id: 'w', withKey: (fn) => fn('k') }, publicWallet: { address: '0x0000000000000000000000000000000000000001', signMessage: async () => '0x' }, reader, artifactDir: tmpdir(), railgunAbi: [], storage: { meta: {} } };
}
const quick = (p, ms = 1500) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`did not settle within ${ms} ms`)), ms))]);

test('W5: proveTransfer / proveUnshield / sync reject promptly when the signal aborts, and never populate after an abort', async () => {
  const { createSdkEnginePort } = await import('../src/port.mjs');
  for (const op of ['proveTransfer', 'proveUnshield']) {
    const sdk = fakeSdk();
    const e = createSdkEnginePort({ ...fakePortOptions(), sdk, artifactLoads: { latest: () => null, seq: () => 0 } });
    const ac = new AbortController();
    const req = { chainId: 31337, token: '0x0000000000000000000000000000000000000002', amount: 1n, recipient: '0zk', sendWithPublicWallet: true, gas: { maxFeePerGas: 2n, maxPriorityFeePerGas: 1n }, signal: ac.signal, onProgress: () => {} };
    const p = e.port[op](req);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(sdk.calls.some((c) => c.startsWith('generate')), `${op}: prover started (${sdk.calls})`);
    ac.abort();
    await assert.rejects(() => quick(p), /aborted/, op);
    assert.ok(!sdk.calls.some((c) => c.startsWith('populate')), `${op}: populated after abort`);
    const pre = new AbortController();
    pre.abort();
    await assert.rejects(() => quick(e.port[op]({ ...req, signal: pre.signal })), /aborted/);
  }
  const sdk = fakeSdk();
  const e = createSdkEnginePort({ ...fakePortOptions(), sdk, artifactLoads: { latest: () => null, seq: () => 0 } });
  const ac = new AbortController();
  const s = e.port.sync({ chainId: 31337, signal: ac.signal, onProgress: () => {} });
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(sdk.calls.includes('refreshBalances'));
  ac.abort();
  await assert.rejects(() => quick(s), /aborted/);
});

test('W5-LEADS-1: a quote for a spend keeps an older estimate only while the new one is at most 10 percent higher', async () => {
  const { quotedEstimate } = await import('../src/port.mjs');
  const NOW = 1_000_000;
  const fresh = (gasEstimate, source) => ({ gasEstimate, fee: 'new fee', at: NOW, ...(source === undefined ? {} : { source }) });
  const cached = (over = {}) => ({ gasEstimate: 1000n, fee: 'old fee', at: NOW - 300_000, ...over });
  for (const op of ['transfer', 'unshield']) {
    for (const [now, quoted] of [[900n, 1000n], [1000n, 1000n], [1100n, 1000n], [1101n, 1101n], [2000n, 2000n]]) {
      const e = quotedEstimate(op, fresh(now), cached());
      assert.deepEqual([e.gasEstimate, e.fee], [quoted, 'new fee'], `${op} ${now}`);
      assert.equal(e.at, quoted === 1000n ? NOW - 300_000 : NOW, 'an estimate that is kept does not get a new time');
    }
    assert.equal(quotedEstimate(op, fresh(900n), undefined).gasEstimate, 900n);
    assert.equal(quotedEstimate(op, fresh(900n), cached({ at: NOW - 300_001 })).gasEstimate, 900n, 'too old');
  }
  // A shield keeps its own rule: the estimate of the same source.
  assert.equal(quotedEstimate('shield', fresh(2000n, 'a'), cached({ source: 'a' })).gasEstimate, 1000n);
  assert.equal(quotedEstimate('shield', fresh(2000n, 'b'), cached({ source: 'a' })).gasEstimate, 2000n);
});

test('W1c-D1: poiLists fails closed unless the engine enforces POI, and reports the engine keys only with a recorded refresh', async () => {
  const { createSdkEnginePort } = await import('../src/port.mjs');
  const off = createSdkEnginePort({ ...fakePortOptions(), sdk: fakeSdk(), artifactLoads: { latest: () => null, seq: () => 0 } });
  assert.equal(typeof off.port.poiLists, 'function');
  await assert.rejects(() => off.port.poiLists(31337), /POI is not required/);
  await assert.rejects(() => off.port.poiLists(1), /31337/);
  const key = 'ab'.repeat(32);
  const sdk = fakeSdk({ POIRequired: { isRequiredForNetwork: async () => true, getRequiredListKeys: async () => [key] } });
  const on = createSdkEnginePort({ ...fakePortOptions(), sdk, artifactLoads: { latest: () => null, seq: () => 0 } });
  await assert.rejects(() => on.port.poiLists(31337), /no POI refresh/);
  const t0 = nowSec();
  await on.refreshPoiStatus();
  assert.ok(sdk.calls.includes('refreshReceivePOIsForWallet') && sdk.calls.includes('refreshSpentPOIsForWallet'));
  const pl = await on.port.poiLists(31337);
  assert.deepEqual(pl.listKeys, [key]);
  assert.ok(pl.refreshedAt >= t0 && pl.refreshedAt <= nowSec());
  const badKeys = createSdkEnginePort({ ...fakePortOptions(), sdk: fakeSdk({ POIRequired: { isRequiredForNetwork: async () => true, getRequiredListKeys: async () => ['NOT-HEX'] } }), artifactLoads: { latest: () => null, seq: () => 0 } });
  await badKeys.refreshPoiStatus();
  await assert.rejects(() => badKeys.port.poiLists(31337), /list key/);
});

test('R1-PORT restore port: receipt carries to/input/logs, nullifierStatus carries txHash, findShieldTransaction finds the Shield by npk', async () => {
  const { createSdkRestorePort } = await import('../src/port.mjs');
  const proxy = '0x610178da211fef7d417bc0e6fed39f05609ad788';
  const shieldAbi = new Interface([
    'event Shield(uint256 treeNumber, uint256 startPosition, tuple(bytes32 npk, tuple(uint8 tokenType, address tokenAddress, uint256 tokenSubID) token, uint120 value)[] commitments, tuple(bytes32[3] encryptedBundle, bytes32 shieldKey)[] shieldCiphertext, uint256[] fees)',
    'event Nullified(uint16 treeNumber, bytes32[] nullifier)',
  ]);
  const npk = `0x${'12'.repeat(32)}`;
  const other = `0x${'34'.repeat(32)}`;
  const token = '0x0000000000000000000000000000000000000abc';
  const shieldLog = (n, block, hash) => ({ address: proxy, ...shieldAbi.encodeEventLog('Shield', [0n, 0n, [[n, [0, token, 0n], 100n]], [[[`0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`], `0x${'00'.repeat(32)}`]], [1n]]), blockNumber: block, transactionHash: hash });
  const nul = `0x${'56'.repeat(32)}`;
  const nulLog = { address: proxy, ...shieldAbi.encodeEventLog('Nullified', [3, [nul]]), blockNumber: 9n, transactionHash: `0x${'99'.repeat(32)}` };
  const h1 = `0x${'a1'.repeat(32)}`;
  const getLogsCalls = [];
  const reader = {
    getBlockNumber: async () => 20n,
    call: async () => `0x${'0'.repeat(63)}1`,
    getTransactionReceipt: async (h) => (h === h1 ? { transactionHash: h1, status: 'success', blockNumber: 7n, to: proxy, logs: [{ address: proxy, topics: ['0x01'], data: '0x' }] } : null),
    getTransaction: async (h) => (h === h1 ? { hash: h1, from: '0x0000000000000000000000000000000000000001', to: proxy, input: '0xdeadbeef' } : null),
    getLogs: async (q) => {
      getLogsCalls.push(q);
      const all = [shieldLog(other, 5n, `0x${'b5'.repeat(32)}`), shieldLog(npk, 8n, `0x${'b8'.repeat(32)}`), nulLog];
      return all.filter((l) => l.address === q.address && l.blockNumber >= q.fromBlock && l.blockNumber <= q.toBlock && (q.topic0 === undefined || l.topics[0] === q.topic0));
    },
  };
  const { port } = createSdkRestorePort({ wallet: { id: null }, reader, storage: { meta: {} }, enginePort: {} });
  assert.deepEqual(await port.receipt(31337, h1), { status: 'success', blockNumber: 7, to: proxy, input: '0xdeadbeef', logs: [{ address: proxy, topics: ['0x01'], data: '0x' }] });
  assert.deepEqual(await port.receipt(31337, `0x${'00'.repeat(32)}`), { status: 'not-found' });
  assert.deepEqual(await port.nullifierStatus(31337, 3, nul), { spent: true, blockNumber: 9, txHash: `0x${'99'.repeat(32)}` });
  assert.equal(typeof port.findShieldTransaction, 'function');
  assert.equal(await port.findShieldTransaction(31337, npk, 0), `0x${'b8'.repeat(32)}`);
  assert.equal(await port.findShieldTransaction(31337, npk, 9), null, 'searches from fromBlock only');
  assert.equal(await port.findShieldTransaction(31337, `0x${'77'.repeat(32)}`, 0), null);
  assert.ok(getLogsCalls.every((q) => q.address === proxy && typeof q.fromBlock === 'bigint' && q.toBlock === 20n));
  await assert.rejects(() => port.findShieldTransaction(1, npk, 0), /31337/);
});

test('W6-CRYPTO-09: the harness snarkjs verifier passes the adapter verifier known-answer test (offline)', async (t) => {
  // snarkjs keeps bn128 worker threads alive; terminate them so the test process can exit.
  t.after(async () => {
    const curve = globalThis.curve_bn128;
    if (curve && typeof curve.terminate === 'function') await curve.terminate();
    globalThis.curve_bn128 = null;
  });
  const v = createSnarkjsProofVerifier();
  await RG.assertVerifierKnownAnswers(v);
  assert.ok(v.calls() >= 2, `known-answer test ran the verifier (${v.calls()} calls)`);
  await assert.rejects(() => RG.assertVerifierKnownAnswers(async () => true), 'an accept-all verifier fails the KAT');
});

test('REG-INFO-1 / W6S-06: the digest check of port-e2e fails when no load was recorded or when one digest differs', () => {
  const d = (x) => ({ zkeySha256: x.repeat(64), wasmSha256: 'f'.repeat(64) });
  const good = { since: 4, load: { ...d('a'), seq: 5 }, reported: d('a'), pinned: d('a'), onDisk: d('a') };
  assert.equal(artifactDigestsHold(good), true);
  const bad = {
    'nothing recorded': { load: null },
    'recorded for an earlier proof': { load: { ...good.load, seq: 4 } },
    'other bytes were loaded': { load: { ...d('b'), seq: 5 } },
    'the port told the adapter something else': { reported: d('b') },
    'the port told the adapter nothing': { reported: undefined },
    'another pin': { pinned: d('b') },
    'another file on disk': { onDisk: { ...d('a'), wasmSha256: 'e'.repeat(64) } },
    'no digest anywhere': { load: { seq: 5 }, reported: {}, pinned: {}, onDisk: {} },
  };
  for (const [name, change] of Object.entries(bad)) assert.equal(artifactDigestsHold({ ...good, ...change }), false, name);
});

test('V3T-2: the digests of the files on disk are read when the check runs, so a file that changed after the setup is seen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rgq-art-'));
  try {
    const shape = join(dir, 'artifacts-v2.1', '01x02');
    mkdirSync(shape, { recursive: true });
    for (const f of ['zkey', 'wasm']) writeFileSync(join(shape, f), `synthetic ${f}`);
    const sha = (f) => createHash('sha256').update(readFileSync(join(shape, f))).digest('hex');
    const setup = await cachedArtifactDigests('01x02', dir);
    assert.deepEqual(setup, { zkeySha256: sha('zkey'), wasmSha256: sha('wasm') });
    const holds = async () => artifactDigestsHold({ since: 0, load: { ...setup, seq: 1 }, reported: setup, pinned: setup, onDisk: await cachedArtifactDigests('01x02', dir) });
    assert.equal(await holds(), true);
    for (const f of ['zkey', 'wasm']) {
      const kept = readFileSync(join(shape, f));
      appendFileSync(join(shape, f), 'x');
      assert.equal(await holds(), false, f);
      writeFileSync(join(shape, f), kept);
      assert.equal(await holds(), true, f);
    }
    rmSync(join(shape, 'wasm'));
    await assert.rejects(holds(), /ENOENT/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.match(readFileSync(join(HARNESS, 'src/port-e2e.mjs'), 'utf8'), /\bonDisk: await K\.cachedArtifactDigests\(bShape\)/);
});

test('V3T-5: the evidence base covers every workspace that the built adapter loads', async () => {
  const { ADAPTER } = await import('../src/repo-state.mjs');
  const { REPO_ROOT } = await import('../src/paths.mjs');
  const loaded = new Set(ADAPTER);
  for (const p of ADAPTER) {
    for (const f of readdirSync(join(REPO_ROOT, p, 'dist'), { recursive: true }).filter((x) => x.endsWith('.js'))) {
      for (const [, name] of readFileSync(join(REPO_ROOT, p, 'dist', f), 'utf8').matchAll(/['"]@ghostpay\/([a-z0-9-]+)['"/]/g)) loaded.add(`packages/${name}`);
    }
  }
  assert.deepEqual([...loaded].sort(), [...ADAPTER].sort());
  assert.ok(ADAPTER.includes('packages/settlement-railgun') && ADAPTER.includes('packages/secret-box'), ADAPTER.join());
});

test('evidence names its base: the commit, changed source files and the digest of the built adapter', async () => {
  const { ADAPTER, repoState } = await import('../src/repo-state.mjs');
  const { REPO_ROOT } = await import('../src/paths.mjs');
  const git = (...a) => execFileSync('git', ['-C', REPO_ROOT, ...a], { encoding: 'utf8' }).trim();
  const s = repoState();
  assert.deepEqual(Object.keys(s).sort(), ['adapterDistSha256', 'changedFiles', 'commit']);
  assert.equal(s.commit, git('rev-parse', 'HEAD'));
  assert.ok(Array.isArray(s.changedFiles) && s.changedFiles.every((f) => ['tools/railgun-qualification', 'tools/railgun-runtime', ...ADAPTER].some((d) => f.startsWith(`${d}/`)) && !/\/evidence\//.test(f)), JSON.stringify(s.changedFiles));
  assert.match(s.adapterDistSha256, /^[0-9a-f]{64}$/);
  // A changed source file shows up, evidence files do not.
  const probe = join(HARNESS, 'src', `zz-probe-${process.pid}.mjs`);
  writeFileSync(probe, '');
  try {
    assert.ok(repoState().changedFiles.includes(relative(REPO_ROOT, probe).split('\\').join('/')));
  } finally {
    rmSync(probe);
  }
});

test('every writer of an evidence file records its base', () => {
  for (const f of ['src/e2e.mjs', 'src/port-e2e.mjs', 'src/port-recovery-e2e.mjs', 'src/provenance.mjs', 'sepolia/verify.mjs']) {
    assert.match(readFileSync(join(HARNESS, f), 'utf8'), /\bbase: repoState\(\)/, f);
  }
});
