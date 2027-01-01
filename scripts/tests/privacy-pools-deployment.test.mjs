// Offline tests for scripts/privacy-pools/verify-sepolia-deployment.mjs.
//
// A local JSON-RPC server stands in for each public node so the real viem transport, ABI coding and check
// logic run unchanged. The pins are synthetic (their code hashes are computed from the synthetic code here),
// because no offline server can serve bytes that hash to the real Sepolia pins.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  decodeFunctionData,
  encodeFunctionResult,
  encodePacked,
  getAddress,
  keccak256,
  pad,
  parseAbi,
  toHex,
} from 'viem';

import { main, verifyUsage } from '../privacy-pools/verify-sepolia-deployment.mjs';
import { matchBytecode } from '../privacy-pools/bytecode-match.mjs';
import { privacyPoolsHexValues } from '../privacy-pools/manifest-pins.mjs';
import { PINS } from '../privacy-pools/sepolia-pins.mjs';
import { pushConstants, vkeyElements } from '../privacy-pools/vkey.mjs';

const CHAIN_ID = 11155111;
const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const ABI = parseAbi([
  'function scopeToPool(uint256) view returns (address)',
  'function assetConfig(address) view returns (address,uint256,uint256,uint256)',
  'function latestRoot() view returns (uint256)',
  'function hasRole(bytes32,address) view returns (bool)',
  'function ENTRYPOINT() view returns (address)',
  'function ASSET() view returns (address)',
  'function SCOPE() view returns (uint256)',
  'function WITHDRAWAL_VERIFIER() view returns (address)',
  'function RAGEQUIT_VERIFIER() view returns (address)',
  'function dead() view returns (bool)',
]);

const addr = (n) => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
/** Bytecode that pushes every value, so each one is a real PUSH32 immediate. */
const pushes = (values) =>
  `0x${values.map((v) => `7f${BigInt(v).toString(16).padStart(64, '0')}50`).join('')}00`;

function fakeVkey(nPublic, seed) {
  let n = BigInt(seed);
  const next = () => String((n += 7919n));
  const g1 = () => [next(), next(), '1'];
  const g2 = () => [
    [next(), next()],
    [next(), next()],
    ['1', '0'],
  ];
  return {
    protocol: 'groth16',
    curve: 'bn128',
    nPublic,
    vk_alpha_1: g1(),
    vk_beta_2: g2(),
    vk_gamma_2: g2(),
    vk_delta_2: g2(),
    IC: Array.from({ length: nPublic + 1 }, g1),
  };
}

/** A synthetic but internally consistent deployment: pins plus the chain state they describe. */
function makeWorld() {
  const vkeys = { withdraw: fakeVkey(8, 1000), commitment: fakeVkey(4, 900000) };
  const entrypoint = addr(0xe1);
  const implementation = addr(0x1a);
  const withdrawVerifier = addr(0x5a);
  const commitmentVerifier = addr(0x5b);
  const owner = addr(0x0b0b);
  const code = {
    [entrypoint]: '0x6001600201',
    [implementation]: '0x6003600401',
    [withdrawVerifier]: pushes(vkeyElements(vkeys.withdraw)),
    [commitmentVerifier]: pushes(vkeyElements(vkeys.commitment)),
    [addr(0x73)]: '0x60736001',
    [addr(0x74)]: '0x60746001',
    [addr(0xd1)]: '0x60d16001',
  };
  const poolDefs = {
    ETH: {
      address: addr(0x100),
      asset: getAddress('0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'),
      min: '1000000000000000',
      relay: '100',
    },
    USDC: { address: addr(0x200), asset: addr(0xd1), min: '10000000', relay: '3000' },
  };
  const pools = {};
  const assetConfig = {};
  for (const [symbol, d] of Object.entries(poolDefs)) {
    code[d.address] = `0x60${symbol === 'ETH' ? 'aa' : 'bb'}6001`;
    const scope = String(
      BigInt(
        keccak256(encodePacked(['address', 'uint256', 'address'], [d.address, BigInt(CHAIN_ID), d.asset])),
      ) % FIELD,
    );
    pools[symbol] = {
      address: d.address,
      asset: d.asset,
      scope,
      codehash: keccak256(code[d.address]),
      config: { minimumDepositAmount: d.min, vettingFeeBPS: '100', maxRelayFeeBPS: d.relay },
    };
    assetConfig[d.asset] = [d.address, BigInt(d.min), 100n, BigInt(d.relay)];
  }
  const pin = (address) => ({ address, codehash: keccak256(code[address]) });
  const pins = {
    chainId: CHAIN_ID,
    upstream: { repo: 'example/core', commit: 'c'.repeat(40) },
    entrypoint: pin(entrypoint),
    implementation: pin(implementation),
    verifiers: {
      withdraw: { ...pin(withdrawVerifier), nPublic: 8 },
      commitment: { ...pin(commitmentVerifier), nPublic: 4 },
    },
    libraries: { PoseidonT3: pin(addr(0x73)), PoseidonT4: pin(addr(0x74)) },
    tokens: { USDC: pin(addr(0xd1)) },
    owner,
    pools,
  };
  return {
    pins,
    vkeys,
    code,
    assetConfig,
    blockHash: `0x${'ab'.repeat(32)}`,
    implementationSlot: pad(implementation),
    roles: new Set([
      `${keccak256(toHex('OWNER_ROLE'))}:${owner}`,
      `${keccak256(toHex('ASP_POSTMAN'))}:${owner}`,
    ]),
  };
}

