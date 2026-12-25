import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { decodeFunctionData, encodeErrorResult, encodeFunctionData, encodeFunctionResult, getAddress, keccak256, multicall3Abi, parseAbi, toBytes } from 'viem';
import { ANNOUNCEMENT_TOPIC, CANONICAL_ANNOUNCER, ERC6538_REGISTRY_ADDRESS, RpcHttpError, chainlinkAggregatorAbi, eip712DomainSeparator, ghostPayRouterAbi } from '@ghostpay/chain-adapters';
import {
  AUTHORIZATION_TYPEHASH, EIP1967_SLOT, PERMIT_TYPEHASH, TOKEN_ABI, ZEPPELINOS_SLOT, applyCells, canonicalJson, collectChain, loadSamples, loadSources, pacedTransport,
  readbackDeployment, reconcile, sampleHeads, summarizeLag,
} from './evidence.mjs';

// Synthetic chain: every byte below is a fixture. No test in this file opens a socket.
const CHAIN = { chainId: 84532, name: 'Base Sepolia', nativeSymbol: 'ETH', nativeDecimals: 18, testnet: true, enabled: true, finalityDepth: 900, getLogsMaxRange: 1000, blockTimeMs: 2000 };
const TOKEN = { chainId: 84532, symbol: 'USDC', address: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', decimals: 6, permit: true, blacklistCapable: true };
const FEED = { chainId: 84532, base: 'ETH', quote: 'USD', address: '0x4aDC67696bA383F43DD60A9e78F2C97Fbbfc7cb1', decimals: 8, heartbeatSec: 1200 };
const IMPL = '0xd74cc5d436923b8ba2c179b4bCA2841D8A52C5B5';
const ANNOUNCER_CODE = '0x60016002';
const REGISTRY_CODE = '0x60036004';
const HEAD = 5000n;
const NOW = 1_766_000_000n;
const PROVIDERS = [
  { url: 'https://a.example/rpc/secret-path-key', operator: 'alpha' },
  { url: 'https://b.example/', operator: 'beta' },
];
const EXPECTED = {
  announcer: keccak256(ANNOUNCER_CODE), registry: keccak256(REGISTRY_CODE),
};
/** A contract that does have logs, so that an empty announcer answer is known to come from a node that searched the range. */
const CONTROL = { address: '0x4200000000000000000000000000000000000006', event: 'Transfer(address,address,uint256)' };
const CONTROL_LOG = { address: CONTROL.address, topics: [keccak256(toBytes(CONTROL.event))], data: '0x01', blockNumber: '0xfa0', blockHash: keccak256(toBytes('block-4000')), logIndex: '0x1' };
const FINALITY = { depth: 900, source: 'https://docs.example.org/finality', retrieved: '2026-12-24' };
const quantity = (n) => `0x${n.toString(16)}`;
const blockHash = (n) => keccak256(toBytes(`block-${n}`));
const feedAbi = [...chainlinkAggregatorAbi, ...parseAbi(['function description() view returns (string)', 'function aggregator() view returns (address)'])];

/** Default behaviour of one provider; `tweak` replaces single answers. */
function provider(tweak = {}) {
  const t = {
    chainId: 84532, head: HEAD, finalized: HEAD - 600n, safe: HEAD - 60n, hashOf: blockHash,
    code: {
      [CANONICAL_ANNOUNCER.toLowerCase()]: ANNOUNCER_CODE, [ERC6538_REGISTRY_ADDRESS.toLowerCase()]: REGISTRY_CODE,
      [TOKEN.address.toLowerCase()]: '0x6005', [IMPL.toLowerCase()]: '0x6006', [FEED.address.toLowerCase()]: '0x6007',
      '0xca11bde05977b3631167028862be2a173976ca11': '0x6008',
    },
    maxSpan: 1_000_000, logs: [], controlLogs: [CONTROL_LOG], slots: { [ZEPPELINOS_SLOT]: IMPL }, blockTime: NOW, round: [10n, 3000_00000000n, NOW - 300n, NOW - 300n, 10n], feedDecimals: 8,
    description: 'ETH / USD', token: {}, before: () => undefined, ...tweak,
  };
  const revert = (reason) => ({ success: false, returnData: reason === '' ? '0x' : encodeErrorResult({ abi: parseAbi(['error Error(string)']), args: [reason] }) });
  const tokenCall = (data) => {
    const { functionName: f, args = [] } = decodeFunctionData({ abi: TOKEN_ABI, data });
    if (t.token[f] !== undefined) { const r = t.token[f](args); return typeof r === 'string' ? revert(r) : { success: true, returnData: encodeFunctionResult({ abi: TOKEN_ABI, functionName: f, result: r.value }) }; }
    const ok = (result) => ({ success: true, returnData: encodeFunctionResult({ abi: TOKEN_ABI, functionName: f, result }) });
    switch (f) {
      case 'name': return ok('USDC');
      case 'symbol': return ok('USDC');
      case 'version': return ok('2');
      case 'decimals': return ok(6);
      case 'paused': return ok(false);
      case 'nonces': return ok(0n);
      case 'DOMAIN_SEPARATOR': return ok(eip712DomainSeparator({ name: 'USDC', version: '2', chainId: 84532, verifyingContract: TOKEN.address }));
      case 'PERMIT_TYPEHASH': return ok(PERMIT_TYPEHASH);
      case 'TRANSFER_WITH_AUTHORIZATION_TYPEHASH': return ok(AUTHORIZATION_TYPEHASH);
      case 'authorizationState': return ok(false);
      case 'blacklister': return ok('0xC8FB65310937cC8790C04Bd85f30Dbacea2E34b1');
      case 'isBlacklisted': return ok(args[0].toLowerCase() === TOKEN.address.toLowerCase());
      case 'permit': return revert(args[3] === 1n ? 'FiatTokenV2: permit is expired' : 'EIP2612: invalid signature');
      case 'transferWithAuthorization': return revert(args[4] === 1n ? 'FiatTokenV2: authorization is expired' : 'FiatTokenV2: invalid signature');
      case 'transferFrom': return revert('Blacklistable: account is blacklisted');
      default: return revert('');
    }
  };
  return (method, params) => {
    const early = t.before(method, params);
    if (early !== undefined) return early;
    switch (method) {
      case 'eth_chainId': return { result: quantity(t.chainId) };
      case 'eth_blockNumber': return { result: quantity(t.head) };
      case 'eth_getBlockByNumber': {
        const tag = params[0];
        const n = tag === 'finalized' ? t.finalized : tag === 'safe' ? t.safe : tag === 'latest' ? t.head : BigInt(tag);
        return { result: n === null ? null : { number: quantity(n), hash: t.hashOf(n), parentHash: t.hashOf(n - 1n), timestamp: quantity(t.blockTime) } };
      }
      case 'eth_getCode': return { result: t.code[params[0].toLowerCase()] ?? '0x' };
      case 'eth_getStorageAt': return { result: `0x${(t.slots[params[1]] ?? '').replace(/^0x/, '').toLowerCase().padStart(64, '0')}` };
      case 'eth_call': {
        const { to, data } = params[0];
        if (to.toLowerCase() === FEED.address.toLowerCase()) {
          const { functionName } = decodeFunctionData({ abi: feedAbi, data });
          const result = { decimals: t.feedDecimals, description: t.description, aggregator: IMPL, latestRoundData: t.round }[functionName];
          return { result: encodeFunctionResult({ abi: feedAbi, functionName, result }) };
        }
        const { args } = decodeFunctionData({ abi: multicall3Abi, data });
        return { result: encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: args[0].map((c) => tokenCall(c.callData)) }) };
      }
      case 'eth_getLogs': {
        const span = Number(BigInt(params[0].toBlock) - BigInt(params[0].fromBlock) + 1n);
        if (span > t.maxSpan) return { error: { code: -32602, message: 'block range too large' } };
        return { result: params[0].address.toLowerCase() === CONTROL.address ? t.controlLogs : t.logs };
      }
      default: throw new Error(`unexpected method ${method}`);
    }
  };
}

