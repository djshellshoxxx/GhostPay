import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChainAdapterError } from './errors.js';
import { SEPOLIA } from './fixtures.testutil.js';
import {
  RpcHttpError, createClient, createReconciledClient, fetchTransport, parseQuantity, requestWithFallbackCheck, validateRpcUrl, withSignal, type RpcTransport,
} from './rpc.js';
import { FakeRpcError, fakeTransport, noSleep } from './rpc.testutil.js';

const URL_OK = 'https://rpc.example.test/v1';
const node = (chainHex = '0xaa36a7') => fakeTransport((m) => (m === 'eth_chainId' ? chainHex : m === 'eth_blockNumber' ? '0x10' : null));
const opts = { sleep: noSleep, random: () => 0.5 } as const;

describe('validateRpcUrl', () => {
  it('accepts https', () => {
    expect(validateRpcUrl(URL_OK)).toBe(URL_OK);
  });
  it.each([
    'http://rpc.example.test',
    'ws://rpc.example.test',
    'wss://rpc.example.test/ws',
    'ftp://rpc.example.test',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://user:pw@rpc.example.test',
    'https://user@rpc.example.test',
    'https://:pw@rpc.example.test',
    'https://rpc.example.test/#frag',
    'not a url',
    '',
    'http://localhost:8545',
  ])('rejects %s', (u) => {
    expect(() => validateRpcUrl(u)).toThrow(/RPC_URL_REJECTED/);
  });
  it('allows loopback http only with the explicit flag', () => {
    for (const h of ['http://localhost:8545', 'http://127.0.0.1:8545', 'http://[::1]:8545']) {
      expect(() => validateRpcUrl(h, { allowInsecureLocalhost: true })).not.toThrow();
    }
    // No transport speaks WebSocket, so loopback ws is refused even with the flag.
    expect(() => validateRpcUrl('ws://localhost:8546', { allowInsecureLocalhost: true })).toThrow(/RPC_URL_REJECTED/);
    expect(() => validateRpcUrl('http://rpc.example.test', { allowInsecureLocalhost: true })).toThrow(/RPC_URL_REJECTED/);
    expect(() => validateRpcUrl('http://localhost.evil.test', { allowInsecureLocalhost: true })).toThrow(/RPC_URL_REJECTED/);
  });
  it('error messages never echo the URL or credentials', () => {
    try {
      validateRpcUrl('https://alice:secret@rpc.example.test');
    } catch (e) {
      expect((e as Error).message).not.toMatch(/alice|secret|example/);
    }
  });
  it('accepts canonical v3 .onion http URLs only with allowOnionHttp and enforces v3 checksum', () => {
    const v3 = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';
    // Plain http .onion rejected without opt-in
    expect(() => validateRpcUrl(`http://${v3}/rpc`)).toThrow(/RPC_URL_REJECTED/);
    // Accepted with allowOnionHttp: true
    expect(validateRpcUrl(`http://${v3}/rpc`, { allowOnionHttp: true })).toBe(`http://${v3}/rpc`);
    expect(validateRpcUrl(`http://${v3}:8545/rpc`, { allowOnionHttp: true })).toBe(`http://${v3}:8545/rpc`);
    expect(validateRpcUrl(`https://${v3}/rpc`, { allowOnionHttp: true })).toBe(`https://${v3}/rpc`);
    expect(validateRpcUrl(`https://${v3}/rpc`)).toBe(`https://${v3}/rpc`);
    // No transport speaks WebSocket: ws/wss stay refused even for a valid onion with the opt-in
    expect(() => validateRpcUrl(`ws://${v3}/ws`, { allowOnionHttp: true })).toThrow(/RPC_URL_REJECTED/);
    expect(() => validateRpcUrl(`wss://${v3}/ws`, { allowOnionHttp: true })).toThrow(/RPC_URL_REJECTED/);
    // allowInsecureLocalhost does not open http .onion
    expect(() => validateRpcUrl(`http://${v3}/rpc`, { allowInsecureLocalhost: true })).toThrow(/RPC_URL_REJECTED/);
    // Still rejects clearnet http even with allowOnionHttp
    expect(() => validateRpcUrl('http://rpc.example.test/rpc', { allowOnionHttp: true })).toThrow(/RPC_URL_REJECTED/);
    // Rejects v2 (16-char), bad checksum, uppercase, percent-encoded, subdomains, credentials, fragments
    const badCheck = `${v3.slice(0, 55)}${v3[55] === 'a' ? 'b' : 'a'}.onion`;
    for (const bad of [
      'http://propub3r6espa33w.onion/rpc',
      'https://propub3r6espa33w.onion/rpc',
      `http://${badCheck}/rpc`,
      `https://${badCheck}/rpc`,
      `http://${v3.toUpperCase()}/rpc`,
      `https://${v3.toUpperCase()}/rpc`,
      `http://%64uckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion/rpc`,
      `http://sub.${v3}/rpc`,
      `https://${v3}./rpc`,
      'https://propub3r6espa33w.onion./rpc',
      `http://user:pw@${v3}/rpc`,
      `http://${v3}/rpc#frag`,
    ]) {
      try {
        validateRpcUrl(bad, { allowOnionHttp: true });
        throw new Error(`expected rejection for ${bad}`);
      } catch (e) {
        expect(e).toBeInstanceOf(ChainAdapterError);
        expect((e as Error).message).toContain('RPC_URL_REJECTED');
        expect((e as Error).message).not.toMatch(/duckduckgo|propub3r|user|pw|\.onion/i);
      }
    }
  });
});