function answer(world, method, params) {
  const { pins } = world;
  if (method === 'eth_chainId') return toHex(CHAIN_ID);
  if (method === 'eth_getBlockByNumber') return { number: '0x64', hash: world.blockHash, transactions: [] };
  if (method === 'eth_getCode') return world.code[getAddress(params[0])] ?? '0x';
  if (method === 'eth_getStorageAt') return params[1] === IMPL_SLOT ? world.implementationSlot : pad('0x00');
  if (method !== 'eth_call') throw new Error(`unsupported ${method}`);
  const to = getAddress(params[0].to);
  if (!world.code[to]) return '0x';
  const { functionName, args } = decodeFunctionData({ abi: ABI, data: params[0].data });
  const symbol = Object.keys(pins.pools).find((s) => pins.pools[s].address === to);
  const pool = symbol && pins.pools[symbol];
  const result = {
    scopeToPool: () => Object.values(pins.pools).find((p) => BigInt(p.scope) === args[0])?.address ?? addr(0),
    assetConfig: () => world.assetConfig[getAddress(args[0])],
    latestRoot: () => 42n,
    hasRole: () => world.roles.has(`${args[0]}:${getAddress(args[1])}`),
    ENTRYPOINT: () => pins.entrypoint.address,
    ASSET: () => pool.asset,
    SCOPE: () => BigInt(pool.scope),
    WITHDRAWAL_VERIFIER: () => pins.verifiers.withdraw.address,
    RAGEQUIT_VERIFIER: () => pins.verifiers.commitment.address,
    dead: () => false,
  }[functionName]();
  return encodeFunctionResult({ abi: ABI, functionName, result });
}

async function serve(t, world) {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const { id, method, params } = JSON.parse(body);
      let reply;
      try {
        reply = { jsonrpc: '2.0', id, result: answer(world, method, params) };
      } catch (error) {
        reply = { jsonrpc: '2.0', id, error: { code: -32000, message: error.message } };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });
  // No host: dual stack, so both 127.0.0.1 and localhost (either family) reach it.
  await new Promise((done) => server.listen(0, done));
  t.after(() => new Promise((done) => server.close(done)));
  return server.address().port;
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pp-verify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Runs the CLI against two fake nodes on different host names and returns exit code plus evidence. */
async function run(t, world, { second = world, args = [], artifactPins } = {}) {
  const [a, b] = [await serve(t, world), await serve(t, second)];
  const out = join(tempDir(t), 'evidence.json');
  const logs = [];
  const code = await main([...args, '--out', out], {
    env: { PP_SEPOLIA_RPC_A: `http://127.0.0.1:${a}`, PP_SEPOLIA_RPC_B: `http://localhost:${b}` },
    pins: world.pins,
    artifactPins,
    retryCount: 0,
    log: (line) => logs.push(line),
  });
  const evidence = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : undefined;
  return { code, evidence, logs: logs.join('\n') };
}

const failedNames = (evidence) => [...new Set(evidence.checks.filter((c) => !c.ok).map((c) => c.name))];

function artifactDir(t, world) {
  const dir = tempDir(t);
  const files = {
    'commitment.vkey': JSON.stringify(world.vkeys.commitment),
    'withdraw.vkey': JSON.stringify(world.vkeys.withdraw),
    'commitment.wasm': 'cw',
    'commitment.zkey': 'cz',
    'withdraw.wasm': 'ww',
    'withdraw.zkey': 'wz',
  };
  const artifactPins = {};
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
    artifactPins[name] = sha256(content);
  }
  return { dir, artifactPins };
}