function transportFor(map, seen = []) {
  return {
    async send(url, body, init) {
      const { id, method, params } = JSON.parse(body);
      seen.push({ host: new URL(url).hostname, method, params, init });
      const answer = map[new URL(url).hostname](method, params);
      if (answer instanceof Error) throw answer;
      return JSON.stringify({ jsonrpc: '2.0', id, ...answer });
    },
  };
}

const collect = (a, b, extra = {}) => collectChain({
  chain: CHAIN, tokens: [TOKEN], feeds: [FEED], providers: PROVIDERS, expected: EXPECTED, finality: FINALITY, logControl: CONTROL, clock: () => NOW + 20n,
  transport: transportFor({ 'a.example': a, 'b.example': b, 'c.example': provider() }, extra.seen), sleep: async () => {}, random: () => 0, ...extra.options,
});
const cell = (evidence, suffix) => evidence.cells.find((c) => c.path === `chains[84532].${suffix}`);

test('two agreeing independent providers close every on-chain cell of the chain', async () => {
  const e = await collect(provider(), provider());
  assert.deepEqual(e.cells.filter((c) => c.status !== 'verified'), []);
  assert.deepEqual(e.cells.map((c) => c.path.replace('chains[84532].', '')), [
    'finalityDepth', 'getLogsMaxRange', 'announcer', 'registry', 'tokens[USDC].permit', 'tokens[USDC].blacklist', 'tokens[USDC].eip3009', 'feeds[ETH/USD].acceptance',
  ]);
  assert.deepEqual(cell(e, 'announcer').value, { address: CANONICAL_ANNOUNCER, codehash: EXPECTED.announcer });
  assert.equal(cell(e, 'tokens[USDC].permit').value, 'erc2612');
  assert.equal(cell(e, 'tokens[USDC].blacklist').value, true);
  assert.equal(cell(e, 'tokens[USDC].eip3009').value, true);
  assert.equal(e.tokens[0].implementation, IMPL);
});

test('the recorded block is below every head and every state read is pinned to it', async () => {
  const seen = [];
  const e = await collect(provider(), provider({ head: HEAD - 3n }), { seen });
  assert.ok(BigInt(e.block.number) < HEAD - 3n);
  assert.equal(e.block.hash, blockHash(BigInt(e.block.number)));
  const pinned = seen.filter((s) => ['eth_getCode', 'eth_call', 'eth_getStorageAt'].includes(s.method));
  assert.ok(pinned.length > 0);
  for (const s of pinned) assert.equal(s.params.at(-1), quantity(BigInt(e.block.number)));
});

test('only read methods are ever sent', async () => {
  const seen = [];
  await collect(provider(), provider(), { seen });
  const allowed = new Set(['eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_getCode', 'eth_getStorageAt', 'eth_call', 'eth_getLogs']);
  assert.deepEqual([...new Set(seen.map((s) => s.method))].filter((m) => !allowed.has(m)), []);
});

test('every request carries a time bound and a response size bound', async () => {
  const seen = [];
  await collect(provider(), provider(), { seen });
  assert.ok(seen.every((s) => s.init.timeoutMs <= 15_000 && s.init.maxBytes <= 2 * 1024 * 1024));
});

test('identical answers give byte-identical evidence and hosts only, never URL paths', async () => {
  const a = canonicalJson(await collect(provider(), provider()));
  const b = canonicalJson(await collect(provider(), provider()));
  assert.equal(a, b);
  assert.ok(!a.includes('secret-path-key'));
  assert.ok(a.includes('a.example'));
});

test('a code hash that differs between providers stays unverified', async () => {
  const other = provider({ code: { ...codeMap(), [CANONICAL_ANNOUNCER.toLowerCase()]: '0x6099' } });
  const c = cell(await collect(provider(), other), 'announcer');
  assert.equal(c.status, 'unverified');
  assert.match(c.reason, /disagree/);
  assert.equal(c.value, null);
});

test('providers that agree on code other than the reproduced hash stay unverified', async () => {
  const wrong = () => provider({ code: { ...codeMap(), [ERC6538_REGISTRY_ADDRESS.toLowerCase()]: '0x6099' } });
  const c = cell(await collect(wrong(), wrong()), 'registry');
  assert.equal(c.status, 'unverified');
  assert.match(c.reason, /expected runtime hash/);
});

test('absent code is reported as absent, not hashed', async () => {
  const none = () => provider({ code: { ...codeMap(), [ERC6538_REGISTRY_ADDRESS.toLowerCase()]: undefined } });
  const c = cell(await collect(none(), none()), 'registry');
  assert.equal(c.status, 'unverified');
  assert.match(c.reason, /no contract code/);
});

test('one reachable provider, or two of the same operator, is not independent evidence', async () => {
  const down = () => ({ error: { code: -32000, message: 'down' } });
  const single = await collect(provider(), down);
  assert.ok(single.cells.every((c) => c.status === 'unverified'));
  const same = await collect(provider(), provider(), { options: { providers: PROVIDERS.map((p) => ({ ...p, operator: 'alpha' })) } });
  assert.ok(same.cells.every((c) => c.status === 'unverified'));
  assert.match(cell(same, 'announcer').reason, /independent/);
});

test('an endpoint on another chain is excluded', async () => {
  const e = await collect(provider(), provider({ chainId: 8453 }));
  assert.equal(e.providers.find((p) => p.host === 'b.example').status, 'excluded');
  assert.ok(e.cells.every((c) => c.status === 'unverified'));
});

test('a block hash disagreement at the recorded block voids every cell of the chain', async () => {
  const e = await collect(provider(), provider({ hashOf: (n) => keccak256(toBytes(`fork-${n}`)) }));
  assert.ok(e.cells.every((c) => c.status === 'unverified'));
  assert.match(e.cells[0].reason, /block/);
});

test('a third provider that errors does not void two that agree, and the error is recorded', async () => {
  const flaky = provider({ before: (m, p) => (m === 'eth_getCode' && p[0].toLowerCase() === CANONICAL_ANNOUNCER.toLowerCase() ? { error: { code: -32000, message: 'x' } } : undefined) });
  const e = await collect(provider(), provider(), { options: {
    providers: [...PROVIDERS, { url: 'https://c.example/', operator: 'gamma' }],
    transport: transportFor({ 'a.example': provider(), 'b.example': provider(), 'c.example': flaky }),
  } });
  assert.equal(cell(e, 'announcer').status, 'verified');
  assert.deepEqual(e.contracts.announcer.agreement.failed, [{ host: 'c.example', reason: 'RPC_FAILURE: json-rpc error -32000' }]);
});

test('a permit constant without permit behaviour is not permit evidence', async () => {
  for (const permit of [() => '', () => 'unknown selector', () => ({ value: undefined })]) {
    const p = () => provider({ token: { permit } });
    const c = cell(await collect(p(), p()), 'tokens[USDC].permit');
    assert.equal(c.status, 'unverified');
    assert.match(c.reason, /permit/);
  }
});

test('a domain separator that does not rebuild from name, version, chain and address is refused', async () => {
  const p = () => provider({ token: { name: () => ({ value: 'USD Coin' }) } });
  const c = cell(await collect(p(), p()), 'tokens[USDC].permit');
  assert.equal(c.status, 'unverified');
  assert.match(c.reason, /DOMAIN_SEPARATOR/);
});

