import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPublicClient, custom, encodeErrorResult } from 'viem';
import { ghostPaySweepRelayerAbi } from '@ghostpay/chain-adapters';
import { estimateOnUpstream, receiptOf, requireReplayRefused } from './rehearse-fork.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const script = fileURLToPath(new URL('./rehearse-fork.mjs', import.meta.url));
// No anvil or forge on PATH: a refusal has to come before anything is started.
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { PATH: '' }, timeout: 30_000 });

test('refuses anything but an enabled testnet, an https upstream and well-formed numbers, before starting a node', () => {
  const refused = [
    [[], /usage/], [['--chain'], /usage/], [['--chain', '84532', '--key', '0x01'], /usage/], [['--chain', '84532', '--port', '80'], /usage/],
    [['--chain', '84532', '--gas-multiplier', '99'], /usage/], [['--chain', '1'], /not an enabled testnet/], [['--chain', '8453'], /not an enabled testnet/],
    [['--chain', '84532', '--fork-url', 'http://203.0.113.1/token'], /must be https/],
  ];
  for (const [args, reason] of refused) {
    const result = run(...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, reason, args.join(' '));
    assert.equal(result.stdout, '', args.join(' '));
    assert.ok(!result.stderr.includes('203.0.113.1'), 'an endpoint is never echoed');
  }
});

// ---- The script against stand-ins for anvil, forge and make-manifest. No network and no real node is used.

const ACCOUNTS = ['0x1111111111111111111111111111111111111111'];
/** The login is the start of the password, the first path part is the start of the key, and two parts are percent-encoded. */
const UPSTREAM = 'https://user-0123:user-0123%2B4567@rpc.invalid/path-key/path-key-89abcdef?auth=query%2Fkey-fedcba98';
const SECRETS = /user-0123|4567|path-key|89abcdef|query|fedcba98/;

/** Answers just enough of the node API for the script to reach forge. */
const node = ({ accounts = ACCOUNTS, code = { result: '0x00' } } = {}) => `
if (process.argv.includes('--config-out')) fs.writeFileSync(arg('--config-out'), ${JSON.stringify(JSON.stringify({ available_accounts: ACCOUNTS }))});
const answers = { eth_chainId: { result: '0x14a34' }, eth_accounts: { result: ${JSON.stringify(accounts)} }, eth_getCode: ${JSON.stringify(code)}, anvil_setBalance: { result: null },
  anvil_nodeInfo: { result: { forkConfig: { forkUrl: arg('--fork-url'), forkBlockNumber: 1 } } } };
process.getBuiltinModule('node:http').createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => { body += chunk; }).on('end', () => {
    const { id, method } = JSON.parse(body);
    if (process.argv.includes('--parent')) { try { process.kill(Number(arg('--parent')), 'SIGKILL'); } catch { /* already gone */ } }
    setTimeout(() => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ jsonrpc: '2.0', id, ...answers[method] })); }, 50);
  });
}).listen(Number(arg('--port')), '127.0.0.1');`;
/** The started process dies while another one answers on its port. */
const replacedNode = `if (process.argv.includes('--parent')) {${node()}
} else process.getBuiltinModule('node:child_process').spawn(process.execPath, [process.argv[1], ...process.argv.slice(2), '--parent', String(process.pid)], { detached: true, stdio: 'ignore' });`;
const fails = (stderr) => `process.stderr.write(${JSON.stringify(stderr)}, () => process.exit(1));`;
const HANGS = '/* until it is ended */';
const IGNORES_SIGTERM = "process.on('SIGTERM', () => {});";
/** Leaves the broadcast record that the script reads next. */
const DEPLOYS = `const dir = process.env.FOUNDRY_BROADCAST + '/Deploy.s.sol/84532';
fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(dir + '/run-latest.json', '{"receipts":[],"transactions":[]}'); process.exit(0);`;

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const freePort = async () => {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
};