describe('parseQuantity', () => {
  it('accepts canonical quantities only', () => {
    expect(parseQuantity('0x0')).toBe(0n);
    expect(parseQuantity('0xaa36a7')).toBe(11155111n);
    for (const bad of ['0x', '0x01', '0xAA', '10', 5, null, undefined, '0x' + 'f'.repeat(65)]) expect(() => parseQuantity(bad)).toThrow(ChainAdapterError);
  });
});

describe('createClient', () => {
  it('verifies eth_chainId', async () => {
    const c = await createClient(SEPOLIA, URL_OK, { transport: node(), ...opts });
    expect(c.chainId).toBe(11155111);
    expect(await c.blockNumber()).toBe(16n);
  });
  it('rejects a wrong chain id (fail closed)', async () => {
    await expect(createClient(SEPOLIA, URL_OK, { transport: node('0x1'), ...opts })).rejects.toThrow(/CHAIN_MISMATCH/);
  });
  it('rejects a malformed chain id', async () => {
    await expect(createClient(SEPOLIA, URL_OK, { transport: node('11155111'), ...opts })).rejects.toThrow(/malformed quantity/);
  });
  it('rejects bad URLs before any request', async () => {
    const calls: { method: string; params: unknown[] }[] = [];
    await expect(createClient(SEPOLIA, 'http://x.test', { transport: fakeTransport(() => '0x1', calls), ...opts })).rejects.toThrow(/RPC_URL_REJECTED/);
    expect(calls).toHaveLength(0);
  });
  it('retries transient failures with jittered back-off, then succeeds', async () => {
    let n = 0;
    const sleeps: number[] = [];
    const t: RpcTransport = {
      send: (u, b, i) => {
        n++;
        if (n < 3) return Promise.reject(new RpcHttpError(503));
        return node().send(u, b, i);
      },
    };
    const c = await createClient(SEPOLIA, URL_OK, { transport: t, retries: 2, baseDelayMs: 100, random: () => 0.5, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); } });
    expect(c.chainId).toBe(11155111);
    expect(n).toBe(3);
    expect(sleeps).toEqual([50, 100]);
  });
  it.each([
    ['eth_sendRawTransaction', new Error('connection dropped')],
    ['eth_sendRawTransaction', new ChainAdapterError('RPC_FAILURE', 'transport error or timeout')],
    ['eth_sendRawTransaction', new RpcHttpError(503)],
    ['eth_sendRawTransaction', new FakeRpcError(-32005)],
    ['eth_sendTransaction', new RpcHttpError(429)],
    ['personal_sendTransaction', new FakeRpcError(-32097)],
    ['wallet_sendCalls', new Error('connection dropped')],
  ] as const)('never retries %s after %s and keeps the next read guarded', async (method, failure) => {
    const calls: string[] = [];
    const sleep = vi.fn(noSleep);
    const transport = fakeTransport((m) => {
      calls.push(m);
      if (m === 'eth_chainId') return '0xaa36a7';
      if (m === 'eth_blockNumber') return '0x10';
      throw failure;
    });
    const client = await createClient(SEPOLIA, URL_OK, { transport, sleep, retries: 5, chainRecheckMs: 0 });
    await expect(client.request(method, [])).rejects.toMatchObject({ code: 'RPC_FAILURE' });
    expect(sleep).not.toHaveBeenCalled();
    expect(calls).toEqual(['eth_chainId', method]);
    expect(await client.blockNumber()).toBe(16n);
    expect(calls.slice(2)).toEqual(failure instanceof FakeRpcError ? ['eth_blockNumber'] : ['eth_chainId', 'eth_blockNumber']);
  });
  it('bounds retries', async () => {
    let n = 0;
    const t: RpcTransport = { send: () => { n++; return Promise.reject(new RpcHttpError(500)); } };
    await expect(createClient(SEPOLIA, URL_OK, { transport: t, retries: 2, ...opts })).rejects.toThrow(/http status 500/);
    expect(n).toBe(3);
    n = 0;
    await expect(createClient(SEPOLIA, URL_OK, { transport: t, retries: 99, ...opts })).rejects.toThrow(ChainAdapterError);
    expect(n).toBe(6); // clamped to 5 retries
    n = 0;
    // Runaway guard: after 50 sends the transport answers 400 (not retried), so an unbounded loop fails the assertion below
    // instead of hanging the suite.
    const capped: RpcTransport = { send: () => { n++; return Promise.reject(new RpcHttpError(n > 50 ? 400 : 500)); } };
    await expect(createClient(SEPOLIA, URL_OK, { transport: capped, retries: Number.NaN, ...opts })).rejects.toThrow(ChainAdapterError);
    expect(n).toBe(1); // NaN must not mean "retry forever"
    n = 0;
    await expect(createClient(SEPOLIA, URL_OK, { transport: t, retries: -3, ...opts })).rejects.toThrow(ChainAdapterError);
    expect(n).toBe(1);
  });
  it('does not retry 4xx or malformed responses', async () => {
    let n = 0;
    const t: RpcTransport = { send: () => { n++; return Promise.reject(new RpcHttpError(400)); } };
    await expect(createClient(SEPOLIA, URL_OK, { transport: t, ...opts })).rejects.toThrow(/400/);
    expect(n).toBe(1);
    n = 0;
    const t2: RpcTransport = { send: () => { n++; return Promise.resolve('not json'); } };
    await expect(createClient(SEPOLIA, URL_OK, { transport: t2, ...opts })).rejects.toThrow(/not JSON/);
    expect(n).toBe(1);
  });
  it('retries JSON-RPC rate limits but not other JSON-RPC errors', async () => {
    let n = 0;
    const limited = fakeTransport((m) => { if (m === 'eth_chainId') { n++; throw new FakeRpcError(-32005); } return null; });
    await expect(createClient(SEPOLIA, URL_OK, { transport: limited, retries: 1, ...opts })).rejects.toThrow(/json-rpc error -32005/);
    expect(n).toBe(2);
    n = 0;
    const other = fakeTransport(() => { n++; throw new FakeRpcError(-32000); });
    await expect(createClient(SEPOLIA, URL_OK, { transport: other, ...opts })).rejects.toThrow(/-32000/);
    expect(n).toBe(1);
  });
  it('unknown thrown values from a custom transport are wrapped and retried', async () => {
    let n = 0;
    const t: RpcTransport = { // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    send: () => { n++; return Promise.reject('weird'); } };
    await expect(createClient(SEPOLIA, URL_OK, { transport: t, retries: 1, ...opts })).rejects.toThrow(/transport failure/);
    expect(n).toBe(2);
  });
  it('caps response size (string defence in depth) and passes the cap to the transport', async () => {
    let seen = 0;
    const t: RpcTransport = { send: (_u, _b, i) => { seen = i.maxBytes; return Promise.resolve('x'.repeat(2000)); } };
    await expect(createClient(SEPOLIA, URL_OK, { transport: t, maxResponseBytes: 1000, ...opts })).rejects.toThrow(/RESPONSE_TOO_LARGE/);
    expect(seen).toBe(1000);
  });
  it.each([
    ['batch array', '[{"jsonrpc":"2.0","id":1,"result":"0xaa36a7"}]', /not an object/],
    ['wrong id', '{"jsonrpc":"2.0","id":999,"result":"0xaa36a7"}', /envelope/],
    ['wrong version', '{"jsonrpc":"1.0","id":1,"result":"0xaa36a7"}', /envelope/],
    ['no result', '{"jsonrpc":"2.0","id":1}', /missing result/],
    ['null json', 'null', /not an object/],
    ['error without code', '{"jsonrpc":"2.0","id":1,"error":"x"}', /json-rpc error 0/],
  ])('rejects %s', async (_n, raw, re) => {
    const t: RpcTransport = { send: () => Promise.resolve(raw) };
    await expect(createClient(SEPOLIA, URL_OK, { transport: t, ...opts })).rejects.toThrow(re);
  });

  describe('typed helpers', () => {
    const hash = (c: string): string => `0x${c.repeat(64)}`;
    const mk = (blk: unknown, logs: unknown = []) =>
      createClient(SEPOLIA, URL_OK, {
        transport: fakeTransport((m) => (m === 'eth_chainId' ? '0xaa36a7' : m === 'eth_getBlockByNumber' ? blk : m === 'eth_getLogs' ? logs : null)),
        ...opts,
      });
    it('getBlock validates hashes and number', async () => {
      const ok = await mk({ number: '0x5', hash: hash('a'), parentHash: hash('b'), timestamp: '0x65' });
      expect(await ok.getBlock(5n)).toEqual({ number: 5n, hash: hash('a'), parentHash: hash('b'), timestamp: 101n });
      expect(await (await mk(null)).getBlock(5n)).toBeNull();
      await expect((await mk({ number: '0x6', hash: hash('a'), parentHash: hash('b') })).getBlock(5n)).rejects.toThrow(/mismatch/);
      await expect((await mk({ number: '0x5', hash: '0x12', parentHash: hash('b') })).getBlock(5n)).rejects.toThrow(/block hash/);
      await expect((await mk({ number: '0x5', hash: hash('a'), parentHash: 7 })).getBlock(5n)).rejects.toThrow(/block hash/);
      await expect((await mk({ number: '0x5', hash: hash('a'), parentHash: hash('b'), timestamp: '0x01' })).getBlock(5n)).rejects.toThrow(/malformed quantity/);
      await expect((await mk('str')).getBlock(5n)).rejects.toThrow(/malformed block/);
      await expect((await mk([])).getBlock(5n)).rejects.toThrow(/malformed block/);
    });
    it('getLogs requires an array', async () => {
      const f = { address: '0x0000000000000000000000000000000000000a11' as const, topics: [null], fromBlock: 1n, toBlock: 2n };
      expect(await (await mk(null, [])).getLogs(f)).toEqual([]);
      await expect((await mk(null, { a: 1 })).getLogs(f)).rejects.toThrow(/not an array/);
    });
  });
});