test('blacklist and EIP-3009 need enforcement, not only a getter', async () => {
  const p = () => provider({ token: { transferFrom: () => 'ERC20: transfer amount exceeds allowance', transferWithAuthorization: () => '' } });
  const e = await collect(p(), p());
  assert.equal(cell(e, 'tokens[USDC].blacklist').status, 'unverified');
  assert.equal(cell(e, 'tokens[USDC].eip3009').status, 'unverified');
  assert.equal(cell(e, 'tokens[USDC].permit').status, 'verified');
});

test('token decimals or symbol that differ from the allowlist void its capability cells', async () => {
  const p = () => provider({ token: { decimals: () => ({ value: 18 }) } });
  const e = await collect(p(), p());
  for (const k of ['permit', 'blacklist', 'eip3009']) assert.equal(cell(e, `tokens[USDC].${k}`).status, 'unverified');
});

test('a stale, zero, mislabelled or wrong-decimals feed is not accepted', async () => {
  for (const tweak of [
    { round: [10n, 3000n, NOW - 1501n, NOW - 1501n, 10n] }, { round: [10n, 3000n, NOW - 90_000n, NOW - 90_000n, 10n] }, { round: [10n, 0n, NOW, NOW, 10n] },
    { round: [10n, 1n, NOW, NOW, 9n] }, { feedDecimals: 18 }, { description: 'BTC / USD' },
  ]) {
    const c = cell(await collect(provider(tweak), provider(tweak)), 'feeds[ETH/USD].acceptance');
    assert.equal(c.status, 'unverified', JSON.stringify(tweak, (_k, v) => (typeof v === 'bigint' ? `${v}` : v)));
  }
  const late = { round: [10n, 3000n, NOW - 1500n, NOW - 1500n, 10n] };
  assert.equal(cell(await collect(provider(late), provider(late)), 'feeds[ETH/USD].acceptance').status, 'verified', 'heartbeat 1200 s plus 300 s');
});

test('the log range needs the configured span served by two operators with the same logs', async () => {
  const narrow = cell(await collect(provider(), provider({ maxSpan: 999 })), 'getLogsMaxRange');
  assert.equal(narrow.status, 'unverified');
  const log = { address: CANONICAL_ANNOUNCER, topics: [ANNOUNCEMENT_TOPIC], data: '0x', blockNumber: quantity(4000n), blockHash: blockHash(4000n), logIndex: '0x0' };
  const differ = cell(await collect(provider({ logs: [log] }), provider()), 'getLogsMaxRange');
  assert.equal(differ.status, 'unverified');
  assert.match(differ.reason, /disagree/);
  const e = await collect(provider({ maxSpan: 2000 }), provider());
  assert.equal(cell(e, 'getLogsMaxRange').status, 'verified');
  const a = e.logs.providers.find((p) => p.host === 'a.example');
  assert.deepEqual(a.spans.map((s) => [s.span, s.outcome]), [[1000, 'served'], [2000, 'served'], [5000, 'refused']]);
});

test('a logs-only provider is asked for the header and logs, never for state', async () => {
  const seen = [];
  const e = await collect(provider(), provider({ maxSpan: 999 }), { seen, options: {
    providers: [...PROVIDERS, { url: 'https://c.example/', operator: 'gamma', logsOnly: true }],
    transport: transportFor({ 'a.example': provider(), 'b.example': provider({ maxSpan: 999 }), 'c.example': provider() }, seen),
  } });
  assert.equal(cell(e, 'getLogsMaxRange').status, 'verified');
  assert.deepEqual([...new Set(seen.filter((s) => s.host === 'c.example').map((s) => s.method))].sort(), ['eth_blockNumber', 'eth_chainId', 'eth_getBlockByNumber', 'eth_getLogs']);
  assert.ok(!e.heads.some((h) => h.host === 'c.example'));
  const alone = await collect(provider(), provider(), { options: { providers: [PROVIDERS[0], { ...PROVIDERS[1], logsOnly: true }] } });
  assert.equal(cell(alone, 'announcer').status, 'unverified');
});

test('state is read before logs, because a node may drop the recorded state within seconds', async () => {
  const seen = [];
  await collect(provider(), provider(), { seen });
  const methods = seen.filter((s) => s.host === 'a.example').map((s) => s.method);
  const lastState = Math.max(...['eth_getCode', 'eth_call', 'eth_getStorageAt'].map((m) => methods.lastIndexOf(m)));
  assert.ok(lastState < methods.indexOf('eth_getLogs'));
});

test('rate limits back off within the retry bound', async () => {
  let refusals = 0;
  const waits = [];
  const limited = provider({ before: (m) => (m === 'eth_getLogs' && refusals++ < 2 ? { error: { code: -32005, message: 'limit' } } : undefined) });
  const e = await collect(limited, provider(), { options: { sleep: async (ms) => { waits.push(ms); }, random: () => 0.5 } });
  assert.equal(cell(e, 'getLogsMaxRange').status, 'verified');
  assert.ok(waits.length >= 2 && waits[1] > waits[0]);
});

test('a finality depth is verified only when it matches the documented depth and covers the observed lag', async () => {
  const shallow = await collect(provider({ finalized: HEAD - 950n }), provider());
  assert.equal(cell(shallow, 'finalityDepth').status, 'unverified');
  assert.match(cell(shallow, 'finalityDepth').reason, /950/);
  const mismatch = await collect(provider(), provider(), { options: { finality: { ...FINALITY, depth: 901 } } });
  assert.match(cell(mismatch, 'finalityDepth').reason, /documented depth/);
  const undocumented = await collect(provider(), provider(), { options: { finality: undefined } });
  assert.equal(cell(undocumented, 'finalityDepth').status, 'unverified');
  const verified = cell(await collect(provider(), provider()), 'finalityDepth');
  assert.equal(verified.value, 900);
  assert.equal(verified.source, FINALITY.source);
});

test('pacing serialises requests to one site with a gap and lets other sites run', async () => {
  const events = [];
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const inner = { async send(url) {
    events.push(`start ${url}`);
    if (url === 'https://x.one.example/1') await held;
    if (url.endsWith('/fail')) throw new Error('down');
    events.push(`end ${url}`);
    return url;
  } };
  const paced = pacedTransport(inner, 250, async (ms) => { events.push(`gap ${ms}`); });
  const first = paced.send('https://x.one.example/1');
  const second = paced.send('https://y.one.example/fail').catch(() => 'failed');
  const third = paced.send('https://x.one.example/3');
  assert.equal(await paced.send('https://z.other.test/'), 'https://z.other.test/');
  assert.ok(!events.includes('start https://y.one.example/fail'));
  release();
  assert.deepEqual(await Promise.all([first, second, third]), ['https://x.one.example/1', 'failed', 'https://x.one.example/3']);
  const site = events.filter((e) => e.includes('one.example') || e === 'gap 250');
  assert.ok(site.indexOf('start https://y.one.example/fail') > site.indexOf('end https://x.one.example/1'));
  assert.ok(site.indexOf('start https://x.one.example/3') > site.indexOf('start https://y.one.example/fail'));
});