/** Starts a copy of the script in its own tree, so that PATH, TMPDIR and packages/contracts are private to the test. */
async function start(t, { anvil = node(), forge = fails('stand-in'), makeManifest = HANGS, env = {}, port, dotenv } = {}) {
  const tree = await realpath(await mkdtemp(join(tmpdir(), 'rehearse-fork-test-')));
  const [bin, temp, scripts, contracts, config] = ['bin', 'tmp', 'scripts/testnet', 'packages/contracts', 'packages/chain-adapters/config'].map((p) => join(tree, p));
  for (const dir of [bin, temp, scripts, join(contracts, 'cache'), config]) await mkdir(dir, { recursive: true });
  await symlink(join(ROOT, 'node_modules'), join(tree, 'node_modules'));
  for (const file of ['rehearse-fork.mjs', 'evidence.mjs']) await copyFile(join(ROOT, 'scripts/testnet', file), join(scripts, file));
  await writeFile(join(contracts, 'cache/solidity-files-cache.json'), '{}');
  if (dotenv !== undefined) await writeFile(join(contracts, '.env'), dotenv);
  const sources = JSON.parse(await readFile(join(ROOT, 'packages/chain-adapters/config/evidence-sources.json'), 'utf8'));
  // keccak256(0x00), the code that the stand-in node reports for the announcer.
  sources.announcer.codehash = '0xbc36789e7a1e281436464229828f817d6612f7b477d66591ff96a9e064bcc98a';
  await writeFile(join(config, 'evidence-sources.json'), JSON.stringify(sources));
  // Every stand-in records its process id and environment, and ends by itself if a test leaves it behind.
  const standIn = async (name, path, body) => {
    await writeFile(path, `#!${process.execPath}
const fs = process.getBuiltinModule('node:fs');
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
setTimeout(() => process.exit(9), 30_000);
const record = ${JSON.stringify(join(bin, name))} + (process.argv.includes('--parent') ? '-replacement' : '');
fs.writeFileSync(record + '.tmp', JSON.stringify({ pid: process.pid, env: process.env })); fs.renameSync(record + '.tmp', record + '.json');
${body}
`);
    await chmod(path, 0o755);
  };
  await standIn('anvil', join(bin, 'anvil'), anvil);
  await standIn('forge', join(bin, 'forge'), forge);
  await standIn('make-manifest', join(scripts, 'make-manifest.mjs'), makeManifest);

  const usedPort = port ?? await freePort();
  const child = spawn(process.execPath, [join(scripts, 'rehearse-fork.mjs'), '--chain', '84532', '--port', String(usedPort), '--fork-url', UPSTREAM],
    { env: { PATH: bin, HOME: tree, TMPDIR: temp, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const result = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => { result[name] += text; });
  const ended = once(child, 'close').then(([code, signal]) => ({ ...result, code, signal }));
  /** What a stand-in recorded, or undefined if it was never started. */
  const seen = async (name) => { try { return JSON.parse(await readFile(join(bin, `${name}.json`), 'utf8')); } catch { return undefined; } };
  t.after(async () => {
    child.kill('SIGKILL');
    for (const name of ['anvil', 'anvil-replacement', 'forge', 'make-manifest']) { const { pid } = await seen(name) ?? {}; if (pid !== undefined && alive(pid)) process.kill(pid, 'SIGKILL'); }
    await rm(tree, { recursive: true, force: true, maxRetries: 5 });
  });
  return { child, ended, seen, port: usedPort, left: () => readdir(temp) };
}
const recorded = async (seen, name) => {
  for (let i = 0; i < 400; i++) { const record = await seen(name); if (record !== undefined) return record; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error(`${name} was not started`);
};

test('refuses a port that is already taken before starting anything', async (t) => {
  const other = createServer((socket) => socket.destroy()).listen(0, '127.0.0.1');
  await once(other, 'listening');
  t.after(() => other.close());
  const { port } = other.address();
  const { ended, seen, left } = await start(t, { port });
  const { code, stdout, stderr } = await ended;
  assert.equal(code, 1);
  assert.match(stderr, new RegExp(`^FORK REHEARSAL FAILED: port ${port} on 127\\.0\\.0\\.1 is already in use`));
  assert.equal(stdout, '');
  assert.equal(await seen('anvil'), undefined, 'no node is started');
  assert.deepEqual(await left(), []);
});

test('refuses a node that does not hold the random accounts of the anvil it started', async (t) => {
  const { ended, seen, left } = await start(t, { anvil: node({ accounts: ['0x2222222222222222222222222222222222222222'] }) });
  const { code, stdout, stderr } = await ended;
  assert.equal(code, 1);
  assert.match(stderr, /^FORK REHEARSAL FAILED: the local node is not the one started by this run/);
  assert.equal(stdout, '');
  assert.equal(await seen('forge'), undefined, 'nothing is deployed to it');
  assert.deepEqual(await left(), [], 'the file with the account keys is gone');
});

test('refuses to go on when its own anvil has ended, even if something else answers on the port', async (t) => {
  const { ended, seen } = await start(t, { anvil: replacedNode });
  const { code, stdout, stderr } = await ended;
  assert.equal(code, 1);
  assert.match(stderr, /^FORK REHEARSAL FAILED: the anvil started by this run has ended/);
  assert.equal(stdout, '');
  assert.equal(await seen('forge'), undefined);
});

test('never prints the upstream endpoint when a child process or the local node fails', async (t) => {
  const texts = [
    `error sending request for url (${UPSTREAM})`, 'path /path-key/path-key-89abcdef and search ?auth=query%2Fkey-fedcba98', 'key path-key-89abcdef, token query%2Fkey-fedcba98, login user-0123 user-0123%2B4567',
    // A server can repeat them decoded.
    'key path-key-89abcdef, token query/key-fedcba98, login user-0123:user-0123+4567',
    // Only the end of a long text is printed: that cut must not leave half a key.
    `${UPSTREAM}${'.'.repeat(1980)}`,
  ];
  for (const text of texts) {
    const { stderr } = await (await start(t, { forge: fails(`before ${text} after`) })).ended;
    assert.match(stderr, /^FORK REHEARSAL FAILED: a child process failed:\n/, text);
    assert.match(stderr, / after\n$/, 'the rest of the text stays');
    assert.doesNotMatch(stderr, SECRETS);
  }
  const { stderr } = await (await start(t, { anvil: node({ code: { error: { code: -32000, message: `error sending request for url (${UPSTREAM})` } } }) })).ended;
  assert.match(stderr, /^FORK REHEARSAL FAILED: /);
  assert.match(stderr, /error sending request/);
  assert.doesNotMatch(stderr, SECRETS);
});

for (const [signal, code, stand] of [
  ['SIGINT', 130, { forge: HANGS }], ['SIGTERM', 143, { forge: HANGS }], ['SIGHUP', 129, { forge: HANGS }],
  ['SIGTERM', 143, { forge: IGNORES_SIGTERM }], ['SIGTERM', 143, { forge: DEPLOYS, makeManifest: HANGS }],
]) {
  const running = stand.makeManifest === undefined ? 'forge' : 'make-manifest';
  test(`${signal} ends anvil and ${stand.forge === IGNORES_SIGTERM ? 'a stubborn' : 'a running'} ${running}, removes the temp directory and exits ${code}`, async (t) => {
    const { child, ended, seen, left } = await start(t, stand);
    const pids = [(await recorded(seen, running)).pid, (await recorded(seen, 'anvil')).pid];
    assert.deepEqual(pids.map(alive), [true, true]);
    assert.equal((await left()).length, 1);
    // Let a stand-in install its own handler first.
    await new Promise((r) => setTimeout(r, 200));
    child.kill(signal);
    const asked = Date.now();
    const result = await ended;
    assert.ok(Date.now() - asked < 15_000, 'a child that ignores the signal is killed; a stand-in would end by itself after 30 s');
    assert.deepEqual([result.code, result.signal], [code, null]);
    assert.deepEqual(pids.map(alive), [false, false]);
    assert.deepEqual(await left(), []);
    assert.equal(result.stderr, `FORK REHEARSAL FAILED: stopped by ${signal}\n`);
  });
}

test('a closed output does not end the run before the cleanup', async (t) => {
  // Two lines are printed before the failure: Node itself ignores only the first failed write of console.log.
  const { child, ended, seen, left } = await start(t, { forge: DEPLOYS, makeManifest: fails('stand-in') });
  child.stdout.destroy();
  child.stderr.destroy();
  assert.equal((await ended).code, 1);
  assert.equal(alive((await seen('anvil')).pid), false);
  assert.ok(await seen('make-manifest'), 'the run went on');
  assert.deepEqual(await left(), []);
});

test('the children see only the listed variables of the caller', async (t) => {
  const passed = {
    XDG_DATA_HOME: '/data', FOUNDRY_SOLC: '/solc', HTTPS_PROXY: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1',
    SSL_CERT_FILE: '/ca.crt', SSL_CERT_DIR: '/certs', NODE_EXTRA_CA_CERTS: '/dev/null',
  };
  const withheld = {
    ETH_KEYSTORE: '/keystore', ETH_KEYSTORE_ACCOUNT: 'owner', ETH_PASSWORD: '/password', PRIVATE_KEY: '0x01', ETH_FROM: ACCOUNTS[0], ETH_RPC_URL: 'https://rpc.invalid', TEMPO_HOME: '/tempo', TEMPO_SPONSOR_URL: 'https://rpc.invalid',
    TURNKEY_API_PRIVATE_KEY: 'x', AWS_SECRET_ACCESS_KEY: 'x', ETHERSCAN_API_KEY: 'x', GITHUB_TOKEN: 'x', FOUNDRY_ETH_RPC_URL: 'https://rpc.invalid', FOUNDRY_PROFILE: 'dev', DAPP_LIBRARIES: 'x',
    ANNOUNCER: ACCOUNTS[0], ALLOW_CUSTOM_ANNOUNCER: '1', ALLOWED_CHAIN_IDS: '97', ALLOW_LOCAL: '1',
  };
  const { ended, seen, left } = await start(t, { forge: DEPLOYS, makeManifest: fails('stand-in'), env: { ...passed, ...withheld } });
  assert.equal((await ended).code, 1);
  for (const name of ['anvil', 'forge', 'make-manifest']) {
    const { env } = await seen(name);
    assert.deepEqual(Object.keys(env).filter((key) => key in withheld), [], name);
    for (const key of ['PATH', 'HOME', 'TMPDIR']) assert.ok(env[key], `${name} ${key}`);
    for (const [key, value] of Object.entries(passed)) assert.equal(env[key], value, `${name} ${key}`);
  }
  const { env } = await seen('forge');
  assert.match(env.FEE_RECIPIENT, /^0x[0-9a-fA-F]{40}$/);
  assert.match(env.EXPECTED_ANNOUNCER_CODEHASH, /^0x[0-9a-f]{64}$/);
  for (const key of ['FOUNDRY_BROADCAST', 'FOUNDRY_CACHE_PATH']) assert.ok(env[key].startsWith(env.TMPDIR), key);
  assert.equal(env.FOUNDRY_NO_STORAGE_CACHING, 'true', 'forge must not keep the state of the local node as that of the public chain');
  assert.deepEqual(await left(), []);
});

test('refuses while packages/contracts/.env exists, because forge would read signer settings from it', async (t) => {
  const { ended, seen } = await start(t, { dotenv: 'ETH_KEYSTORE=/keystore\n' });
  const { code, stdout, stderr } = await ended;
  assert.equal(code, 1);
  assert.match(stderr, /^FORK REHEARSAL FAILED: packages\/contracts\/\.env exists/);
  assert.equal(stdout, '');
  assert.equal(await seen('anvil'), undefined);
});

test('a failed gas estimate names the upstream host and nothing else', async (t) => {
  let answer = [500, 'invalid key path-key-89abcdef'];
  const upstream = createHttpServer((_, response) => { response.writeHead(answer[0], { 'content-type': 'application/json' }); response.end(answer[1]); }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => upstream.close());
  const url = `http://127.0.0.1:${upstream.address().port}/v2/path-key-89abcdef?auth=query-key-fedcba98`;
  for (const next of [answer, [200, '{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"path-key-89abcdef has no quota"}}'], [200, '{"jsonrpc":"2.0","id":1,"result":"none"}']]) {
    answer = next;
    await assert.rejects(estimateOnUpstream(url, [{}]), (error) => { assert.equal(error.message, 'eth_estimateGas failed on 127.0.0.1'); assert.equal(error.cause, undefined); return true; });
  }
  answer = [200, '{"jsonrpc":"2.0","id":1,"result":"0x5208"}'];
  assert.equal(await estimateOnUpstream(url, [{}]), 21_000n);
});

test('only the used nonce counts as a refused replay', async () => {
  const zero = '0x0000000000000000000000000000000000000000';
  const order = { token: zero, owner: zero, destination: zero, feeTo: zero, amount: 0n, fee: 0n, deadline: 0n, nonce: 0n };
  const replay = (request) => createPublicClient({ transport: custom({ request }, { retryCount: 0 }) })
    .simulateContract({ address: zero, abi: ghostPaySweepRelayerAbi, functionName: 'sweep', args: [order, '0x'] });
  const reverts = (errorName) => replay(async () => { throw Object.assign(new Error('execution reverted'), { code: 3, data: encodeErrorResult({ abi: ghostPaySweepRelayerAbi, errorName }) }); });
  await requireReplayRefused(reverts('NonceAlreadyUsed'));
  for (const errorName of ['Expired', 'InvalidSignature', 'PermitValueTooLow', 'UnexpectedBalanceDelta']) {
    await assert.rejects(requireReplayRefused(reverts(errorName)), new RegExp(`must stop at the used nonce, not at ${errorName}`));
  }
  await assert.rejects(requireReplayRefused(replay(async () => { throw new Error('connection refused'); })), /must stop at the used nonce, not at another failure/);
  await assert.rejects(requireReplayRefused(replay(async () => '0x')), /must stop at the used nonce/);
});

test('a receipt that comes late is found although no further block is made', async () => {
  const hash = `0x${'ab'.repeat(32)}`;
  let asked = 0;
  const client = (receiptAfter, failure) => createPublicClient({ pollingInterval: 10, transport: custom({ request: async ({ method }) => {
    if (failure !== undefined) throw failure;
    if (method === 'eth_blockNumber') return '0x2';
    if (method === 'eth_getTransactionByHash') return { hash, blockNumber: '0x2', transactionIndex: '0x0', type: '0x2', nonce: '0x0' };
    if (method === 'eth_getTransactionReceipt') return asked++ < receiptAfter ? null : { transactionHash: hash, blockNumber: '0x2', status: '0x1', gasUsed: '0x5208', logs: [] };
    throw new Error(`unexpected ${method}`);
  } }, { retryCount: 0 }) });
  const { status, gasUsed } = await receiptOf(client(4), hash, 2000);
  assert.deepEqual([status, gasUsed], ['success', 21_000n]);
  await assert.rejects(receiptOf(client(Infinity), hash, 200), /could not be found/);
  await assert.rejects(receiptOf(client(0, new Error('connection refused')), hash, 60_000), /connection refused/);
});