describe('L2-F1: a node-reported revert is a sanitized flag on the error', () => {
  /** A node that answers every call except eth_chainId with the given JSON-RPC error object. */
  const failing = async (error: unknown, calls: string[] = []) =>
    createClient(SEPOLIA, URL_OK, {
      transport: fakeTransport((m, _p, id) => {
        calls.push(m);
        return m === 'eth_chainId' ? '0xaa36a7' : `RAW:${JSON.stringify({ jsonrpc: '2.0', id, error })}`;
      }),
      ...opts,
    });
  const callError = async (error: unknown, calls: string[] = []): Promise<ChainAdapterError> => {
    const c = await failing(error, calls);
    const e: unknown = await c.request('eth_call', [{ to: '0x0000000000000000000000000000000000000001', data: '0x' }, 'latest']).then(
      () => undefined,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(ChainAdapterError);
    return e as ChainAdapterError;
  };

  it.each([
    ['code 3 with revert data (geth, erigon, anvil)', { code: 3, message: 'execution reverted: ERC20: transfer amount exceeds balance', data: '0x08c379a000' }],
    ['code 3 without a message', { code: 3 }],
    ['-32000 without revert data (geth)', { code: -32000, message: 'execution reverted' }],
    ['-32000 (besu)', { code: -32000, message: 'Execution reverted', data: '0x' }],
    ['-32015 with the revert in data (nethermind, openethereum)', { code: -32015, message: 'VM execution error.', data: 'Reverted 0x08c379a0' }],
    // B-R2: the dry run carries the signed gas limit, so running out of it or an invalid opcode is a failed execution too.
    ['-32000 out of gas (geth: the signed gas limit is too low)', { code: -32000, message: 'out of gas' }],
    ['-32000 invalid opcode (geth)', { code: -32000, message: 'invalid opcode: INVALID' }],
    ['-32015 with out of gas in data (nethermind)', { code: -32015, message: 'VM execution error.', data: 'out of gas' }],
    // B-R8: reth and op-reth answer a halted call with -32003, and Nethermind names a bad opcode "invalid instruction".
    ['-32003 out of gas (reth, op-reth)', { code: -32003, message: 'out of gas: gas required exceeds: 21000' }],
    ['-32003 out of gas during memory expansion (reth)', { code: -32003, message: 'out of gas: gas exhausted during memory expansion: 21000' }],
    ['-32003 another EVM halt (reth, op-reth)', { code: -32003, message: 'EVM error: InvalidFEOpcode' }],
    ['-32015 with invalid instruction in data (nethermind)', { code: -32015, message: 'VM execution error.', data: 'invalid instruction' }],
  ])('flags %s and keeps none of the node text', async (_n, error) => {
    const calls: string[] = [];
    const e = await callError(error, calls);
    expect(e.reverted).toBe(true);
    expect(e.code).toBe('RPC_FAILURE');
    expect(e.message).toBe(`RPC_FAILURE: json-rpc error ${String(error.code)}`);
    expect(e.message).not.toMatch(/revert|ERC20|VM|0x08c3|gas|opcode|instruction/i);
    expect(calls.filter((m) => m === 'eth_call')).toHaveLength(1); // a revert is an answer, never retried
  });

  it.each([
    [{ code: -32000, message: 'execution reverted' }, true],
    [{ code: 3, message: 'execution reverted', data: '0x' }, true],
    [{ code: -32015, message: 'VM execution error.', data: 'Reverted 0x' }, true],
    [{ code: -32000, message: 'out of gas' }, false],
    [{ code: 3, message: 'invalid opcode' }, false],
    [{ code: -32003, message: 'EVM error: InvalidFEOpcode' }, false],
    [{ code: 3 }, false],
    [{ code: -32603, message: 'internal error: reverted' }, false],
  ])('distinguishes a plain revert from other execution failures: %j', async (error, plain) => {
    const e = await callError(error);
    expect(e.executionReverted).toBe(plain);
    expect(e.message).toBe(`RPC_FAILURE: json-rpc error ${String(error.code)}`);
  });

  // Ported from PR 39 (8daa03c, B2R), whose `halted` flag is the inverse of `executionReverted` for a failed execution.
  // Its row "code 3 without a message" (halted: false) is not ported: here that is no positively identified revert,
  // so `executionReverted` stays false (asserted above) and the operator fee read fails closed.
  it.each([
    ['code 3 with revert data', { code: 3, message: 'execution reverted: x', data: '0x08c379a000' }, false],
    ['-32000 execution reverted (geth)', { code: -32000, message: 'execution reverted' }, false],
    ['-32015 with the revert in data (nethermind)', { code: -32015, message: 'VM execution error.', data: 'Reverted 0x08c379a0' }, false],
    ['-32000 out of gas (geth)', { code: -32000, message: 'out of gas' }, true],
    ['-32000 invalid opcode (geth)', { code: -32000, message: 'invalid opcode: INVALID' }, true],
    ['-32003 out of gas (reth, op-reth)', { code: -32003, message: 'out of gas: gas required exceeds: 21000' }, true],
    ['-32003 another EVM halt (reth)', { code: -32003, message: 'EVM error: InvalidFEOpcode' }, true],
    ['-32015 with invalid instruction in data (nethermind)', { code: -32015, message: 'VM execution error.', data: 'invalid instruction' }, true],
  ] as const)('B2R: %s is a failed execution; only a plain revert is executionReverted', async (_n, error, halted) => {
    const e = await callError(error);
    expect(e.reverted).toBe(true);
    expect(e.executionReverted).toBe(!halted);
  });

  it.each([
    ['-32000 without a revert message', { code: -32000, message: 'insufficient funds for gas * price + value' }],
    ['-32015 without an execution failure text', { code: -32015, message: 'Transaction execution error.', data: 'NotEnoughCash' }],
    // B-R8: reth's -32003 also rejects calls before any execution; only an out-of-gas or EVM-halt text is a failure.
    ['-32003 insufficient funds (reth, op-reth)', { code: -32003, message: 'insufficient funds for gas * price + value: have 0 want 21000' }],
    ['-32003 without an execution failure text', { code: -32003, message: 'transaction rejected' }],
    ['another code that mentions running out of gas', { code: -32603, message: 'internal error: out of gas' }],
    ['another code that mentions a revert', { code: -32603, message: 'internal error: reverted' }],
    ['-32601 method not found', { code: -32601, message: 'the method eth_call does not exist' }],
    ['a non-object error', 'execution reverted'],
    ['a non-string message', { code: -32000, message: { text: 'execution reverted' } }],
  ])('does not flag %s', async (_n, error) => {
    const e = await callError(error);
    expect(e.reverted).toBe(false);
    expect(e.executionReverted).toBe(false);
  });

  it('transport, HTTP and shape failures are never a revert', async () => {
    expect(new ChainAdapterError('RPC_FAILURE', 'x').reverted).toBe(false);
    expect(new ChainAdapterError('RPC_FAILURE', 'x').executionReverted).toBe(false);
    const t: RpcTransport = { send: () => Promise.reject(new RpcHttpError(400)) };
    const e: unknown = await createClient(SEPOLIA, URL_OK, { transport: t, ...opts }).then(() => undefined, (x: unknown) => x);
    expect(e).toMatchObject({ code: 'RPC_FAILURE', reverted: false });
  });
});

describe('requestWithFallbackCheck', () => {
  it('refuses a second view of the primary before either read', async () => {
    const transport = fakeTransport(() => '0xaa36a7');
    const client = await createClient(SEPOLIA, URL_OK, { transport, ...opts });
    const send = vi.spyOn(transport, 'send');
    const view = withSignal(client, new AbortController().signal);
    await expect(requestWithFallbackCheck(client, view, 'eth_blockNumber', [])).rejects.toMatchObject({ code: 'RPC_FAILURE' });
    expect(() => createReconciledClient(client, view)).toThrow(/independent/);
    expect(send).not.toHaveBeenCalled();
  });

  it('returns the agreed result and detects disagreement / chain mismatch', async () => {
    const mkc = (v: unknown, chain = '0xaa36a7') =>
      createClient(SEPOLIA, URL_OK, { transport: fakeTransport((m) => (m === 'eth_chainId' ? chain : v)), ...opts });
    const a = await mkc({ x: 1, y: [1, 2] });
    const b = await mkc({ y: [1, 2], x: 1 });
    expect(await requestWithFallbackCheck(a, b, 'eth_foo', [])).toEqual({ x: 1, y: [1, 2] });
    const c = await mkc({ x: 2, y: [1, 2] });
    await expect(requestWithFallbackCheck(a, c, 'eth_foo', [])).rejects.toThrow(/disagree/);
    const d = await mkc('str');
    const e = await mkc('str');
    expect(await requestWithFallbackCheck(d, e, 'eth_foo', [])).toBe('str');
    await expect(requestWithFallbackCheck(a, { ...b, chainId: 1 }, 'eth_foo', [])).rejects.toThrow(/CHAIN_MISMATCH/);
  });
});

describe('fetchTransport (global fetch stubbed, no network)', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const stream = (chunks: string[]): ReadableStream<Uint8Array> =>
    new ReadableStream({ start(c) { for (const s of chunks) c.enqueue(new TextEncoder().encode(s)); c.close(); } });
  const init = { timeoutMs: 1000, maxBytes: 100 };

  it('reads a small body', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(stream(['{"a"', ':1}']), { status: 200 }))));
    expect(await fetchTransport.send(URL_OK, '{}', init)).toBe('{"a":1}');
  });
  it('sends no credentials or referrer and bypasses the HTTP cache', async () => {
    const f = vi.fn((...args: [string, RequestInit?]) => { void args; return Promise.resolve(new Response(stream(['{}']), { status: 200 })); });
    vi.stubGlobal('fetch', f);
    await fetchTransport.send(URL_OK, '{}', init);
    const sent = f.mock.calls[0]?.[1];
    expect(sent).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', redirect: 'error', method: 'POST' });
  });
  it('enforces the streamed size cap', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(stream(['x'.repeat(60), 'x'.repeat(60)]), { status: 200 }))));
    await expect(fetchTransport.send(URL_OK, '{}', init)).rejects.toThrow(/RESPONSE_TOO_LARGE/);
  });
  it('maps HTTP errors, null bodies, network errors and non-http URLs', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('no', { status: 429 }))));
    await expect(fetchTransport.send(URL_OK, '{}', init)).rejects.toMatchObject({ status: 429, retryable: true });
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('no', { status: 404 }))));
    await expect(fetchTransport.send(URL_OK, '{}', init)).rejects.toMatchObject({ status: 404, retryable: false });
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, status: 200, body: null })));
    await expect(fetchTransport.send(URL_OK, '{}', init)).rejects.toThrow(/empty body/);
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('ECONNRESET https://secret@x'))));
    await expect(fetchTransport.send(URL_OK, '{}', init)).rejects.toThrow(/transport error or timeout$/);
    await expect(fetchTransport.send('wss://x.test', '{}', init)).rejects.toThrow(/needs http/);
  });
  it('times out by aborting', async () => {
    vi.stubGlobal('fetch', vi.fn((_u: string, i: RequestInit) => new Promise((_r, rej) => { i.signal?.addEventListener('abort', () => { rej(new Error('aborted')); }); })));
    await expect(fetchTransport.send(URL_OK, '{}', { timeoutMs: 10, maxBytes: 10 })).rejects.toThrow(/timeout/);
  });
});

