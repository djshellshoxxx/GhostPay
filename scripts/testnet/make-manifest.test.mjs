// node --test scripts/testnet/make-manifest.test.mjs   (needs `npm run build:libs`; no network, no anvil)
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { encodeErrorResult, parseAbi } from 'viem';
import { buildManifest, readBroadcastForChain, validateAgainstSchema, validateAll } from './make-manifest.mjs';

const schema = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../deployments/schema.json'), 'utf8'));
const a = (n) => `0x${n.toString(16).padStart(40, '0')}`;
const h = (n) => `0x${n.toString(16).padStart(64, '0')}`;
const good = () => ({
  chainId: 84532, announcer: a(1), router: a(2), sweepRelayer: a(3), feeRecipient: a(4), feeBps: 25,
  deployTx: { router: h(1), sweepRelayer: h(2) }, solcVersion: '0.8.28+commit.7893614a', commit: 'ab'.repeat(20),
  bytecodeHashes: { router: h(3), sweepRelayer: h(4) }, date: '2026-01-01T00:00:00Z',
});

test('valid manifest passes schema and the chain-adapters validator', async () => {
  assert.deepEqual(validateAgainstSchema(good(), schema), []);
  await validateAll(good());
});
test('unknown key, missing field, bad address and bad date are reported', () => {
  const m = { ...good(), extra: 1, router: '0x12' };
  delete m.feeRecipient;
  m.date = 'nope';
  const errs = validateAgainstSchema(m, schema).join('\n');
  assert.match(errs, /extra: unknown key/);
  assert.match(errs, /feeRecipient: missing/);
  assert.match(errs, /router: pattern mismatch/);
  assert.match(errs, /date: bad date-time/);
});
test('policyFactory requires the other policy fields (dependentRequired)', () => {
  const errs = validateAgainstSchema({ ...good(), policyFactory: a(9) }, schema).join('\n');
  assert.match(errs, /policyImplementation: required when policyFactory present/);
});
test('legacy --copy-web fails with safe offline-signing guidance', () => {
  const script = resolve(dirname(fileURLToPath(import.meta.url)), 'make-manifest.mjs');
  const result = spawnSync(process.execPath, [script, '--copy-web'], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /sign deployments\/<chainId>\.json offline/);
  assert.match(result.stderr, /apps\/web\/deployments\/<chainId>\.json/);
});
test('feeBps outside 0..10000 and non-25 feeBps are rejected', async () => {
  assert.match(validateAgainstSchema({ ...good(), feeBps: 10001 }, schema).join(), /above maximum/);
  await assert.rejects(() => validateAll({ ...good(), feeBps: 30 }));
});
test('a .onion RPC URL is refused before any request, so the name never reaches the local DNS', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => Promise.reject(new Error('called')));
  for (const rpc of ['https://duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion', 'http://rpc.ONION.:8545/key'])
    await assert.rejects(buildManifest({ rpc }), /\.onion RPC URLs are not supported/);
  assert.equal(fetch.mock.callCount(), 0);
});
const listen = async (t, handler) => {
  const server = createServer(handler);
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
};
test('a redirect from the RPC is not followed, so a Location header cannot send a name to the local DNS', async (t) => {
  let asked = 0;
  let followed = 0;
  const target = await listen(t, (_req, res) => { followed += 1; res.writeHead(500).end(); });
  const rpc = await listen(t, (_req, res) => { asked += 1; res.writeHead(307, { location: target }).end(); });
  await assert.rejects(buildManifest({ rpc }), /HTTP request failed/);
  assert.ok(asked > 0, 'the RPC was asked');
  assert.equal(followed, 0);
});
// Not spawnSync: the local RPC above has to keep answering while the script runs.
const cli = (args, dir = dirname(fileURLToPath(import.meta.url))) => promisify(execFile)(process.execPath, [join(dir, 'make-manifest.mjs'), ...args])
  .then((r) => ({ code: 0, ...r }), (e) => e);
