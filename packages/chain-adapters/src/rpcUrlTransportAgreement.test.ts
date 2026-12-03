import { afterEach, describe, expect, it, vi } from 'vitest';
import { SEPOLIA } from './fixtures.testutil.js';
import { createClient, validateRpcUrl, type UrlOptions } from './rpc.js';
import { noSleep } from './rpc.testutil.js';

// Regression (bug hunt 2026-12-03 #3): validateRpcUrl must not accept a URL that no RpcTransport in the repo can use.
// If it accepts a URL, createClient with the default transport must reach it (here: a stubbed fetch answering
// eth_chainId). Before the fix, `wss://` (and loopback `ws://` with the flag) passed validation, so the web Settings
// screen saved them, and then every request on that chain failed with RPC_URL_REJECTED from the fetch transport.
describe('validateRpcUrl agrees with the default transport', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const cases: readonly (readonly [string, UrlOptions])[] = [
    ['https://rpc.example.invalid/v1', {}], // control: proves the stubbed fetch path works
    ['http://localhost:8545', { allowInsecureLocalhost: true }], // control: the loopback opt-in still works
    ['wss://rpc.example.invalid/ws', {}],
    ['ws://localhost:8546', { allowInsecureLocalhost: true }],
  ];

  it.each(cases)('a URL accepted by validateRpcUrl (%s) is usable by createClient', async (url, urlOpts) => {
    let accepted: string | undefined;
    try {
      accepted = validateRpcUrl(url, urlOpts);
    } catch {
      accepted = undefined; // rejecting up front is correct: Settings then shows the error at entry time
    }
    if (accepted === undefined) return;

    vi.stubGlobal('fetch', vi.fn((_u: string, init: { body: string }) => {
      const { id } = JSON.parse(init.body) as { id: number };
      return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id, result: '0xaa36a7' }), { status: 200 }));
    }));
    const client = await createClient(SEPOLIA, url, { ...urlOpts, sleep: noSleep, random: () => 0.5 });
    expect(client.chainId).toBe(SEPOLIA.chainId);
  });

  it.each(['wss://rpc.example.invalid/ws', 'ws://localhost:8546'])('refuses WebSocket URL %s at validation time', (url) => {
    expect(() => validateRpcUrl(url, { allowInsecureLocalhost: true })).toThrow(/RPC_URL_REJECTED/);
  });
});