test('a consistent deployment passes on both nodes and writes evidence', async (t) => {
  const { code, evidence } = await run(t, makeWorld());
  assert.equal(code, 0, JSON.stringify(evidence && failedNames(evidence)));
  assert.equal(evidence.summary.failed, 0);
  assert.equal(evidence.summary.checks, evidence.checks.length);
  assert.equal(evidence.chainId, CHAIN_ID);
  assert.equal(evidence.block.number, '100');
  assert.deepEqual(evidence.rpcHosts, ['127.0.0.1', 'localhost']);
  assert.deepEqual(evidence.inputs, { artifacts: false, forgeOut: false });
  const names = new Set(evidence.checks.map((c) => c.name));
  for (const required of [
    'EIP-1967 implementation slot',
    'entrypoint codehash',
    'ETH scope recomputed',
    'USDC asset config',
    'pinned account holds OWNER_ROLE',
    'pinned account holds ASP_POSTMAN',
  ]) {
    assert.ok(names.has(required), required);
  }
});

test('an implementation swap behind an unchanged proxy fails closed', async (t) => {
  const world = makeWorld();
  world.implementationSlot = pad(addr(0xbad));
  const { code, evidence } = await run(t, world);
  assert.equal(code, 1);
  assert.deepEqual(failedNames(evidence), ['EIP-1967 implementation slot']);
});

test('nodes that disagree on the finalized block fail the run', async (t) => {
  const world = makeWorld();
  const { code, evidence } = await run(t, world, { second: { ...world, blockHash: `0x${'cd'.repeat(32)}` } });
  assert.equal(code, 1);
  assert.deepEqual(failedNames(evidence), ['RPCs agree on finalized block hash']);
});

test('one node serving different pool code fails only on that node', async (t) => {
  const world = makeWorld();
  const second = { ...world, code: { ...world.code, [world.pins.pools.ETH.address]: '0x6000' } };
  const { code, evidence } = await run(t, world, { second });
  assert.equal(code, 1);
  assert.deepEqual(
    evidence.checks.filter((c) => !c.ok).map((c) => [c.rpc, c.name]),
    [['localhost', 'ETH pool codehash']],
  );
});

test('a changed fee cap in the asset config is reported', async (t) => {
  const world = makeWorld();
  world.assetConfig[world.pins.pools.ETH.asset][3] = 3000n;
  const { code, evidence } = await run(t, world);
  assert.equal(code, 1);
  assert.deepEqual(failedNames(evidence), ['ETH asset config']);
});

test('a pinned address with no code is a mismatch, not a crash', async (t) => {
  const world = makeWorld();
  delete world.code[world.pins.pools.USDC.address];
  const { code, evidence } = await run(t, world);
  assert.equal(code, 1);
  assert.ok(failedNames(evidence).includes('USDC pool codehash'));
  assert.ok(failedNames(evidence).includes('USDC ENTRYPOINT'));
});

test('a role moved away from the pinned account is reported', async (t) => {
  const world = makeWorld();
  world.roles.delete(`${keccak256(toHex('ASP_POSTMAN'))}:${world.pins.owner}`);
  const { code, evidence } = await run(t, world);
  assert.equal(code, 1);
  assert.deepEqual(failedNames(evidence), ['pinned account holds ASP_POSTMAN']);
});

test('artifact files and verification keys are checked when a directory is given', async (t) => {
  const world = makeWorld();
  const { dir, artifactPins } = artifactDir(t, world);
  const { code, evidence } = await run(t, world, { args: ['--artifacts', dir], artifactPins });
  assert.equal(code, 0, JSON.stringify(evidence && failedNames(evidence)));
  assert.equal(evidence.inputs.artifacts, true);
  assert.deepEqual(evidence.artifactSha256, artifactPins);
  const names = evidence.checks.map((c) => c.name);
  assert.ok(names.includes('withdraw vkey constants in verifier'));
  assert.ok(names.includes('commitment vkey constants in verifier'));
  assert.ok(names.includes('artifact sha256 withdraw.zkey'));
});

test('a verification key that the deployed verifier does not embed fails', async (t) => {
  const world = makeWorld();
  const { dir, artifactPins } = artifactDir(t, world);
  const other = JSON.stringify(fakeVkey(8, 5555555));
  writeFileSync(join(dir, 'withdraw.vkey'), other);
  const { code, evidence } = await run(t, world, {
    args: ['--artifacts', dir],
    artifactPins: { ...artifactPins, 'withdraw.vkey': sha256(other) },
  });
  assert.equal(code, 1);
  assert.deepEqual(failedNames(evidence), ['withdraw vkey constants in verifier']);
});