describe('chain id re-verification (S3-14)', () => {
  const mk = (state: { chain: string; calls: string[] }, extra = {}) =>
    createClient(SEPOLIA, URL_OK, {
      sleep: noSleep,
      random: () => 0,
      retries: 0,
      transport: fakeTransport((m) => {
        state.calls.push(m);
        if (m === 'eth_chainId') return state.chain;
        if (m === 'eth_blockNumber') return '0x10';
        if (m === 'eth_boom') throw new FakeRpcError(-32000);
        return null;
      }),
      ...extra,
    });

  it('re-checks eth_chainId once the interval has elapsed and catches a bait-and-switch', async () => {
    const state = { chain: '0xaa36a7', calls: [] as string[] };
    let t = 0;
    const c = await mk(state, { chainRecheckMs: 1000, now: () => t });
    state.calls.length = 0;
    t = 500;
    await c.blockNumber();
    expect(state.calls).toEqual(['eth_blockNumber']);
    t = 1500;
    await c.blockNumber();
    expect(state.calls).toEqual(['eth_blockNumber', 'eth_chainId', 'eth_blockNumber']);
    state.chain = '0x1'; // the endpoint now serves another chain
    t = 3000;
    await expect(c.blockNumber()).rejects.toThrow(/CHAIN_MISMATCH/);
    await expect(c.request('eth_getCode', ['0x0', 'latest'])).rejects.toThrow(/CHAIN_MISMATCH/);
  });
  it('re-checks after a transport failure (reconnect) but not after a JSON-RPC error object', async () => {
    const state = { chain: '0xaa36a7', calls: [] as string[] };
    let fail = false;
    const base = fakeTransport((m) => {
      state.calls.push(m);
      if (m === 'eth_chainId') return state.chain;
      return '0x10';
    });
    const t: RpcTransport = { send: (u, b, i) => (fail ? Promise.reject(new RpcHttpError(502)) : base.send(u, b, i)) };
    const c = await createClient(SEPOLIA, URL_OK, { transport: t, ...opts, retries: 0, chainRecheckMs: 0 });
    fail = true;
    await expect(c.blockNumber()).rejects.toThrow(/http status 502/);
    fail = false;
    state.calls.length = 0;
    await c.blockNumber();
    expect(state.calls).toEqual(['eth_chainId', 'eth_blockNumber']);
    state.calls.length = 0;
    await c.blockNumber();
    expect(state.calls).toEqual(['eth_blockNumber']); // flag cleared again

    const s2 = { chain: '0xaa36a7', calls: [] as string[] };
    const c2 = await mk(s2, { chainRecheckMs: 0 });
    await expect(c2.request('eth_boom', [])).rejects.toThrow(/json-rpc error/);
    s2.calls.length = 0;
    await c2.blockNumber();
    expect(s2.calls).toEqual(['eth_blockNumber']);
  });
});