test('a site that answers 429 gets a longer pause after each one, up to a limit, and a shorter one again after each answer', async () => {
  const gaps = [];
  const answers = [429, 503, 429, 200, 429, 429, 429, 429, 429, 200, 200, 200, 200, 200, 200];
  const inner = { send: async () => { const status = answers.shift(); if (status !== 200) throw Object.assign(new Error('x'), { status }); return 'ok'; } };
  const paced = pacedTransport(inner, 150, async (ms) => { gaps.push(ms); });
  while (answers.length > 0) await paced.send('https://a.example/').catch(() => undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(gaps, [300, 300, 600, 450, 900, 1800, 3600, 7000, 7000, 5250, 3938, 2954, 2216, 1662, 1247]);
});

test('a rate limit that a gateway reports as plain text under status 200 is retried like a 429', async () => {
  const gaps = [];
  const refused = '"Backend error, StatusCode: 429, retried 0"\n';
  const about429 = '{"jsonrpc":"2.0","id":1,"result":"StatusCode: 429"}';
  const answers = [refused, refused, about429, '"StatusCode: 500"'];
  const paced = pacedTransport({ send: async () => answers.shift() }, 150, async (ms) => { gaps.push(ms); });
  const limited = (error) => error instanceof RpcHttpError && error.status === 429 && error.retryable;
  await assert.rejects(paced.send('https://a.example/'), limited);
  await assert.rejects(paced.send('https://a.example/'), limited);
  assert.equal(await paced.send('https://a.example/'), about429, 'a JSON-RPC answer is passed on whatever it says');
  assert.equal(await paced.send('https://a.example/'), '"StatusCode: 500"', 'other text is left to the client, which refuses it');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(gaps, [300, 600, 450, 338]);
});

test('requests of several chains that wait at one site see the same longer pauses as one after another', async () => {
  const gaps = [];
  const answers = [429, 429, 429, 200, 200];
  const inner = { send: async () => { const status = answers.shift(); if (status !== 200) throw Object.assign(new Error('x'), { status }); return 'ok'; } };
  const paced = pacedTransport(inner, 150, async (ms) => { gaps.push(ms); });
  await Promise.allSettled(answers.map(() => paced.send('https://a.example/')));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(gaps, [300, 600, 1200, 900, 675]);
});

test('lag summary keeps the maximum per provider and ignores failed samples', () => {
  const rows = [
    { host: 'a', operator: 'x', latest: 100, finalized: 40 }, { host: 'a', operator: 'x', latest: 130, finalized: 40 },
    { host: 'a', operator: 'x', error: 'RPC_FAILURE' }, { host: 'b', operator: 'y', latest: 100, finalized: 41 },
  ];
  assert.deepEqual(summarizeLag(rows), { maxLag: 90, samples: 3, failed: 1, providers: [{ host: 'a', operator: 'x', samples: 2, maxLag: 90 }, { host: 'b', operator: 'y', samples: 1, maxLag: 59 }] });
});

test('an earlier sampling run that saw more lag than the depth covers keeps finality open', async () => {
  const lag = summarizeLag([{ host: 'a', operator: 'x', latest: 5000, finalized: 4100 }, { host: 'b', operator: 'y', latest: 5000, finalized: 4500 }]);
  assert.match(cell(await collect(provider(), provider(), { options: { lag } }), 'finalityDepth').reason, /900/);
  const within = summarizeLag([{ host: 'a', operator: 'x', latest: 5000, finalized: 4101 }, { host: 'b', operator: 'y', latest: 5000, finalized: 4500 }]);
  assert.equal(cell(await collect(provider(), provider(), { options: { lag: within } }), 'finalityDepth').status, 'verified');
});

test('an expired deadline ends the collection with every cell open', async () => {
  const seen = [];
  const e = await collect(provider(), provider(), { seen, options: { signal: AbortSignal.abort() } });
  assert.ok(e.cells.length > 0 && e.cells.every((c) => c.status === 'unverified'));
  assert.equal(seen.length, 0);
});

test('an oversized answer is a failure of that provider, not evidence', async () => {
  const huge = provider({ before: (m) => (m === 'eth_getCode' ? { result: `0x${'00'.repeat(1_100_000)}` } : undefined) });
  const e = await collect(provider(), huge);
  assert.equal(cell(e, 'announcer').status, 'unverified');
  assert.deepEqual(e.contracts.announcer.agreement.failed, [{ host: 'b.example', reason: 'RESPONSE_TOO_LARGE: response exceeds cap' }]);
});

test('the sources file is refused unless every enabled testnet is covered exactly once with independent https providers', () => {
  const chains = [CHAIN, { ...CHAIN, chainId: 8453, testnet: false, enabled: false }];
  const good = () => ({
    schemaVersion: 1, announcer: { codehash: EXPECTED.announcer, source: 'https://x.example/a', retrieved: '2026-12-24' },
    registry: { source: 'https://x.example/r', retrieved: '2026-12-24' },
    chains: [{ chainId: 84532, registryCodehash: EXPECTED.registry, logControl: CONTROL, providers: structuredClone(PROVIDERS), finality: { ...FINALITY, basis: 'documented' } }],
  });
  const loaded = loadSources(good(), chains);
  assert.equal(loaded.length, 1);
  assert.deepEqual(loaded[0].expected, EXPECTED);
  const bad = {
    'no row for an enabled testnet': (s) => { s.chains = []; },
    'mainnet row': (s) => { s.chains.push({ ...s.chains[0], chainId: 8453 }); },
    'duplicate row': (s) => { s.chains.push(structuredClone(s.chains[0])); },
    'plain http provider': (s) => { s.chains[0].providers[0].url = 'http://a.example'; },
    'credentials in a provider URL': (s) => { s.chains[0].providers[0].url = 'https://u:p@a.example'; },
    'one operator': (s) => { s.chains[0].providers[1].operator = 'alpha'; },
    'one operator in two spellings': (s) => { s.chains[0].providers[1].operator = 'Alpha'; },
    'one site under two operator names': (s) => { s.chains[0].providers[1].url = 'https://other.a.example/v2/key'; },
    'a URL as the operator name': (s) => { s.chains[0].providers[1].operator = 'https://b.example/v2/key'; },
    'no source for the registry code': (s) => { delete s.registry; },
    'no log control': (s) => { delete s.chains[0].logControl; },
    'a malformed log control': (s) => { s.chains[0].logControl = { ...CONTROL, event: 'Transfer' }; },
    'state from one operator': (s) => { s.chains[0].providers[1].logsOnly = true; },
    'malformed hash': (s) => { s.announcer.codehash = '0x12'; },
    'malformed registry hash': (s) => { s.chains[0].registryCodehash = null; },
    'impossible date': (s) => { s.chains[0].finality.retrieved = '2026-02-31'; },
    'unknown version': (s) => { s.schemaVersion = 2; },
  };
  for (const [name, change] of Object.entries(bad)) {
    const s = good();
    change(s);
    assert.throws(() => loadSources(s, chains), /evidence sources/, name);
  }
});

test('reconcile needs two operators and no dissent', () => {
  const r = (operator, value) => ({ host: `${operator}.example`, operator, ...(value instanceof Error ? { error: value.message } : { value }) });
  assert.equal(reconcile([r('x', '0x1'), r('y', '0x1')]).status, 'agreed');
  assert.equal(reconcile([r('x', '0x1'), r('x', '0x1')]).status, 'insufficient');
  assert.equal(reconcile([r('x', '0x1'), r('y', '0x1'), r('z', '0x2')]).status, 'disagreed');
  assert.equal(reconcile([r('x', '0x1'), r('y', new Error('down'))]).status, 'insufficient');
});

test('applying evidence changes only the verified cells and refreshes the open reasons', async () => {
  const pending = (value) => ({ status: 'unverified', value, source: null, retrieved: null, reason: 'old' });
  const done = (value) => ({ status: 'verified', value, source: 'https://x.example/', retrieved: '2026-01-01', reason: null });
  const matrix = { schemaVersion: 1, chains: [{
    chainId: 84532, enabled: true, gasToken: done('ETH'), finalityDepth: pending(900), getLogsMaxRange: pending(1000),
    announcer: pending({ address: CANONICAL_ANNOUNCER, codehash: null }), registry: pending({ address: ERC6538_REGISTRY_ADDRESS, codehash: null }), deployment: pending(null),
    tokens: [{ symbol: 'USDC', address: done(TOKEN.address), decimals: done(6), permit: pending('erc2612'), blacklist: pending(true), eip3009: pending(null) }],
    feeds: [{ base: 'ETH', quote: 'USD', address: done(FEED.address), decimals: done(8), heartbeatSec: done(1200), acceptance: pending(null) }],
  }] };
  const stale = { round: [10n, 1n, NOW - 90_000n, NOW - 90_000n, 10n] };
  const evidence = { schemaVersion: 1, retrieved: '2026-12-24', chains: [await collect(provider(stale), provider(stale))] };
  const source = 'https://github.com/o/r/blob/0000000000000000000000000000000000000001/docs/chains/evidence/e.json';
  const next = applyCells(matrix, evidence, source);
  const [c] = next.chains;
  assert.deepEqual(c.announcer, { status: 'verified', value: { address: CANONICAL_ANNOUNCER, codehash: EXPECTED.announcer }, source, retrieved: '2026-12-24', reason: null });
  assert.equal(c.finalityDepth.source, FINALITY.source);
  assert.deepEqual(c.gasToken, matrix.chains[0].gasToken);
  assert.deepEqual(c.deployment, matrix.chains[0].deployment);
  assert.equal(c.feeds[0].acceptance.status, 'unverified');
  assert.equal(c.feeds[0].acceptance.value, null);
  assert.match(c.feeds[0].acceptance.reason, /stale/);
  assert.equal(matrix.chains[0].announcer.status, 'unverified', 'input is not mutated');
});

test('applying evidence writes only the cells that the collector can prove', () => {
  const pending = (value) => ({ status: 'unverified', value, source: null, retrieved: null, reason: 'old' });
  const matrix = { schemaVersion: 1, chains: [{ chainId: 84532, enabled: true, gasToken: pending('ETH'), finalityDepth: pending(100), getLogsMaxRange: pending(1000), deployment: pending(null), tokens: [{ symbol: 'USDC', address: pending(TOKEN.address) }], feeds: [] }] };
  const source = 'https://github.com/o/r/blob/0000000000000000000000000000000000000001/e.json';
  const apply = (path, extra = {}) => applyCells(matrix, { schemaVersion: 1, retrieved: '2026-12-24', chains: [{ chainId: 84532, cells: [{ path, status: 'verified', value: 'x', reason: null }] }], ...extra }, source);
  for (const path of ['chains[84532].deployment', 'chains[84532].tokens[USDC].address', 'chains[84532].gasToken', 'chains[00097].finalityDepth', 'finalityDepth']) {
    assert.throws(() => apply(path), /not a cell that collected evidence may write/, path);
  }
  assert.throws(() => apply('chains[84532].finalityDepth', { schemaVersion: 2 }), /schemaVersion/);
  assert.equal(apply('chains[84532].finalityDepth').chains[0].finalityDepth.status, 'verified');
  const own = (path) => apply(path, { chains: [{ chainId: 84532, cells: [{ path, status: 'verified', value: 'x', reason: null, source: 'https://elsewhere.example/', retrieved: '2020-01-01' }] }] }).chains[0];
  assert.equal(own('chains[84532].finalityDepth').finalityDepth.source, 'https://elsewhere.example/');
  assert.deepEqual([own('chains[84532].getLogsMaxRange').getLogsMaxRange.source, own('chains[84532].getLogsMaxRange').getLogsMaxRange.retrieved], [source, '2026-12-24'], 'only a finality cell names its own source');
  matrix.chains[0].enabled = false;
  assert.throws(() => apply('chains[84532].finalityDepth'), /not enabled/);
});

test('an open depth or log range still records the configured number, so the matrix keeps matching the configuration', async () => {
  const pending = (value) => ({ status: 'unverified', value, source: null, retrieved: null, reason: 'old' });
  const matrix = { schemaVersion: 1, chains: [{ chainId: 84532, enabled: true, finalityDepth: pending(100), getLogsMaxRange: pending(500), announcer: pending(null), registry: pending(null),
    tokens: [{ symbol: 'USDC', permit: pending('erc2612'), blacklist: pending(true), eip3009: pending(null) }], feeds: [{ base: 'ETH', quote: 'USD', acceptance: pending(null) }] }] };
  const shallow = await collect(provider({ finalized: HEAD - 950n, maxSpan: 10 }), provider());
  const down = await collect(provider(), () => ({ error: { code: -32000, message: 'down' } }));
  for (const chain of [shallow, down]) {
    const [c] = applyCells(matrix, { schemaVersion: 1, retrieved: '2026-12-24', chains: [chain] }, 'https://x.example/').chains;
    assert.deepEqual([c.finalityDepth.status, c.finalityDepth.value], ['unverified', 900]);
    assert.deepEqual([c.getLogsMaxRange.status, c.getLogsMaxRange.value], ['unverified', 1000]);
  }
});

test('a provider that contradicts the others with an empty or undecodable answer is a dissent, not a failure', async () => {
  const three = (odd) => collect(null, null, { options: {
    providers: [...PROVIDERS, { url: 'https://c.example/', operator: 'gamma' }],
    transport: transportFor({ 'a.example': provider(), 'b.example': provider(odd), 'c.example': provider() }),
  } });
  const noCode = (address) => ({ code: { ...codeMap(), [address.toLowerCase()]: undefined } });
  for (const [name, odd] of [['token without code', noCode(TOKEN.address)],
    ['empty multicall answer', { before: (m, p) => (m === 'eth_call' && p[0].to.toLowerCase() !== FEED.address.toLowerCase() ? { result: '0x' } : undefined) }]]) {
    const c = cell(await three(odd), 'tokens[USDC].permit');
    assert.equal(c.status, 'unverified', name);
    assert.match(c.reason, /disagree/, name);
  }
  for (const [name, odd] of [['feed without code', noCode(FEED.address)],
    ['empty feed answer', { before: (m, p) => (m === 'eth_call' && p[0].to.toLowerCase() === FEED.address.toLowerCase() ? { result: '0x' } : undefined) }]]) {
    const c = cell(await three(odd), 'feeds[ETH/USD].acceptance');
    assert.equal(c.status, 'unverified', name);
    assert.match(c.reason, /disagree/, name);
  }
  const gone = await collect(provider(noCode(TOKEN.address)), provider(noCode(TOKEN.address)));
  assert.match(cell(gone, 'tokens[USDC].permit').reason, /no contract code/);
  const noFeed = await collect(provider(noCode(FEED.address)), provider(noCode(FEED.address)));
  assert.match(cell(noFeed, 'feeds[ETH/USD].acceptance').reason, /no contract code/);
});

test('one site under two operator names is not independent', async () => {
  const providers = [{ url: 'https://a.example/v2/one', operator: 'alpha' }, { url: 'https://a.example/v2/two', operator: 'beta' }];
  assert.ok((await collect(provider(), provider(), { options: { providers } })).cells.every((c) => c.status === 'unverified'));
  const spelled = PROVIDERS.map((p, i) => ({ ...p, operator: ['alpha', 'ALPHA'][i] }));
  assert.ok((await collect(provider(), provider(), { options: { providers: spelled } })).cells.every((c) => c.status === 'unverified'));
  await assert.rejects(readback(deployed(), deployed(), { providers }), /two independent providers/);
});

test('empty log answers count only next to a control query that returned the same real logs', async () => {
  const range = async (a, b) => cell(await collect(provider(a), provider(b)), 'getLogsMaxRange');
  const none = await range({ controlLogs: [] }, { controlLogs: [] });
  assert.equal(none.status, 'unverified');
  assert.match(none.reason, /control/);
  assert.match((await range({}, { controlLogs: [] })).reason, /disagree/);
  assert.match((await range({ controlLogs: [CONTROL_LOG, { ...CONTROL_LOG, logIndex: '0x2' }] }, {})).reason, /disagree/);
  const refused = await range({}, { before: (m, p) => (m === 'eth_getLogs' && p[0].address.toLowerCase() === CONTROL.address ? { error: { code: -32000, message: 'x' } } : undefined) });
  assert.match(refused.reason, /fewer than two/);
  const e = await collect(provider(), provider());
  assert.deepEqual([e.logs.control.address, e.logs.control.event, e.logs.control.span, e.logs.control.value.control.count, e.logs.control.value.announcer.count], [CONTROL.address, CONTROL.event, 1000, 1, 0]);
});

test('the control query comes before the wider probes, so that a small request allowance is spent on the cell first', async () => {
  const tight = () => {
    let left = 2;
    return provider({ before: (m) => (m === 'eth_getLogs' && left-- <= 0 ? { error: { code: -32029, message: 'Too Many Requests' } } : undefined) });
  };
  const e = await collect(tight(), tight());
  assert.equal(cell(e, 'getLogsMaxRange').status, 'verified');
  assert.equal(e.logs.spans.find((s) => s.span === 2000).status, 'insufficient');
});

test('a contradiction that a provider showed before a later request failed still counts as dissent', async () => {
  const three = (odd) => collect(null, null, { options: {
    providers: [...PROVIDERS, { url: 'https://c.example/', operator: 'gamma' }],
    transport: transportFor({ 'a.example': provider(), 'b.example': provider(), 'c.example': provider(odd) }),
  } });
  const refuse = { error: { code: -32029, message: 'Too Many Requests' } };
  const to = (p) => p[0].to.toLowerCase();
  const announced = { ...CONTROL_LOG, address: CANONICAL_ANNOUNCER.toLowerCase(), topics: [ANNOUNCEMENT_TOPIC] };
  const latestRoundData = encodeFunctionData({ abi: feedAbi, functionName: 'latestRoundData' });
  for (const [suffix, odd] of [
    ['getLogsMaxRange', { logs: [announced], before: (m, p) => (m === 'eth_getLogs' && p[0].address.toLowerCase() === CONTROL.address ? refuse : undefined) }],
    ['tokens[USDC].permit', { code: { ...codeMap(), [TOKEN.address.toLowerCase()]: '0x6099' }, before: (m, p) => (m === 'eth_call' && to(p) !== FEED.address.toLowerCase() ? refuse : undefined) }],
    ['tokens[USDC].permit', { slots: { [EIP1967_SLOT]: IMPL }, before: (m, p) => (m === 'eth_call' && to(p) !== FEED.address.toLowerCase() ? refuse : undefined) }],
    ['feeds[ETH/USD].acceptance', { feedDecimals: 18, before: (m, p) => (m === 'eth_call' && p[0].data === latestRoundData ? refuse : undefined) }],
    ['feeds[ETH/USD].acceptance', { before: (m, p) => (m === 'eth_call' && to(p) === FEED.address.toLowerCase() ? { error: { code: 3, message: 'execution reverted' } } : undefined) }],
    ['getLogsMaxRange', { logs: [{ ...announced, blockNumber: '0x1' }] }],
    ['getLogsMaxRange', { controlLogs: [CONTROL_LOG, { ...CONTROL_LOG, address: TOKEN.address }] }],
  ]) {
    const c = cell(await three(odd), suffix);
    assert.equal(c.status, 'unverified', suffix);
    assert.match(c.reason, /disagree/, suffix);
  }
  const honest = await three({ before: (m) => (m === 'eth_call' ? refuse : undefined) });
  for (const suffix of ['tokens[USDC].permit', 'feeds[ETH/USD].acceptance']) assert.equal(cell(honest, suffix).status, 'verified', 'an error after matching answers is no dissent');
});

test('logs that were not asked for fail the provider, and logs that differ only in topics or address are a dissent', async () => {
  const range = async (a, b) => cell(await collect(provider({ controlLogs: [{ ...CONTROL_LOG, ...a }] }), provider({ controlLogs: [{ ...CONTROL_LOG, ...b }] })), 'getLogsMaxRange');
  for (const wrong of [{ blockNumber: '0x1' }, { blockNumber: '0x1388' }, { address: TOKEN.address }, { topics: [] }, { topics: [ANNOUNCEMENT_TOPIC] }]) {
    const c = await range(wrong, wrong);
    assert.equal(c.status, 'unverified', JSON.stringify(wrong));
    assert.match(c.reason, /fewer than two/);
  }
  const word = `0x${'0'.repeat(63)}1`;
  assert.match((await range({}, { topics: [...CONTROL_LOG.topics, word] })).reason, /disagree/);
  assert.equal((await range({ topics: [...CONTROL_LOG.topics, word] }, { topics: [...CONTROL_LOG.topics, word] })).status, 'verified');
});

test('a host with a trailing dot is the same site', async () => {
  const providers = [{ url: 'https://a.example/v2/one', operator: 'alpha' }, { url: 'https://a.example./v2/two', operator: 'beta' }];
  const e = await collect(null, null, { options: { providers, transport: transportFor({ 'a.example': provider(), 'a.example.': provider() }) } });
  assert.ok(e.cells.every((c) => c.status === 'unverified'));
});

test('a sampling file is used only when it is one, covers every chain and adds up', () => {
  const entry = (chainId) => ({ chainId, ...summarizeLag([{ host: 'a', operator: 'x', latest: 100, finalized: 40 }, { host: 'b', operator: 'y', latest: 100, finalized: 50 }]) });
  const file = { schemaVersion: 1, startedAt: '2026-12-24T10:00:00.000Z', endedAt: '2026-12-24T12:00:00.000Z', rounds: 120, intervalSeconds: 60, chains: [entry(84532), entry(97)] };
  const samples = loadSamples(file, [84532]);
  assert.deepEqual(samples.get(84532), { startedAt: file.startedAt, endedAt: file.endedAt, rounds: 120, intervalSeconds: 60, ...entry(84532) });
  const broken = (change) => { const copy = structuredClone(file); change(copy); return () => loadSamples(copy, [84532, 97]); };
  for (const [name, change] of Object.entries({
    'another schema': (f) => { f.schemaVersion = 2; },
    'a collection report': (f) => { delete f.startedAt; delete f.endedAt; delete f.rounds; f.retrieved = '2026-12-24'; },
    'a missing chain': (f) => { f.chains.pop(); },
    'a chain listed twice': (f) => { f.chains.push(entry(97)); },
    'no lag': (f) => { delete f.chains[0].maxLag; },
    'a lag that is not a number': (f) => { f.chains[0].maxLag = 'n/a'; },
    'a lag below that of a provider': (f) => { f.chains[0].maxLag = 0; },
    'a negative provider lag': (f) => { f.chains[0].providers[0].maxLag = -1; },
    'a provider without samples': (f) => { f.chains[0].providers[0].samples = 0; },
    'an unknown provider lag': (f) => { Object.assign(f.chains[0].providers[0], { maxLag: null }); f.chains[0].maxLag = 50; },
    'a provider without samples, totals adjusted': (f) => { f.chains[0].samples -= f.chains[0].providers[0].samples; f.chains[0].providers[0].samples = 0; },
    'more samples than rounds': (f) => { f.rounds = 1; f.chains[0].providers[0].samples = 2; f.chains[0].samples = 3; },
    'a URL in place of a host name': (f) => { f.chains[0].providers[0].host = 'https://a.example/v2/secret-path-key'; },
    'an end before the start': (f) => { f.endedAt = '2026-12-24T09:00:00.000Z'; },
    'a sample count that does not add up': (f) => { f.chains[0].samples = 9; },
    'no providers list': (f) => { delete f.chains[0].providers; },
  })) assert.throws(broken(change), /sampling file/, name);
  assert.throws(() => loadSamples(null, [84532]), /sampling file/);
  const extra = structuredClone(file);
  Object.assign(extra.chains[0], { rounds: 9999, note: 'secret-path-key' });
  assert.deepEqual(loadSamples(extra, [84532]).get(84532), samples.get(84532), 'unknown fields are dropped and cannot replace the time window');
});

test('a recorded block that is far from the clock voids the chain: a halted chain or frozen nodes prove nothing about today', async () => {
  for (const blockTime of [NOW - 1000n, NOW + 1000n]) {
    const e = await collect(provider({ blockTime }), provider({ blockTime }));
    assert.ok(e.cells.every((c) => c.status === 'unverified'));
    assert.match(e.cells[0].reason, /clock/);
  }
});

test('a provider that never confirmed the recorded block gives no state evidence', async () => {
  const blind = provider({ before: (m, p) => (m === 'eth_getBlockByNumber' && p[0].startsWith('0x') ? { result: null } : undefined) });
  const noState = provider({ before: (m) => (m === 'eth_getCode' ? { error: { code: -32000, message: 'x' } } : undefined) });
  const e = await collect(null, null, { options: {
    providers: [...PROVIDERS, { url: 'https://c.example/', operator: 'gamma' }],
    transport: transportFor({ 'a.example': provider(), 'b.example': noState, 'c.example': blind }),
  } });
  assert.equal(cell(e, 'announcer').status, 'unverified');
  assert.deepEqual(e.block.agreement.failed.map((f) => f.host), ['c.example']);
});

test('a recorded block that is replaced while the state is read voids the chain', async () => {
  let reads = 0;
  const reorged = provider({ before: (m, p) => {
    if (m !== 'eth_getBlockByNumber' || !p[0].startsWith('0x') || ++reads < 2) return undefined;
    return { result: { number: p[0], hash: keccak256(toBytes('other')), parentHash: blockHash(0n), timestamp: quantity(NOW) } };
  } });
  const e = await collect(reorged, provider());
  assert.ok(e.cells.every((c) => c.status === 'unverified'));
  assert.match(e.cells[0].reason, /recorded block/);
  assert.equal(e.cells.length, 8);
});

test('a recorded block that both providers replace in the same way voids the chain as well', async () => {
  let left = 0;
  const shared = () => { let headers = 0; return provider({ before: (m, p) => {
    if (m !== 'eth_getBlockByNumber' || !p[0].startsWith('0x') || headers++ === 0) return undefined;
    left++;
    const n = BigInt(p[0]);
    return { result: { number: p[0], hash: blockHash(n + 1_000_000n), parentHash: blockHash(n + 999_999n), timestamp: quantity(NOW) } };
  } }); };
  const e = await collect(shared(), shared());
  assert.ok(left > 0, 'the header is read again');
  assert.ok(e.cells.every((c) => c.status === 'unverified' && /not confirmed again/.test(c.reason)));
});

test('the evidence says what a dissenting provider answered, also when that is "no code"', async () => {
  const e = await collect(provider(), provider({ code: { ...codeMap(), [CANONICAL_ANNOUNCER.toLowerCase()]: undefined } }));
  const { answers } = e.contracts.announcer.agreement;
  assert.deepEqual(answers.map((a) => [a.host, a.value === null ? null : a.value.codehash]), [['a.example', EXPECTED.announcer], ['b.example', null]]);
});

test('a provider that is slow to fail does not age the recorded block: some nodes keep state for only half a minute', async () => {
  let failures = 0;
  const head = { before: (m) => (m === 'eth_blockNumber' ? { result: quantity(HEAD + BigInt(failures) * 100n) } : undefined) };
  const e = await collect(null, null, { options: {
    providers: [...PROVIDERS, { url: 'https://c.example/', operator: 'gamma' }],
    transport: transportFor({ 'a.example': provider(head), 'b.example': provider(head), 'c.example': () => { failures++; return { error: { code: -32005, message: 'limit' } }; } }),
  } });
  assert.ok(failures > 1);
  assert.equal(BigInt(e.block.number), HEAD + BigInt(failures) * 100n - 5n);
  assert.equal(cell(e, 'announcer').status, 'verified');
});

test('a provider far behind the best head is excluded', async () => {
  const e = await collect(provider(), provider({ head: HEAD - 1000n }));
  assert.match(e.providers.find((p) => p.host === 'b.example').reason, /behind/);
  assert.ok(e.cells.every((c) => c.status === 'unverified'));
});

test('finality needs a finalized block from two operators, never above the head', async () => {
  const none = provider({ finalized: null });
  assert.match(cell(await collect(provider(), none), 'finalityDepth').reason, /two independent providers report a finalized block/);
  assert.match(cell(await collect(provider(), provider({ finalized: HEAD + 1n })), 'finalityDepth').reason, /two independent providers report a finalized block/);
  const [head] = await sampleHeads([{ host: 'a', operator: 'x', client: { request: async () => ({ number: '0x65' }), blockNumber: async () => 100n } }]);
  assert.match(head.error, /above the head/);
});

test('a sampling file needs successful samples from two operators', async () => {
  const failed = summarizeLag([{ host: 'a', operator: 'x', error: 'down' }, { host: 'b', operator: 'y', error: 'down' }]);
  const single = summarizeLag([{ host: 'a', operator: 'x', latest: 5000, finalized: 4500 }]);
  for (const lag of [failed, single]) assert.match(cell(await collect(provider(), provider(), { options: { lag } }), 'finalityDepth').reason, /sampling/);
});

test('every guard on a token keeps its cells open', async () => {
  const otherHash = () => ({ value: keccak256(toBytes('other')) });
  const cases = [
    ['both proxy slots set', { slots: { [ZEPPELINOS_SLOT]: IMPL, [EIP1967_SLOT]: IMPL } }, ['permit', 'blacklist', 'eip3009'], /implementation/],
    ['no proxy slot set', { slots: {} }, ['permit', 'blacklist', 'eip3009'], /implementation/],
    ['implementation without code', { code: { ...codeMap(), [IMPL.toLowerCase()]: undefined } }, ['permit', 'blacklist', 'eip3009'], /implementation/],
    ['paused', { token: { paused: () => ({ value: true }) } }, ['permit', 'blacklist', 'eip3009'], /paused/],
    ['other permit type hash', { token: { PERMIT_TYPEHASH: otherHash } }, ['permit'], /PERMIT_TYPEHASH/],
    ['other authorization type hash', { token: { TRANSFER_WITH_AUTHORIZATION_TYPEHASH: otherHash } }, ['eip3009'], /EIP-3009/],
  ];
  for (const [name, tweak, open, reason] of cases) {
    const e = await collect(provider(tweak), provider(tweak));
    for (const key of ['permit', 'blacklist', 'eip3009']) {
      const c = cell(e, `tokens[USDC].${key}`);
      assert.equal(c.status, open.includes(key) ? 'unverified' : 'verified', `${name}: ${key}`);
      if (open.includes(key)) assert.match(c.reason, reason, name);
    }
  }
});

function codeMap() {
  return {
    [CANONICAL_ANNOUNCER.toLowerCase()]: ANNOUNCER_CODE, [ERC6538_REGISTRY_ADDRESS.toLowerCase()]: REGISTRY_CODE,
    [TOKEN.address.toLowerCase()]: '0x6005', [IMPL.toLowerCase()]: '0x6006', [FEED.address.toLowerCase()]: '0x6007',
    '0xca11bde05977b3631167028862be2a173976ca11': '0x6008',
  };
}

// ---------------------------------------------------------------- deployment readback
const ROUTER = '0x000000000000000000000000000000000000a001';
const SWEEPER = '0x000000000000000000000000000000000000a002';
const FEE_TO = '0x000000000000000000000000000000000000a003';
const MANIFEST = {
  chainId: 84532, announcer: CANONICAL_ANNOUNCER, router: getAddress(ROUTER), sweepRelayer: getAddress(SWEEPER), feeRecipient: getAddress(FEE_TO), feeBps: 25,
  deployTx: { router: `0x${'11'.repeat(32)}`, sweepRelayer: `0x${'22'.repeat(32)}` }, solcVersion: '0.8.28+commit.7893614a', commit: 'ab'.repeat(20),
  bytecodeHashes: { router: keccak256('0x6101'), sweepRelayer: keccak256('0x6102') }, date: '2026-12-24T00:00:00Z',
};
/** A provider that serves the deployed router; `tweak` replaces answers. */
function deployed({ feeTo = FEE_TO, code = {}, minedIn = 4000n, finalized = HEAD - 600n, receipt = {}, hashOf = blockHash, seen = [] } = {}) {
  const codes = { [CANONICAL_ANNOUNCER.toLowerCase()]: ANNOUNCER_CODE, [ROUTER]: '0x6101', [SWEEPER]: '0x6102', ...code };
  const word = (hex) => `0x${hex.replace(/^0x/, '').toLowerCase().padStart(64, '0')}`;
  return (method, params) => {
    if (method === 'eth_chainId') return { result: quantity(84532) };
    if (method === 'eth_blockNumber') return { result: quantity(HEAD) };
    if (method === 'eth_getBlockByNumber') {
      const n = params[0] === 'finalized' ? finalized : BigInt(params[0]);
      return { result: { number: quantity(n), hash: hashOf(n), parentHash: hashOf(n - 1n), timestamp: quantity(NOW) } };
    }
    if (method === 'eth_getTransactionReceipt') {
      const contractAddress = { [MANIFEST.deployTx.router]: ROUTER, [MANIFEST.deployTx.sweepRelayer]: SWEEPER }[params[0]];
      return { result: { transactionHash: params[0], status: '0x1', contractAddress, blockNumber: quantity(minedIn), blockHash: hashOf(minedIn), from: FEE_TO, to: null, logs: [], extra: Math.random(), ...receipt } };
    }
    seen.push(params[1]);
    if (method === 'eth_getCode') return { result: codes[params[0].toLowerCase()] ?? '0x' };
    if (method === 'eth_call') return { result: { FEE_BPS: word('19'), FEE_RECIPIENT: word(feeTo), ANNOUNCER: word(CANONICAL_ANNOUNCER) }[decodeFunctionData({ abi: ghostPayRouterAbi, data: params[0].data }).functionName] };
    throw new Error(`unexpected method ${method}`);
  };
}
const readback = (a, b, extra = {}) => readbackDeployment({
  text: JSON.stringify(MANIFEST), chain: CHAIN, providers: PROVIDERS, expected: EXPECTED,
  transport: transportFor({ 'a.example': a, 'b.example': b }), sleep: async () => undefined, random: () => 0, ...extra,
});

test('a deployment readback needs two operators to return exactly what the manifest says', async () => {
  const seen = [];
  const report = await readback(deployed({ seen }), deployed({ seen }));
  assert.deepEqual([...new Set(seen)], [quantity(HEAD - 5n)], 'every state read names the recorded block');
  assert.deepEqual(report, {
    chainId: 84532, manifestSha256: createHash('sha256').update(JSON.stringify(MANIFEST)).digest('hex'), router: MANIFEST.router, sweepRelayer: MANIFEST.sweepRelayer,
    feeRecipient: MANIFEST.feeRecipient, announcer: CANONICAL_ANNOUNCER, announcerCodehash: EXPECTED.announcer, feeBps: 25,
    block: { number: HEAD - 5n, hash: blockHash(HEAD - 5n), timestamp: NOW },
    deployTx: { router: { hash: MANIFEST.deployTx.router, blockNumber: 4000n }, sweepRelayer: { hash: MANIFEST.deployTx.sweepRelayer, blockNumber: 4000n } },
    notChecked: ['commit', 'date', 'signature', 'solcVersion'],
    bytecodeHashes: MANIFEST.bytecodeHashes, providers: [{ host: 'a.example', operator: 'alpha' }, { host: 'b.example', operator: 'beta' }],
  });
  assert.ok(!canonicalJson(report).includes('secret-path-key'));
});

test('a deployment readback fails closed', async () => {
  await assert.rejects(readback(deployed(), deployed({ feeTo: ROUTER })), /DEPLOYMENT_UNVERIFIED|RPC/);
  await assert.rejects(readback(deployed({ code: { [ROUTER]: '0x6109' } }), deployed({ code: { [ROUTER]: '0x6109' } })), /router code hash differs/);
  await assert.rejects(readback(deployed({ code: { [CANONICAL_ANNOUNCER.toLowerCase()]: '0x6109' } }), deployed({ code: { [CANONICAL_ANNOUNCER.toLowerCase()]: '0x6109' } })), /announcer/);
  await assert.rejects(readback(deployed(), () => new Error('down')), /two independent providers/);
  await assert.rejects(readback(deployed(), deployed(), { providers: PROVIDERS.map((p) => ({ ...p, operator: 'same' })) }), /two independent providers/);
  await assert.rejects(readback(deployed(), deployed(), { text: JSON.stringify({ ...MANIFEST, chainId: 1 }) }));
  const both = (tweak) => readback(deployed(tweak), deployed(tweak));
  await assert.rejects(both({ minedIn: 4401n }), /not final yet: router was mined in block 4401, finalized up to 4400/);
  await assert.rejects(readback(deployed(), deployed({ finalized: 3999n })), /not final yet/);
  await assert.rejects(both({ minedIn: 4999n, code: { [ROUTER]: '0x', [SWEEPER]: '0x' } }), /not final yet/, 'right after the deployment the recorded block does not hold the contracts yet; that is no alarm');
  await assert.rejects(both({ receipt: { status: '0x0' } }), /router deployment transaction/);
  await assert.rejects(both({ receipt: { contractAddress: FEE_TO } }), /router deployment transaction/);
  await assert.rejects(both({ receipt: { contractAddress: null } }), /router deployment transaction/);
  await assert.rejects(readback(deployed(), deployed({ receipt: { status: '0x0' } })), /providers disagree on the router deployment transaction/);
  await assert.rejects(readback(deployed(), deployed({ hashOf: (n) => blockHash(n + 1n) })), /providers disagree on the recorded block/);
  const moved = () => { let reads = 0; return deployed({ hashOf: (n) => (n === HEAD - 5n && reads++ > 0 ? blockHash(1n) : blockHash(n)) }); };
  await assert.rejects(readback(moved(), moved()), /the recorded block 4995 was replaced/);
});

test('a deployment readback refuses a manifest with a policy section, because it does not check one', async () => {
  const policy = {
    ...MANIFEST, policyImplementation: getAddress(`0x${'0'.repeat(36)}a004`), policyFactory: getAddress(`0x${'0'.repeat(36)}a005`), policyFeeToken: TOKEN.address, policyFlatFee: '1', policyFeeRecipient: getAddress(FEE_TO),
    deployTx: { ...MANIFEST.deployTx, policyImplementation: `0x${'33'.repeat(32)}`, policyFactory: `0x${'44'.repeat(32)}` },
    bytecodeHashes: { ...MANIFEST.bytecodeHashes, policyImplementation: keccak256('0x6103'), policyFactory: keccak256('0x6104') },
  };
  await assert.rejects(readback(deployed(), deployed({ code: { [policy.policyFactory.toLowerCase()]: '0x6104' } }), { text: JSON.stringify(policy) }), /policy section/);
});