test('an artifact that does not match its pinned digest fails', async (t) => {
  const world = makeWorld();
  const { dir, artifactPins } = artifactDir(t, world);
  writeFileSync(join(dir, 'withdraw.zkey'), 'tampered');
  const { code, evidence } = await run(t, world, { args: ['--artifacts', dir], artifactPins });
  assert.equal(code, 1);
  assert.deepEqual(failedNames(evidence), ['artifact sha256 withdraw.zkey']);
});

test('an unreachable node exits 2 and never prints the RPC path or key', async (t) => {
  const world = makeWorld();
  const port = await serve(t, world);
  const logs = [];
  const code = await main([], {
    // Port 9 is the discard port; nothing listens there in CI.
    env: {
      PP_SEPOLIA_RPC_A: `http://127.0.0.1:${port}`,
      PP_SEPOLIA_RPC_B: 'http://localhost:9/v3/super-secret-key?token=abc',
    },
    pins: world.pins,
    retryCount: 0,
    log: (line) => logs.push(line),
  });
  assert.equal(code, 2);
  assert.match(logs.join('\n'), /could not verify/);
  assert.doesNotMatch(logs.join('\n'), /super-secret-key|token=abc/);
});

test('the same host twice, a non-URL or an unknown flag is a usage error', async () => {
  for (const [argv, env] of [
    [[], { PP_SEPOLIA_RPC_A: 'http://node.example/a', PP_SEPOLIA_RPC_B: 'http://node.example/b' }],
    [[], { PP_SEPOLIA_RPC_A: 'https://sepolia.drpc.org', PP_SEPOLIA_RPC_B: 'https://sepolia.drpc.org.' }],
    [[], { PP_SEPOLIA_RPC_A: 'not a url' }],
    [['--nope'], {}],
    [['--artifacts'], {}],
  ]) {
    const logs = [];
    assert.equal(await main(argv, { env, log: (line) => logs.push(line) }), 2, JSON.stringify([argv, env]));
    assert.ok(logs.join('\n').includes(verifyUsage), logs.join('\n'));
  }
});

test('pushConstants reads PUSH immediates only, not raw byte runs', () => {
  // PUSH2 0x0102, then PUSH32 whose immediate contains the bytes "61 0a0b" which must not count as a push.
  const code = `0x610102${'7f'}${'00'.repeat(28)}610a0b00`;
  const found = pushConstants(code);
  assert.ok(found.has(0x0102n));
  assert.ok(found.has(0x610a0b00n));
  assert.ok(!found.has(0x0a0bn));
});

test('vkeyElements lists every field element of a groth16 key', () => {
  assert.equal(vkeyElements(fakeVkey(8, 1)).length, 32);
  assert.equal(vkeyElements(fakeVkey(4, 1)).length, 24);
});

test('matchBytecode masks immutables and library slots, and checks the linked address', () => {
  const lib = addr(0x73);
  const word = (hex) => hex.replace(/^0x/, '').toLowerCase();
  // 2 code bytes | 20-byte library slot | 4 immutable bytes | 2 code bytes
  const artifact = {
    object: `0x6001${'00'.repeat(20)}000000006002`,
    linkReferences: { 'P.sol': { PoseidonT3: [{ start: 2, length: 20 }] } },
    immutableReferences: { 7: [{ start: 22, length: 4 }] },
  };
  const code = `0x6001${word(lib)}deadbeef6002`;
  assert.deepEqual(matchBytecode({ artifact, code, libraries: { PoseidonT3: lib } }), { ok: true });
  assert.equal(
    matchBytecode({ artifact, code: `${code.slice(0, -2)}ff`, libraries: { PoseidonT3: lib } }).ok,
    false,
  );
  assert.match(matchBytecode({ artifact, code, libraries: { PoseidonT3: addr(0x74) } }).detail, /PoseidonT3/);
  assert.match(matchBytecode({ artifact, code: '0x6001', libraries: {} }).detail, /length/);
});

test('matchBytecode masks a library self address', () => {
  const self = addr(0x1234);
  const artifact = { object: `0x73${'00'.repeat(20)}3014`, linkReferences: {}, immutableReferences: {} };
  const code = `0x73${self.slice(2).toLowerCase()}3014`;
  assert.equal(matchBytecode({ artifact, code, selfAddress: self, libraries: {} }).ok, true);
  assert.equal(matchBytecode({ artifact, code, selfAddress: addr(0x9), libraries: {} }).ok, false);
});