describe('createReconciledClient', () => {
  const mkNode = (answers: Record<string, unknown>) =>
    createClient(SEPOLIA, URL_OK, {
      sleep: noSleep,
      retries: 0,
      transport: fakeTransport((m) => (m === 'eth_chainId' ? '0xaa36a7' : (answers[m] ?? null))),
    });
  it('passes identical reads through and sends non-reconciled methods to the primary only', async () => {
    const a = await mkNode({ eth_getCode: '0x6001', eth_blockNumber: '0x10' });
    const b = await mkNode({ eth_getCode: '0x6001', eth_blockNumber: '0x99' });
    const r = createReconciledClient(a, b, { sleep: noSleep });
    expect(await r.request('eth_getCode', ['0x0', 'latest'])).toBe('0x6001');
    expect(await r.blockNumber()).toBe(16n);
    expect(r.chainId).toBe(11155111);
  });
  it('sends a transaction to the primary once and refuses to cross-check it as a read', async () => {
    const method = 'eth_sendRawTransaction';
    const first = vi.fn(() => Promise.resolve('hash'));
    const second = vi.fn(() => Promise.resolve('hash'));
    const a = { ...await mkNode({}), request: first };
    const b = { ...await mkNode({}), request: second };
    expect(await createReconciledClient(a, b).request(method, [])).toBe('hash');
    await expect(requestWithFallbackCheck(a, b, method, [])).rejects.toMatchObject({ code: 'RPC_FAILURE' });
    await expect(createReconciledClient(a, b, { methods: [method] }).request(method, [])).rejects.toMatchObject({ code: 'RPC_FAILURE' });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
  });
  it('fails closed when the providers disagree, after one re-try', async () => {
    const a = await mkNode({ eth_getCode: '0x6001' });
    let n = 0;
    const b: typeof a = { ...(await mkNode({})), request: (m) => (m === 'eth_getCode' ? Promise.resolve(++n === 1 ? '0x6002' : '0x6003') : Promise.resolve(null)) };
    const slept: number[] = [];
    const r = createReconciledClient(a, b, { sleep: (ms) => { slept.push(ms); return Promise.resolve(); }, retryDelayMs: 7 });
    await expect(r.request('eth_getCode', ['0x0', 'latest'])).rejects.toThrow(/providers disagree/);
    expect(slept).toEqual([7]);
  });
  it('tolerates a one-block tip race (agrees on the re-try)', async () => {
    const a = await mkNode({ eth_getCode: '0x6001' });
    let n = 0;
    const b: typeof a = { ...(await mkNode({})), request: () => Promise.resolve(++n === 1 ? '0x' : '0x6001') };
    const r = createReconciledClient(a, b, { sleep: noSleep });
    expect(await r.request('eth_getCode', ['0x0', 'latest'])).toBe('0x6001');
  });
  it('does not retry other failures and rejects clients on different chains', async () => {
    const a = await mkNode({});
    const b: typeof a = { ...(await mkNode({})), request: () => Promise.reject(new Error('down')) };
    const r = createReconciledClient(a, b, { sleep: noSleep });
    await expect(r.request('eth_getCode', [])).rejects.toThrow('down');
    expect(() => createReconciledClient(a, { ...a, chainId: 1 })).toThrow(/CHAIN_MISMATCH/);
  });
  it('honours a custom method list', async () => {
    const a = await mkNode({ eth_gasPrice: '0x1' });
    const b = await mkNode({ eth_gasPrice: '0x2' });
    const strict = createReconciledClient(a, b, { methods: ['eth_gasPrice'], sleep: noSleep });
    await expect(strict.request('eth_gasPrice', [])).rejects.toThrow(/disagree/);
    expect(await createReconciledClient(a, b).request('eth_gasPrice', [])).toBe('0x1');
  });
});

