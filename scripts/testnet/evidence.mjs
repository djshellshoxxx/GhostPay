/**
 * Read-only testnet evidence for `packages/chain-adapters/config/matrix.json`.
 *
 * Every state read is pinned to one recorded block and repeated against at least two independently operated RPC
 * providers. A value is evidence only when two operators return it and no provider returns anything else; an error,
 * a disagreement or a missing provider leaves the cell unverified with a reason. Nothing here signs, broadcasts or
 * writes on-chain state: the only methods sent are eth_chainId, eth_blockNumber, eth_getBlockByNumber, eth_getCode,
 * eth_getStorageAt, eth_call, eth_getLogs and eth_getTransactionReceipt.
 */
import { decodeErrorResult, decodeFunctionResult, encodeFunctionData, getAddress, isAddress, keccak256, multicall3Abi, parseAbi, sha256, stringToHex } from 'viem';
import {
  ANNOUNCEMENT_TOPIC, CANONICAL_ANNOUNCER, ChainAdapterError, ERC6538_REGISTRY_ADDRESS, RpcHttpError, createAggregatorReader, createClient,
  eip712DomainSeparator, loadDeployment, readPrice, verifyDeployment, withSignal,
} from '@ghostpay/chain-adapters';

/** keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"), EIP-2612. */
export const PERMIT_TYPEHASH = keccak256(stringToHex('Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)'));
/** keccak256("TransferWithAuthorization(...)"), EIP-3009. */
export const AUTHORIZATION_TYPEHASH = keccak256(stringToHex(
  'TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)'));
/** Implementation slot of Circle's FiatTokenProxy: keccak256("org.zeppelinos.proxy.implementation"). */
export const ZEPPELINOS_SLOT = keccak256(stringToHex('org.zeppelinos.proxy.implementation'));
/** EIP-1967 implementation slot: keccak256("eip1967.proxy.implementation") - 1. */
export const EIP1967_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
/** Multicall3, used only through eth_call so that revert reasons come back as ordinary return data. */
export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';

export const TOKEN_ABI = parseAbi([
  'function name() view returns (string)', 'function symbol() view returns (string)', 'function version() view returns (string)',
  'function decimals() view returns (uint8)', 'function paused() view returns (bool)', 'function nonces(address owner) view returns (uint256)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)', 'function PERMIT_TYPEHASH() view returns (bytes32)',
  'function TRANSFER_WITH_AUTHORIZATION_TYPEHASH() view returns (bytes32)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'function blacklister() view returns (address)', 'function isBlacklisted(address account) view returns (bool)',
  'function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)',
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
  'function transferFrom(address from, address to, uint256 value) returns (bool)',
]);
const ERROR_ABI = parseAbi(['error Error(string)', 'error Panic(uint256)']);
const FEED_ABI = parseAbi(['function description() view returns (string)', 'function aggregator() view returns (address)']);

/** An address with no known key and no role: keccak256("GhostPay read-only probe") truncated. It never signs. */
const PROBE = getAddress(`0x${keccak256(stringToHex('GhostPay read-only probe')).slice(-40)}`);
const ONE = `0x${'1'.padStart(64, '0')}`;
const MAX_UINT256 = (1n << 256n) - 1n;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;

export const LOG_SPANS = Object.freeze([1000, 2000, 5000, 10_000]);
/** Long enough for a public limit of ten requests per minute. */
const MAX_GAP_MS = 7000;
const LIMITS = Object.freeze({ timeoutMs: 15_000, maxResponseBytes: 2 * 1024 * 1024, retries: 5, baseDelayMs: 750 });
/** Margin below the lowest head, so that every provider has the recorded block. */
const HEAD_MARGIN_MS = 10_000;
/** A provider further behind the best head than this is not used for the recorded block. */
const MAX_LAG_MS = 120_000;
/** The recorded block must be this close to the local clock. The rest is margin for slow providers and paced requests. */
const MAX_CLOCK_SKEW_SECONDS = 300n;
/** A round starts at the heartbeat and lands a little later: up to 60 s late in 14 days of history read on 2026-12-24. */
export const HEARTBEAT_GRACE_SECONDS = 300n;

const quantity = (n) => `0x${n.toString(16)}`;
const hostOf = (url) => new URL(url).hostname.replace(/\.+$/, '');
const message = (error) => (error instanceof ChainAdapterError ? error.message : 'unexpected failure');

/** Sorted-key JSON with bigint as decimal strings: identical answers give identical bytes. */
export function canonicalJson(value) {
  const sort = (v) => {
    if (typeof v === 'bigint') return v.toString();
    if (Array.isArray(v)) return v.map(sort);
    if (typeof v !== 'object' || v === null) return v;
    return Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, sort(v[k])]));
  };
  return `${JSON.stringify(sort(value), null, 2)}\n`;
}

/** The last two host labels: whoever holds that name controls every endpoint under it. */
const siteOf = (host) => host.split('.').slice(-2).join('.').toLowerCase();

/**
 * Number of separate operators, counted by name and by site, whichever is smaller. That is not proof of separate nodes.
 * Do not list aggregators: they hide whose node answers.
 */
const independent = (rows) => Math.min(new Set(rows.map((r) => r.operator.toLowerCase())).size, new Set(rows.map((r) => siteOf(r.host))).size);

/**
 * Reduces one read from several providers. `agreed` needs the same value from two different operators and no other
 * value from anyone. An error counts neither for nor against a value, but what a provider showed in the parts of a read
 * before its error (`seen`) still counts against it.
 */