const chainIdRpc = (t, calls) => listen(t, (req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    const { id, method } = JSON.parse(body);
    calls.push(method);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x14a34' }));
  });
});
test('the command line says that a redirect is not followed and what to do', async (t) => {
  const rpc = await listen(t, (_req, res) => { res.writeHead(308, { location: 'http://127.0.0.1:1/' }).end(); });
  for (const args of [['--rpc', rpc, '--dry'], ['--rpc', rpc, '--check-rpc']]) {
    const r = await cli(args);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /HTTP request failed/);
    assert.match(r.stderr, /redirects are not followed\. Pass the final RPC URL and run make-manifest again\./);
  }
});
test('--check-rpc asks for the chain id only, prints it and writes no manifest', async (t) => {
  const calls = [];
  const rpc = await chainIdRpc(t, calls);
  const r = await cli(['--rpc', rpc, '--check-rpc']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, '84532\n');
  assert.deepEqual(calls, ['eth_chainId']);
  const onion = await cli(['--rpc', 'http://rpc.onion', '--check-rpc']);
  assert.equal(onion.code, 1);
  assert.match(onion.stderr, /\.onion RPC URLs are not supported/);
});
test('the command line runs when the checkout is reached through a symlinked directory', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'make-manifest-link-'));
  const link = join(dir, 'checkout');
  symlinkSync(resolve(dirname(fileURLToPath(import.meta.url)), '../..'), link);
  t.after(() => { unlinkSync(link); rmSync(dir, { recursive: true, force: true }); });
  const scripts = join(link, 'scripts/testnet');
  const calls = [];
  const r = await cli(['--rpc', await chainIdRpc(t, calls), '--check-rpc'], scripts);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, '84532\n');
  assert.deepEqual(calls, ['eth_chainId']);
  const redirecting = await listen(t, (_req, res) => { res.writeHead(308, { location: 'http://127.0.0.1:1/' }).end(); });
  const refused = await cli(['--rpc', redirecting, '--check-rpc'], scripts);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /redirects are not followed/);
});
test('a CCIP-Read revert from the RPC is not followed, so its URL list cannot send a name to the local DNS', async (t) => {
  let followed = 0;
  const target = await listen(t, (_req, res) => { followed += 1; res.writeHead(500).end(); });
  const data = encodeErrorResult({
    abi: parseAbi(['error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)']),
    errorName: 'OffchainLookup',
    args: [a(2), [`${target}/{sender}/{data}`], '0x', '0x00000000', '0x'],
  });
  const calls = [];
  const rpc = await listen(t, (req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const { id, method } = JSON.parse(body);
      calls.push(method);
      const reply = method === 'eth_chainId' ? { result: '0x14a34' } : { error: { code: 3, message: 'execution reverted', data } };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, ...reply }));
    });
  });
  const dir = mkdtempSync(join(tmpdir(), 'make-manifest-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const broadcastPath = join(dir, 'run-latest.json');
  const create = (contractName, address) => ({ contractName, transactionType: 'CREATE', contractAddress: address, hash: h(1) });
  writeFileSync(broadcastPath, JSON.stringify({ transactions: [create('GhostPayRouter', a(2)), create('GhostPaySweepRelayer', a(3))] }));
  await assert.rejects(buildManifest({ rpc, broadcastPath }));
  assert.ok(calls.includes('eth_call'), 'the contract read was answered with the revert');
  assert.equal(followed, 0);
});
test('policy broadcast must exist and match the RPC chain before any contract read', async (t) => {
  const calls = [];
  const rpc = await chainIdRpc(t, calls);
  const dir = mkdtempSync(join(tmpdir(), 'make-manifest-policy-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const create = (contractName, address) => ({ contractName, transactionType: 'CREATE', contractAddress: address, hash: h(1) });
  const broadcastPath = join(dir, 'run-latest.json');
  writeFileSync(broadcastPath, JSON.stringify({ chain: 84532, transactions: [create('GhostPayRouter', a(2)), create('GhostPaySweepRelayer', a(3))] }));

  const wrongPolicyPath = join(dir, 'policy-wrong-chain.json');
  writeFileSync(wrongPolicyPath, JSON.stringify({ chain: 11155111, transactions: [create('PolicyAccount', a(5)), create('PolicyAccountFactory', a(6))] }));
  await assert.rejects(
    buildManifest({ rpc, broadcastPath, policyBroadcastPath: wrongPolicyPath }),
    /policy broadcast chain 11155111 != rpc chain 84532/,
  );

  const missingPolicyPath = join(dir, 'policy-missing.json');
  await assert.rejects(
    buildManifest({ rpc, broadcastPath, policyBroadcastPath: missingPolicyPath }),
    /policy broadcast file not found:/,
  );

  assert.deepEqual(calls, ['eth_chainId', 'eth_chainId']);
});
test('readBroadcastForChain validates chain when present and preserves omitted chain', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'make-manifest-chain-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const write = (name, value) => {
    const filePath = join(dir, name);
    writeFileSync(filePath, JSON.stringify(value));
    return filePath;
  };
  assert.equal(readBroadcastForChain(write('match.json', { chain: 84532 }), 84532, 'broadcast').chain, 84532);
  assert.equal(readBroadcastForChain(write('omitted.json', { transactions: [] }), 84532, 'broadcast').chain, undefined);
  assert.throws(() => readBroadcastForChain(write('bad.json', { chain: 11155111 }), 84532, 'broadcast'), /broadcast chain 11155111 != rpc chain 84532/);
  assert.throws(() => readBroadcastForChain(write('null.json', { chain: null }), 84532, 'policy broadcast'), /policy broadcast chain null != rpc chain 84532/);
  assert.throws(() => readBroadcastForChain(write('empty.json', { chain: '' }), 84532, 'policy broadcast'), /policy broadcast chain  != rpc chain 84532/);
});
