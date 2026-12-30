import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeErrorResult, parseAbi } from 'viem';
import { CHAIN_ID, DEST, FEE_TO, OWNER, SWEEP_CONTRACT, USDC, testConfig } from './harness.testutil.js';
import { buildChainClients } from './runtime.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); })));
});

function listen(handler: (body: string) => string): Promise<string> {
  return new Promise((resolve) => {
    const s = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(handler(body)); });
    });
    servers.push(s);
    s.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${String((s.address() as AddressInfo).port)}`));
  });
}

const OFFCHAIN_LOOKUP = parseAbi(['error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)']);

describe('ERC-3668 (CCIP read)', () => {
  it('never requests a URL named by a contract revert: an RPC or token cannot steer the relayer to an internal host', async () => {
    let hits = 0;
    let reverts = 0;
    const internal = await listen(() => { hits += 1; return JSON.stringify({ data: '0x' }); });
    const rpc = await listen((body) => {
      const j = JSON.parse(body) as { id: number; method: string; params: [{ to: `0x${string}` }] };
      if (j.method !== 'eth_call') return JSON.stringify({ jsonrpc: '2.0', id: j.id, result: `0x${CHAIN_ID.toString(16)}` });
      // viem follows every new lookup without a limit, so a node that always answers one also exhausts memory; three
      // (one per read) are enough to show the request.
      reverts += 1;
      if (reverts > 3) return JSON.stringify({ jsonrpc: '2.0', id: j.id, error: { code: 3, message: 'execution reverted' } });
      const data = encodeErrorResult({
        abi: OFFCHAIN_LOOKUP,
        errorName: 'OffchainLookup',
        args: [j.params[0].to, [`${internal}/latest/meta-data`], '0x', '0x00000000', '0x'],
      });
      return JSON.stringify({ jsonrpc: '2.0', id: j.id, error: { code: 3, message: 'execution reverted', data } });
    });
    const cfg = testConfig({ allowInsecureLocalhostRpc: true });
    const clients = await buildChainClients({ ...cfg, chains: [{ ...cfg.chains[0]!, rpcUrl: rpc }] }, new Uint8Array(32).fill(5));
    const sweep = { token: USDC, owner: OWNER, destination: DEST, feeTo: FEE_TO, amount: 1n, fee: 0n, deadline: 1n, nonce: 1n };
    await expect(
      clients.get(CHAIN_ID)!.readOrderState({ sweepRelayer: SWEEP_CONTRACT, sweep, sweepSig: `0x${'11'.repeat(65)}`, permit: undefined }),
    ).rejects.toThrow();
    expect(hits).toBe(0);
  });
});