export function reconcile(results) {
  const answered = results.filter((r) => r.error === undefined);
  const failed = results.filter((r) => r.error !== undefined).map((r) => ({ host: r.host, reason: r.error }));
  const values = new Set(answered.map((r) => canonicalJson(r.value)));
  const agreement = { agreed: answered.map((r) => r.host), failed };
  const same = (a, b) => canonicalJson({ v: a }) === canonicalJson({ v: b });
  const partial = answered.length === 0 ? [] : results.filter((r) => r.error !== undefined && Object.entries(r.seen ?? {}).some(([k, v]) => !same(v, answered[0].value?.[k])));
  if (values.size > 1 || partial.length > 0) {
    return { status: 'disagreed', agreement: { agreed: [], failed, answers: [...answered, ...partial].map((r) => ({ host: r.host, value: r.error === undefined ? r.value : r.seen })) } };
  }
  if (independent(answered) < 2) return { status: 'insufficient', agreement };
  return { status: 'agreed', value: answered[0].value, agreement };
}

const why = (r, what) => (r.status === 'disagreed' ? `providers disagree on ${what}`
  : `fewer than two independent providers answered for ${what}`);

/** Largest `latest - finalized` distance per provider. Failed samples are counted and never treated as zero lag. */
export function summarizeLag(rows) {
  const providers = new Map();
  let failed = 0;
  for (const row of rows) {
    if (row.error !== undefined) { failed++; continue; }
    const key = `${row.host} ${row.operator}`;
    const entry = providers.get(key) ?? { ...identity(row), samples: 0, maxLag: 0 };
    entry.samples++;
    entry.maxLag = Math.max(entry.maxLag, row.latest - row.finalized);
    providers.set(key, entry);
  }
  const list = [...providers.values()];
  return { maxLag: list.reduce((max, p) => Math.max(max, p.maxLag), 0), samples: rows.length - failed, failed, providers: list };
}

const identity = ({ host, operator }) => ({ host, operator });

const RATE_LIMIT_TEXT = /^\s*"[^"]{0,200}\bStatusCode: 429\b[^"]{0,200}"\s*$/;

/**
 * Sends one request at a time to each site (the last two host labels), with a gap after each. Public operators limit
 * requests per client address across all of their chains, so chains can be collected together without tripping them.
 * Every HTTP 429 doubles the gap of that site, up to MAX_GAP_MS. Every answer takes a quarter off: less than a refusal
 * adds, because the client asks for the chain ID again before each retry and that answer must not undo the wait.
 * Some gateways report a 429 as a JSON string under status 200 (`"Backend error, StatusCode: 429, retried 0"`); that
 * counts as a 429 too, so the client retries it instead of giving the provider up.
 */
export function pacedTransport(transport, gapMs, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))) {
  const queues = new Map();
  const gaps = new Map();
  return {
    send(url, body, init) {
      const site = siteOf(hostOf(url));
      const turn = (queues.get(site) ?? Promise.resolve()).then(() => transport.send(url, body, init)).then((text) => {
        if (RATE_LIMIT_TEXT.test(text)) throw new RpcHttpError(429);
        return text;
      });
      const gap = () => gaps.get(site) ?? gapMs;
      queues.set(site, turn.then(() => gaps.set(site, Math.max(Math.round(gap() * 0.75), gapMs)), (error) => {
        if (error?.status === 429) gaps.set(site, Math.min(gap() * 2, MAX_GAP_MS));
      }).then(() => sleep(gap())));
      return turn;
    },
  };
}

/** `read` gets an object for the parts that it has read so far; they are kept when a later part fails. */
async function attempt(provider, read) {
  const seen = {};
  try {
    return { ...identity(provider), value: await read(provider.client, seen) };
  } catch (error) {
    return { ...identity(provider), error: message(error), seen };
  }
}

async function hexCall(client, method, params, pattern) {
  const result = await client.request(method, params);
  if (typeof result !== 'string' || !pattern.test(result)) throw new ChainAdapterError('RPC_FAILURE', `malformed ${method} result`);
  return result.toLowerCase();
}
const BYTES = /^0x(?:[0-9a-fA-F]{2})*$/;
const WORD = /^0x[0-9a-fA-F]{64}$/;

/** Runtime code hash and size, or `null` when the address holds no code. */
async function codeAt(client, address, tag) {
  const code = await hexCall(client, 'eth_getCode', [address, tag], BYTES);
  return code === '0x' ? null : { codehash: keccak256(code), bytes: (code.length - 2) / 2 };
}

async function taggedBlock(client, tag) {
  const block = await client.request('eth_getBlockByNumber', [tag, false]);
  if (typeof block !== 'object' || block === null || typeof block.number !== 'string' || !/^0x[0-9a-f]+$/.test(block.number)) {
    throw new ChainAdapterError('RPC_FAILURE', `no ${tag} block`);
  }
  return BigInt(block.number);
}

/** Distance below the lowest head at which every provider should have the block. */
const headMargin = (chain) => BigInt(Math.max(2, Math.ceil(HEAD_MARGIN_MS / chain.blockTimeMs)));

async function blockAt(client, number) {
  const block = await client.getBlock(number);
  if (block === null || block.timestamp === undefined) throw new ChainAdapterError('RPC_FAILURE', 'recorded block unavailable');
  return block;
}