test('matchBytecode rejects invalid hex and verifies links before masking immutables', () => {
  assert.equal(matchBytecode({ artifact: { object: '0x6001' }, code: '0x6001zz', libraries: {} }).ok, false);
  assert.equal(matchBytecode({ artifact: { object: '0x6001' }, code: '0x6001a', libraries: {} }).ok, false);
  assert.equal(matchBytecode({ artifact: { object: '0x0x6001' }, code: '0x6001', libraries: {} }).ok, false);
  const overlap = {
    object: `0x6001${'00'.repeat(20)}6002`,
    linkReferences: { 'P.sol': { Lib: [{ start: 2, length: 20 }] } },
    immutableReferences: { 1: [{ start: 2, length: 20 }] },
  };
  const code = `0x6001${'de'.repeat(20)}6002`;
  assert.equal(matchBytecode({ artifact: overlap, code, libraries: { Lib: `0x${'00'.repeat(20)}` } }).ok, false);
  assert.equal(matchBytecode({ artifact: overlap, code, libraries: { Lib: `0x${'de'.repeat(20)}` } }).ok, true);
});

test('--forge-out compares every pinned contract byte for byte', async (t) => {
  const world = makeWorld();
  const out = tempDir(t);
  const names = {
    ERC1967Proxy: world.pins.entrypoint.address,
    Entrypoint: world.pins.implementation.address,
    PrivacyPoolSimple: world.pins.pools.ETH.address,
    PrivacyPoolComplex: world.pins.pools.USDC.address,
    WithdrawalVerifier: world.pins.verifiers.withdraw.address,
    CommitmentVerifier: world.pins.verifiers.commitment.address,
    PoseidonT3: world.pins.libraries.PoseidonT3.address,
    PoseidonT4: world.pins.libraries.PoseidonT4.address,
  };
  for (const [name, address] of Object.entries(names)) {
    mkdirSync(join(out, `${name}.sol`), { recursive: true });
    writeFileSync(
      join(out, `${name}.sol`, `${name}.json`),
      JSON.stringify({ deployedBytecode: { object: world.code[address] } }),
    );
  }
  const good = await run(t, world, { args: ['--forge-out', out] });
  assert.equal(good.code, 0, JSON.stringify(good.evidence && failedNames(good.evidence)));
  assert.equal(good.evidence.checks.filter((c) => c.name.startsWith('bytecode ')).length, 16);

  writeFileSync(
    join(out, 'Entrypoint.sol', 'Entrypoint.json'),
    JSON.stringify({ deployedBytecode: { object: '0x6003600402' } }),
  );
  const bad = await run(t, world, { args: ['--forge-out', out] });
  assert.equal(bad.code, 1);
  assert.deepEqual(failedNames(bad.evidence), ['bytecode Entrypoint']);
});

test('privacyPoolsHexValues sees the privacy-pools entry and shared constants, not other routes', () => {
  const source = [
    `const SHARED = '${addr(1)}';`,
    `entries: [ { route: 'privacy-pools', /* route: 'other' */ contracts: { entrypoint: '${addr(2)}' } },`,
    `{ route: 'railgun', contracts: { proxy: '${addr(3)}' } },`,
    `{ 'route': 'privacy-pools', contracts: { pool: '${addr(4)}' } } ]`,
  ].join('\n');
  assert.deepEqual(privacyPoolsHexValues(source), [addr(1), addr(2), addr(4)]);
});

test('every Privacy Pools address and code hash in the app manifest is covered by the provenance pins', () => {
  const source = readFileSync(
    new URL('../../packages/external-pools/src/manifest-data.ts', import.meta.url),
    'utf8',
  );
  const known = new Set(
    JSON.stringify(PINS)
      .toLowerCase()
      .match(/0x[0-9a-f]{40,64}/g),
  );
  known.add(IMPL_SLOT);
  assert.deepEqual(
    privacyPoolsHexValues(source).filter((value) => !known.has(value.toLowerCase())),
    [],
  );
});

test('verify-sepolia-deployment rejects .onion RPC URLs without echoing the host', async () => {
  const onion = 'https://secretpoolservice.ONION./rpc';
  const logs = [];
  const code = await main([], {
    env: { PP_SEPOLIA_RPC_A: onion, PP_SEPOLIA_RPC_B: 'https://rpc.example' },
    log: (line) => { logs.push(String(line)); },
  });
  assert.equal(code, 2);
  const output = logs.join('\n');
  assert.match(output, /must not use a \.onion host/);
  assert.equal(output.includes('secretpoolservice'), false);
});