describe('RPC retry chain identity', () => {
  it('refuses a changed chain inside the same retried request', async () => {
    let switched = false;
    let reads = 0;
    const transport = fakeTransport((method) => {
      if (method === 'eth_chainId') return switched ? '0x1' : '0xaa36a7';
      if (method === 'eth_blockNumber') {
        reads++;
        if (!switched) {
          switched = true;
          throw new RpcHttpError(502);
        }
        return '0x123';
      }
      return null;
    });
    const c = await createClient(SEPOLIA, URL_OK, { transport, ...opts, retries: 1, chainRecheckMs: 0 });
    await expect(c.blockNumber()).rejects.toThrow(/CHAIN_MISMATCH/);
    // Revalidate before issuing a new trusted read to a backend reached after a connection failure.
    expect(reads).toBe(1);
  });
});

describe('concurrent chain revalidation', () => {
  it('does not let an older in-flight check clear a newer connection failure', async () => {
    let now = 0;
    let chainChecks = 0;
    let switched = false;
    let failRead: (() => void) | undefined;
    let finishCheck: (() => void) | undefined;
    const transport: RpcTransport = {
      send: (_url, body) => {
        const req = JSON.parse(body) as { method: string; id: number };
        const reply = (result: string): string => JSON.stringify({ jsonrpc: '2.0', id: req.id, result });
        if (req.method === 'eth_chainId') {
          chainChecks++;
          if (chainChecks === 2) return new Promise<string>((resolve) => { finishCheck = () => { resolve(reply('0xaa36a7')); }; });
          return Promise.resolve(reply(switched ? '0x1' : '0xaa36a7'));
        }
        if (!switched && req.method === 'eth_blockNumber') {
          return new Promise<string>((_resolve, reject) => { failRead = () => { switched = true; reject(new RpcHttpError(502)); }; });
        }
        return Promise.resolve(reply('0x10'));
      },
    };
    const c = await createClient(SEPOLIA, URL_OK, { transport, ...opts, retries: 0, chainRecheckMs: 1, now: () => now });
    const pendingRead = expect(c.blockNumber()).rejects.toThrow(/http status 502/);
    now = 2;
    const pendingCheck = expect(c.request('eth_getCode', [])).rejects.toThrow(/connection changed during chain verification/);
    if (failRead === undefined || finishCheck === undefined) throw new Error('test did not reach both pending requests');
    failRead();
    await pendingRead;
    finishCheck();
    await pendingCheck;
    await expect(c.blockNumber()).rejects.toThrow(/CHAIN_MISMATCH/);
    expect(chainChecks).toBe(3);
  });
});