/** One `finalized` and `latest` reading per provider. */
export async function sampleHeads(providers) {
  return Promise.all(providers.map(async (p) => {
    try {
      // `finalized` is read first: the head can only move on in between, which overstates the lag and never hides it.
      const finalized = await taggedBlock(p.client, 'finalized');
      const latest = await p.client.blockNumber();
      if (finalized > latest) throw new ChainAdapterError('RPC_FAILURE', 'finalized block is above the head');
      return { ...identity(p), finalized: Number(finalized), latest: Number(latest) };
    } catch (error) { return { ...identity(p), error: message(error) }; }
  }));
}

function tokenCalls(token) {
  const call = (functionName, ...args) => ({ functionName, args });
  return {
    name: call('name'), symbol: call('symbol'), version: call('version'), decimals: call('decimals'), paused: call('paused'),
    nonce: call('nonces', PROBE), domainSeparator: call('DOMAIN_SEPARATOR'), permitTypehash: call('PERMIT_TYPEHASH'),
    authorizationTypehash: call('TRANSFER_WITH_AUTHORIZATION_TYPEHASH'), authorizationState: call('authorizationState', PROBE, ONE),
    blacklister: call('blacklister'), tokenBlacklisted: call('isBlacklisted', token.address), probeBlacklisted: call('isBlacklisted', PROBE),
    // r = s = 1 is a well-formed signature that recovers to an unrelated address. It authorises nothing.
    permitExpired: call('permit', PROBE, PROBE, 0n, 1n, 27, ONE, ONE),
    permitBadSignature: call('permit', PROBE, PROBE, 0n, MAX_UINT256, 27, ONE, ONE),
    authorizationExpired: call('transferWithAuthorization', PROBE, PROBE, 0n, 0n, 1n, ONE, 27, ONE, ONE),
    authorizationBadSignature: call('transferWithAuthorization', PROBE, PROBE, 0n, 0n, MAX_UINT256, ONE, 27, ONE, ONE),
    // Circle blacklists the token contract itself, which makes it a read-only witness that transfers are blocked.
    blacklistedTransfer: call('transferFrom', token.address, PROBE, 0n),
  };
}

function decodeProbe(call, { success, returnData }) {
  if (success) {
    try {
      const value = decodeFunctionResult({ abi: TOKEN_ABI, functionName: call.functionName, data: returnData });
      return { value: value === undefined ? 'returned without reverting' : value };
    } catch {
      return { undecodable: true };
    }
  }
  try {
    const { errorName, args } = decodeErrorResult({ abi: ERROR_ABI, data: returnData });
    return { revert: errorName === 'Error' ? String(args[0]) : `panic ${String(args[0])}` };
  } catch {
    return { revert: '' };
  }
}

/** An answer that says "nothing here" or that cannot be decoded is returned, not thrown: next to a good answer it is a dissent. */
async function readToken(client, token, tag, seen) {
  seen.proxy = await codeAt(client, token.address, tag);
  if (seen.proxy === null) return seen;
  seen.zeppelinosSlot = await hexCall(client, 'eth_getStorageAt', [token.address, ZEPPELINOS_SLOT, tag], WORD);
  seen.eip1967Slot = await hexCall(client, 'eth_getStorageAt', [token.address, EIP1967_SLOT, tag], WORD);
  const set = [['zeppelinos', seen.zeppelinosSlot], ['eip1967', seen.eip1967Slot]].filter(([, word]) => BigInt(word) !== 0n);
  seen.proxyKind = set.length === 1 ? set[0][0] : null;
  seen.implementation = set.length === 1 ? getAddress(`0x${set[0][1].slice(-40)}`) : null;
  const calls = tokenCalls(token);
  const keys = Object.keys(calls);
  const data = encodeFunctionData({ abi: multicall3Abi, functionName: 'aggregate3', args: [keys.map((k) => ({
    target: token.address, allowFailure: true, callData: encodeFunctionData({ abi: TOKEN_ABI, ...calls[k] }),
  }))] });
  const raw = await hexCall(client, 'eth_call', [{ to: MULTICALL3, data }, tag], BYTES);
  let results;
  try { results = decodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', data: raw }); } catch { results = []; }
  if (results.length !== keys.length) return { ...seen, undecodable: true };
  seen.probes = Object.fromEntries(keys.map((k, i) => [k, decodeProbe(calls[k], results[i])]));
  seen.implementationCode = seen.implementation === null ? null : await codeAt(client, seen.implementation, tag);
  return seen;
}

/** Each entry is a list of problems; an empty list means the capability was observed working. */
export function tokenVerdicts(token, state) {
  const p = state.probes;
  if (p === undefined) {
    const problem = [state.proxy === null ? 'no contract code at the token address' : 'the token answers could not be decoded'];
    return { permit: problem, blacklist: problem, eip3009: problem };
  }
  const base = [];
  if (p.symbol.value !== token.symbol) base.push('symbol differs from the allowlist');
  if (p.decimals.value !== token.decimals) base.push('decimals differ from the allowlist');
  if (p.paused.value !== false) base.push('token is paused or has no pause flag');
  if (state.implementation === null || state.implementationCode === null) base.push('proxy implementation could not be resolved');
  const rebuilt = typeof p.name.value === 'string' && typeof p.version.value === 'string'
    ? eip712DomainSeparator({ name: p.name.value, version: p.version.value, chainId: token.chainId, verifyingContract: token.address }) : null;
  const signed = [...base];
  if (rebuilt === null || p.domainSeparator.value?.toLowerCase?.() !== rebuilt.toLowerCase()) {
    signed.push('DOMAIN_SEPARATOR does not rebuild from name, version, chain id and address');
  }
  const permit = [...signed];
  if (p.permitTypehash.value !== PERMIT_TYPEHASH) permit.push('PERMIT_TYPEHASH is not the ERC-2612 one');
  if (typeof p.nonce.value !== 'bigint') permit.push('nonces(address) for permit is missing');
  if (!/expired/i.test(p.permitExpired.revert ?? '')) permit.push('an expired permit was not refused as expired');
  if (!/invalid signature/i.test(p.permitBadSignature.revert ?? '')) permit.push('a permit with a wrong signature was not refused as such');
  const eip3009 = [...signed];
  if (p.authorizationTypehash.value !== AUTHORIZATION_TYPEHASH) eip3009.push('TRANSFER_WITH_AUTHORIZATION_TYPEHASH is not the EIP-3009 one');
  if (p.authorizationState.value !== false) eip3009.push('authorizationState is missing');
  if (!/expired/i.test(p.authorizationExpired.revert ?? '')) eip3009.push('an expired authorization was not refused as expired');
  if (!/invalid signature/i.test(p.authorizationBadSignature.revert ?? '')) eip3009.push('an authorization with a wrong signature was not refused as such');
  const blacklist = [...base];
  if (typeof p.blacklister.value !== 'string' || p.blacklister.value === ZERO_ADDRESS) blacklist.push('no blacklister role');
  if (p.tokenBlacklisted.value !== true || p.probeBlacklisted.value !== false) blacklist.push('isBlacklisted does not separate the token contract from an unused address');
  if (!/blacklisted/i.test(p.blacklistedTransfer.revert ?? '')) blacklist.push('a transfer from a blacklisted account was not refused as blacklisted');
  return { permit, blacklist, eip3009 };
}

async function readFeed(client, feed, tag, now, seen) {
  seen.code = await codeAt(client, feed.address, tag);
  if (seen.code === null) return { ...seen, problem: 'no contract code at the feed address' };
  // createAggregatorReader reads `latest`; evidence must come from the recorded block.
  let answered = false;
  const pinned = { request: async (method, params) => {
    answered = false;
    const result = await client.request(method, method === 'eth_call' ? [params[0], tag] : params);
    answered = true;
    return result;
  } };
  try {
    const reader = createAggregatorReader(pinned);
    seen.decimals = await reader.decimals(feed.address);
    seen.round = await reader.latestRoundData(feed.address);
    const text = async (functionName) => decodeFunctionResult({ abi: FEED_ABI, functionName, data: await hexCall(
      pinned, 'eth_call', [{ to: feed.address, data: encodeFunctionData({ abi: FEED_ABI, functionName }) }], BYTES) });
    seen.description = await text('description');
    seen.aggregator = await text('aggregator');
  } catch (error) {
    // A revert is an answer about the state of the recorded block, unlike an outage.
    if (error?.reverted === true) seen.reverted = true;
    if (!answered) throw error;
    return { ...seen, problem: 'the feed answers could not be decoded' };
  }
  const { decimals, round, description } = seen;
  let problem = null;
  try {
    await readPrice({ decimals: async () => decimals, latestRoundData: async () => round }, feed.address, {
      now, maxAgeSeconds: BigInt(feed.heartbeatSec) + HEARTBEAT_GRACE_SECONDS, expectedDecimals: feed.decimals, enforceUsdPeg: feed.base === 'USDC' && feed.quote === 'USD',
    });
  } catch (error) { problem = message(error); }
  if (description !== `${feed.base} / ${feed.quote}`) problem = 'feed description differs from the configured pair';
  return { ...seen, ageSeconds: now - round.updatedAt, problem };
}

/** Count and digest of the logs of `span` blocks. The digest covers the full sorted logs, so a truncated answer shows. */
async function readLogs(client, address, topic, block, span, seen) {
  const fromBlock = block - BigInt(span) + 1n;
  const logs = await client.getLogs({ address, topics: [topic], fromBlock, toBlock: block });
  for (const l of logs) {
    const at = BigInt(l.blockNumber);
    if (String(l.address).toLowerCase() !== address.toLowerCase() || String(l.topics?.[0]).toLowerCase() !== topic.toLowerCase() || at < fromBlock || at > block) {
      seen.strayLogs = true; // no honest answer has this field, so it counts as dissent
      throw new ChainAdapterError('RPC_FAILURE', 'the answer holds logs that were not asked for');
    }
  }
  const rows = logs.map((l) => [l.blockNumber, l.logIndex, l.blockHash, l.address, l.topics.join(','), l.data].map(String).join(' ').toLowerCase()).sort();
  return { count: logs.length, digest: sha256(stringToHex(rows.join('\n'))) };
}

/**
 * Widens the announcement range until the first refusal. At the configured span it also reads the control contract,
 * before the wider spans can use up a public endpoint's allowance.
 */
async function probeLogs(provider, block, spans, control) {
  const outcomes = [];
  let answer = { error: 'range not probed' };
  for (const span of spans) {
    const shown = {};
    try {
      const read = await readLogs(provider.client, CANONICAL_ANNOUNCER, ANNOUNCEMENT_TOPIC, block, span, shown);
      outcomes.push({ span, outcome: 'served', ...read });
      if (span === control.span) {
        answer = await attempt(provider, async (client, seen) => {
          seen.announcer = read;
          return { announcer: read, control: await readLogs(client, control.address, control.topic, block, span, seen) };
        });
      }
    } catch (error) {
      outcomes.push({ span, outcome: 'refused', reason: message(error) });
      if (span <= control.span) answer = { error: message(error), seen: shown };
      break;
    }
  }
  return { outcomes, answer: { ...identity(provider), ...answer } };
}

const HASH = /^0x[0-9a-f]{64}$/;
const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
const isHost = (v) => typeof v === 'string' && /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(v);
const isOperator = (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9 ().&-]{0,39}$/.test(v);
const isControl = (v) => isAddress(v?.address ?? '') && /^[A-Za-z]\w*\((?:[a-z]\w*(?:,[a-z]\w*)*)?\)$/.test(v.event ?? '');
const isHttps = (v) => { try { const u = new URL(v); return u.protocol === 'https:' && u.username === '' && u.password === ''; } catch { return false; } };

/** Validates the curated sources file. Only configured, enabled testnets are accepted, each exactly once. */
export function loadSources(raw, chains) {
  const check = (ok, what) => { if (!ok) throw new Error(`evidence sources: ${what}`); };
  check(raw?.schemaVersion === 1 && Array.isArray(raw.chains), 'expected schemaVersion 1 and a chains array');
  check(HASH.test(raw.announcer?.codehash) && isHttps(raw.announcer.source) && isDate(raw.announcer.retrieved), 'announcer needs a code hash, https source and date');
  check(isHttps(raw.registry?.source) && isDate(raw.registry.retrieved), 'registry needs an https source and date for its code');
  const enabled = chains.filter((c) => c.testnet && c.enabled);
  check(new Set(raw.chains.map((r) => r.chainId)).size === raw.chains.length, 'duplicate chain');
  for (const c of enabled) check(raw.chains.some((r) => r.chainId === c.chainId), `no row for chain ${c.chainId}`);
  return raw.chains.map((row) => {
    const chain = enabled.find((c) => c.chainId === row.chainId);
    check(chain !== undefined, `chain ${row.chainId} is not an enabled testnet`);
    check(HASH.test(row.registryCodehash), `chain ${row.chainId} needs a registry code hash`);
    check(Array.isArray(row.providers) && row.providers.every((p) => isHttps(p.url) && isOperator(p.operator)), `chain ${row.chainId} has an invalid provider`);
    const named = row.providers.map((p) => ({ ...p, host: hostOf(p.url) }));
    check(named.every((a) => named.every((b) => (siteOf(a.host) === siteOf(b.host)) === (a.operator.toLowerCase() === b.operator.toLowerCase()))), `chain ${row.chainId} must name one operator per site`);
    check(independent(named.filter((p) => p.logsOnly !== true)) >= 2, `chain ${row.chainId} needs two independent providers`);
    check(isControl(row.logControl), `chain ${row.chainId} needs a log control contract and event`);
    const f = row.finality;
    check(Number.isSafeInteger(f?.depth) && f.depth > 0 && isHttps(f.source) && isDate(f.retrieved) && typeof f.basis === 'string' && f.basis !== '', `chain ${row.chainId} needs a sourced finality depth`);
    return { chain, providers: row.providers, finality: f, logControl: row.logControl, expected: { announcer: raw.announcer.codehash, registry: row.registryCodehash } };
  });
}

/**
 * Validates the file of an earlier sampling run. A wrong or incomplete file must stop the collection: read as "no lag",
 * it would prove a finality depth that the real samples contradict.
 *
 * @returns Map from chain ID to that chain's summary and the time window of the run.
 */
export function loadSamples(raw, chainIds) {
  const check = (ok, what) => { if (!ok) throw new Error(`the --lag file is not a complete sampling file: ${what}`); };
  const whole = (v, min) => Number.isSafeInteger(v) && v >= min;
  const isTime = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(v) && Number.isFinite(Date.parse(v));
  check(raw?.schemaVersion === 1 && Array.isArray(raw.chains), 'expected schemaVersion 1 and a chains array');
  const { startedAt, endedAt, rounds, intervalSeconds } = raw;
  check(isTime(startedAt) && isTime(endedAt) && Date.parse(startedAt) <= Date.parse(endedAt) && whole(rounds, 1) && whole(intervalSeconds, 1), 'expected startedAt, endedAt, rounds and intervalSeconds');
  return new Map(chainIds.map((id) => {
    const rows = raw.chains.filter((c) => c?.chainId === id);
    check(rows.length === 1 && Array.isArray(rows[0].providers), `expected one entry with providers for chain ${id}`);
    const { maxLag, samples, failed } = rows[0];
    const providers = rows[0].providers.map((p) => ({ host: p?.host, operator: p?.operator, samples: p?.samples, maxLag: p?.maxLag }));
    check(whole(failed, 0) && providers.every((p) => isHost(p.host) && isOperator(p.operator) && whole(p.samples, 1) && p.samples <= rounds && whole(p.maxLag, 0)), `chain ${id} has a provider without a host name, samples or lag`);
    check(maxLag === providers.reduce((max, p) => Math.max(max, p.maxLag), 0) && samples === providers.reduce((sum, p) => sum + p.samples, 0), `the totals of chain ${id} do not match its providers`);
    return [id, { startedAt, endedAt, rounds, intervalSeconds, chainId: id, maxLag, samples, failed, providers }];
  }));
}

/**
 * Collects the evidence of one chain.
 *
 * @param o.chain Configured chain, from `CHAINS`.
 * @param o.tokens Configured tokens of the chain.
 * @param o.feeds Configured feeds of the chain.
 * @param o.providers `{ url, operator, logsOnly? }` rows; the operator names who runs the endpoint, and
 *   `logsOnly` spares a tightly rate-limited one the state reads.
 * @param o.expected Reproduced runtime code hashes `{ announcer, registry }`.
 * @param o.finality `{ depth, source, retrieved }` from the network's own documentation.
 * @param o.lag Optional entry of {@link loadSamples} for this chain, from an earlier sampling run.
 * @param o.logControl `{ address, event }` of a contract with regular logs; shows that a provider really searched the range.
 * @param o.clock Current unix time in seconds, as bigint.
 * @param o.signal Optional overall deadline.
 */
export async function collectChain(o) {
  const { chain, tokens, feeds, expected, finality, lag, logControl, signal, spans = LOG_SPANS, clock = () => BigInt(Math.floor(Date.now() / 1000)) } = o;
  const root = `chains[${chain.chainId}]`;
  const cells = [];
  // An open cell carries no value, except these two: they mirror the configuration whether or not it is proven.
  const configured = { finalityDepth: chain.finalityDepth, getLogsMaxRange: chain.getLogsMaxRange };
  const add = (suffix, reason, value, extra = {}) => cells.push(reason === null
    ? { path: `${root}.${suffix}`, status: 'verified', value, reason: null, ...extra }
    : { path: `${root}.${suffix}`, status: 'unverified', value: configured[suffix] ?? null, reason });
  const suffixes = ['finalityDepth', 'getLogsMaxRange', 'announcer', 'registry',
    ...tokens.flatMap((t) => ['permit', 'blacklist', 'eip3009'].map((k) => `tokens[${t.symbol}].${k}`)),
    ...feeds.map((f) => `feeds[${f.base}/${f.quote}].acceptance`)];
  const evidence = { chainId: chain.chainId, name: chain.name, block: null, providers: [], heads: [], cells };
  const order = suffixes.map((s) => `${root}.${s}`);
  const abandon = (reason) => { cells.length = 0; for (const s of suffixes) add(s, reason); return evidence; };

  const opened = await Promise.all(o.providers.map(async ({ url, operator, logsOnly }) => {
    const row = { host: hostOf(url), operator, ...(logsOnly === true ? { logsOnly } : {}) };
    try {
      const client = withSignal(await createClient(chain, url, {
        ...LIMITS, ...(signal === undefined ? {} : { openSignal: signal }), ...(o.transport === undefined ? {} : { transport: o.transport }),
        ...(o.sleep === undefined ? {} : { sleep: o.sleep }), ...(o.random === undefined ? {} : { random: o.random }),
      }), signal);
      return { ...row, client };
    } catch (error) {
      return { ...row, error: message(error) };
    }
  }));
  // Read once every provider has opened or given up, so that retries of a slow one do not age the recorded block.
  await Promise.all(opened.filter((p) => p.client !== undefined).map(async (p) => {
    try { p.head = await p.client.blockNumber(); } catch (error) { p.error = message(error); }
  }));
  const best = opened.reduce((max, p) => (p.head !== undefined && p.head > max ? p.head : max), 0n);
  const maxLag = BigInt(Math.ceil(MAX_LAG_MS / chain.blockTimeMs));
  for (const p of opened) if (p.head !== undefined && best - p.head > maxLag) p.error = 'head is too far behind the other providers';
  evidence.providers = opened.map((p) => ({ ...identity(p), logsOnly: p.logsOnly, status: p.error === undefined ? 'used' : 'excluded', reason: p.error ?? null }));
  const reachable = opened.filter((p) => p.error === undefined);
  if (independent(reachable) < 2) return abandon('fewer than two independent providers were usable');

  const lowest = reachable.reduce((min, p) => (p.head < min ? p.head : min), best);
  const number = lowest - headMargin(chain);
  const tag = quantity(number);
  const readHeader = (rows) => Promise.all(rows.map((p) => attempt(p, (client) => blockAt(client, number))));
  const headers = await readHeader(reachable);
  const header = reconcile(headers);
  if (header.status !== 'agreed') return abandon(why(header, `the recorded block ${number}`));
  evidence.block = { number: header.value.number, hash: header.value.hash, timestamp: header.value.timestamp, agreement: header.agreement };
  const skew = clock() - header.value.timestamp;
  if (skew > MAX_CLOCK_SKEW_SECONDS || skew < -MAX_CLOCK_SKEW_SECONDS) return abandon(`the recorded block is ${skew} seconds away from the clock`);
  // Only a provider that showed the recorded block can say anything about the state at it.
  const providers = reachable.filter((_, i) => headers[i].error === undefined);
  const stateful = providers.filter((p) => p.logsOnly !== true);

  // State first, and each provider at its own speed: some keep the state of an ordinary block for only 128 blocks,
  // which is 32 s on Arbitrum Sepolia.
  const contracts = [['announcer', CANONICAL_ANNOUNCER], ['registry', ERC6538_REGISTRY_ADDRESS]];
  const plan = [
    ...contracts.map(([name, address]) => [name, (client) => codeAt(client, address, tag)]),
    ...tokens.map((token) => [token.address, (client, seen) => readToken(client, token, tag, seen)]),
    ...feeds.map((feed) => [feed.address, (client, seen) => readFeed(client, feed, tag, header.value.timestamp, seen)]),
  ];
  const columns = await Promise.all(stateful.map(async (p) => {
    const column = new Map();
    for (const [key, read] of plan) column.set(key, await attempt(p, read));
    return column;
  }));
  const state = (key) => reconcile(columns.map((column) => column.get(key)));

  evidence.contracts = {};
  for (const [name, address] of contracts) {
    const read = state(name);
    evidence.contracts[name] = { address, expected: expected[name], ...read };
    add(name, read.status !== 'agreed' ? why(read, `the ${name} code`) : read.value === null ? `no contract code at the ${name} address`
      : read.value.codehash !== expected[name] ? `code hash differs from the expected runtime hash of the ${name}` : null, { address, codehash: read.value?.codehash });
  }

  evidence.tokens = [];
  for (const token of tokens) {
    const read = state(token.address);
    evidence.tokens.push({ symbol: token.symbol, address: token.address, status: read.status, agreement: read.agreement, ...read.value });
    const verdicts = read.status === 'agreed' ? tokenVerdicts(token, read.value) : null;
    for (const [key, value] of [['permit', 'erc2612'], ['blacklist', true], ['eip3009', true]]) {
      add(`tokens[${token.symbol}].${key}`, verdicts === null ? why(read, `${token.symbol} ${key} state`) : verdicts[key].length > 0 ? verdicts[key].join('; ') : null, value);
    }
  }

  evidence.feeds = [];
  for (const feed of feeds) {
    const pair = `${feed.base}/${feed.quote}`;
    const read = state(feed.address);
    evidence.feeds.push({ pair, address: feed.address, heartbeatSec: feed.heartbeatSec, status: read.status, agreement: read.agreement, ...read.value });
    add(`feeds[${pair}].acceptance`, read.status !== 'agreed' ? why(read, `the ${pair} feed`) : read.value.problem, true);
  }

  // Finality: the documented depth must be the configured one and must cover what the providers show now.
  evidence.heads = await sampleHeads(stateful);
  const now = summarizeLag(evidence.heads);
  const observed = Math.max(now.maxLag, lag?.maxLag ?? 0);
  evidence.finality = { documented: finality ?? null, now, sampled: lag ?? null };
  // A block is final when head - block + 1 >= depth, so the newest finalized block needs depth >= lag + 1.
  add('finalityDepth', finality === undefined ? 'no official finality source is recorded'
    : finality.depth !== chain.finalityDepth ? `configured depth ${chain.finalityDepth} differs from the documented depth ${finality.depth}`
      : independent(now.providers) < 2 ? 'fewer than two independent providers report a finalized block'
        : lag !== undefined && independent(lag.providers) < 2 ? 'the sampling run has no successful samples from two independent providers'
          : observed + 1 > finality.depth ? `observed finalized lag of ${observed} blocks is not covered by depth ${finality.depth}` : null,
  chain.finalityDepth, { source: finality?.source, retrieved: finality?.retrieved });

  // The announcer may have no logs in the range, and some nodes answer [] for a range that they never searched. The same
  // provider must therefore also return the logs of a busier contract over the same blocks.
  const span = chain.getLogsMaxRange;
  const probes = await Promise.all(providers.map((p) => probeLogs(p, number, spans, { address: logControl.address, topic: keccak256(stringToHex(logControl.event)), span })));
  const logs = providers.map((p, i) => ({ ...identity(p), spans: probes[i].outcomes }));
  const bySpan = spans.map((span) => ({ span, ...reconcile(logs.map((p) => {
    const hit = p.spans.find((s) => s.span === span && s.outcome === 'served');
    return { ...identity(p), ...(hit === undefined ? { error: 'refused' } : { value: { count: hit.count, digest: hit.digest } }) };
  })) }));
  const range = reconcile(probes.map((p) => p.answer));
  evidence.logs = { address: CANONICAL_ANNOUNCER, topic: ANNOUNCEMENT_TOPIC, providers: logs, spans: bySpan, control: { ...logControl, span, ...range } };
  add('getLogsMaxRange', range.status !== 'agreed' ? why(range, `a ${span}-block log query and its control`)
    : range.value.control.count === 0 ? 'the control contract had no logs in the range, so an empty answer proves nothing' : null, span);

  const again = reconcile(await readHeader(providers));
  if (again.status !== 'agreed' || again.value.hash !== header.value.hash) return abandon(`the recorded block ${number} was not confirmed again after the reads`);

  cells.sort((a, b) => order.indexOf(a.path) - order.indexOf(b.path));
  return evidence;
}

/**
 * Reads a deployment back through two independently operated providers and compares it with its manifest, using the
 * same check the app runs before a payment, plus the pinned code hash of the announcer and both deployment transactions,
 * which must be final. The report lists the manifest fields that nothing on chain can confirm.
 *
 * @param o.text Exact text of the manifest file; the report names its SHA-256, which is what the matrix cell records.
 * @param o.providers Provider rows; the first two reachable ones with different operators are used.
 * @throws when fewer than two operators answer, or anything differs from the manifest.
 */
export async function readbackDeployment(o) {
  const manifest = loadDeployment(o.text, o.chain.chainId);
  if (manifest.policy !== undefined) throw new Error('this readback does not check a policy section; remove it from the manifest');
  const pair = [];
  for (const { url, operator } of o.providers.filter((p) => p.logsOnly !== true)) {
    if (pair.length === 2 || (pair.length === 1 && independent([...pair, { host: hostOf(url), operator }]) < 2)) continue;
    try {
      pair.push({ host: hostOf(url), operator, client: await createClient(o.chain, url, {
        ...LIMITS, transport: o.transport, ...(o.sleep === undefined ? {} : { sleep: o.sleep }), ...(o.random === undefined ? {} : { random: o.random }),
      }) });
    } catch { /* the next provider may answer */ }
  }
  if (pair.length < 2) throw new Error('fewer than two independent providers were usable');
  const agree = async (what, read) => {
    const result = reconcile(await Promise.all(pair.map((p) => attempt(p, read))));
    if (result.status !== 'agreed') throw new Error(why(result, what));
    return result.value;
  };

  const heads = await Promise.all(pair.map((p) => p.client.blockNumber()));
  const number = heads.reduce((min, head) => (head < min ? head : min)) - headMargin(o.chain);
  const block = await agree('the recorded block', (client) => blockAt(client, number));
  const tag = quantity(number);
  // First of all, because the recorded block may be older than a deployment that is only seconds old.
  const finalized = await Promise.all(pair.map((p) => taggedBlock(p.client, 'finalized')));
  const settled = finalized.reduce((min, n) => (n < min ? n : min));
  const deployTx = {};
  for (const name of ['router', 'sweepRelayer']) {
    const hash = manifest.deployTx[name];
    // Only these fields: providers add their own ones to a receipt.
    const receipt = await agree(`the ${name} deployment transaction`, async (client) => {
      const r = await client.request('eth_getTransactionReceipt', [hash]);
      return { status: r?.status, contractAddress: r?.contractAddress?.toLowerCase?.(), blockNumber: r?.blockNumber, blockHash: r?.blockHash };
    });
    if (receipt.status !== '0x1' || receipt.contractAddress !== manifest[name].toLowerCase() || !/^0x[0-9a-f]+$/.test(receipt.blockNumber)) {
      throw new Error(`the ${name} deployment transaction did not create the ${name} of the manifest`);
    }
    if (BigInt(receipt.blockNumber) > settled) throw new Error(`not final yet: ${name} was mined in block ${BigInt(receipt.blockNumber)}, finalized up to ${settled}; run this again later`);
    deployTx[name] = { hash, blockNumber: BigInt(receipt.blockNumber) };
  }

  // verifyDeployment reads `latest`; the report must name the block that its values come from.
  const [first, second] = pair.map(({ client }) => ({
    chainId: client.chainId, request: (method, params, abort) => client.request(method, params.map((v) => (v === 'latest' ? tag : v)), abort),
  }));
  const verified = await verifyDeployment(manifest, first, { secondary: second, requireSecondary: true });
  const announcer = await agree('the announcer code', (client) => codeAt(client, verified.announcer, tag));
  if (announcer?.codehash !== o.expected.announcer) throw new Error('announcer code hash differs from the expected runtime hash');

  const again = await agree('the recorded block', (client) => blockAt(client, number));
  if (again.hash !== block.hash) throw new Error(`the recorded block ${number} was replaced during the readback; run this again`);
  return {
    chainId: verified.chainId, manifestSha256: sha256(stringToHex(o.text)).slice(2), router: verified.router, sweepRelayer: verified.sweepRelayer,
    feeRecipient: verified.feeRecipient, announcer: verified.announcer, announcerCodehash: o.expected.announcer, feeBps: Number(verified.feeBps),
    bytecodeHashes: { ...manifest.bytecodeHashes }, deployTx, block: { number: block.number, hash: block.hash, timestamp: block.timestamp },
    notChecked: ['commit', 'date', 'signature', 'solcVersion'], providers: pair.map(identity),
  };
}

const COLLECTED = /^(?:finalityDepth|getLogsMaxRange|announcer|registry|tokens\[[^\]]+\]\.(?:permit|blacklist|eip3009)|feeds\[[^\]]+\]\.acceptance)$/;

/**
 * Returns a copy of the matrix with the collected cells written in. Cells without evidence (deployment, addresses,
 * sourced decimals) are never touched. An unverified result states today's reason; it keeps the matrix value, except
 * that an open depth or log range takes the configured number, which the matrix must always match.
 *
 * @param source HTTPS permalink of the committed evidence file.
 */
export function applyCells(matrix, evidence, source) {
  if (evidence?.schemaVersion !== 1) throw new Error('evidence must have schemaVersion 1');
  const next = structuredClone(matrix);
  for (const collected of evidence.chains) {
    const chain = next.chains.find((c) => c.chainId === collected.chainId);
    if (chain === undefined) throw new Error(`matrix has no chain ${collected.chainId}`);
    if (chain.enabled !== true) throw new Error(`chain ${collected.chainId} is not enabled; collected evidence covers enabled testnets only`);
    for (const cell of collected.cells) {
      const prefix = `chains[${collected.chainId}].`;
      const suffix = cell.path.slice(prefix.length);
      if (!cell.path.startsWith(prefix) || !COLLECTED.test(suffix)) throw new Error(`${cell.path} is not a cell that collected evidence may write`);
      const nested = /^(tokens|feeds)\[([^\]]+)\]\.(\w+)$/.exec(suffix);
      const row = nested === null ? chain : chain[nested[1]].find((r) => (nested[1] === 'tokens' ? r.symbol : `${r.base}/${r.quote}`) === nested[2]);
      const key = nested === null ? suffix : nested[3];
      if (row?.[key] === undefined) throw new Error(`matrix has no cell ${cell.path}`);
      const open = { ...row[key], status: 'unverified', source: null, retrieved: null, reason: cell.reason };
      if (key === 'acceptance') open.value = null;
      if (key === 'finalityDepth' || key === 'getLogsMaxRange') open.value = cell.value;
      row[key] = cell.status !== 'verified' ? open : {
        status: 'verified', value: key === 'acceptance' ? source : cell.value,
        // A finality cell cites the network's documentation; every other cell cites the evidence file.
        source: (key === 'finalityDepth' ? cell.source : undefined) ?? source, retrieved: (key === 'finalityDepth' ? cell.retrieved : undefined) ?? evidence.retrieved, reason: null,
      };
    }
  }
  return next;
}
