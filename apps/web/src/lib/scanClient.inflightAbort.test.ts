import { CHAINS, createClient, type RpcTransport } from '@ghostpay/chain-adapters';
import { generateKeySet, unsafeRevealSecret } from '@ghostpay/core-crypto';
import { describe, expect, it, vi } from 'vitest';
import { fakeManifest } from '../test/fakeManifest';
import { InlineWorker } from '../test/inlineWorker';
import { checkpointKeyId, runScan } from './scanClient';

const chain = CHAINS.find((c) => c.chainId === 84532)!;
const manifest = fakeManifest(84532);
const KEY = checkpointKeyId('02aa', '03bb');
const hash = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** A node that answers everything except eth_getLogs, which hangs until the request's own signal aborts. */
function hangingGetLogs() {
  const calls: string[] = [];
  const stats = { inFlight: 0, cancelled: 0, afterAbort: 0 };
  let aborted = false;
  const transport: RpcTransport = {
    send(_url, body, init) {
      const req = JSON.parse(body) as { id: number; method: string; params: unknown[] };
      calls.push(req.method);
      if (aborted) stats.afterAbort++;
      const ok = (result: unknown): Promise<string> => Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }));
      if (req.method === 'eth_chainId') return ok('0x14a34');
      if (req.method === 'eth_blockNumber') return ok('0x7a120'); // 500 000
      if (req.method === 'eth_getBlockByNumber') {
        const n = Number(BigInt(req.params[0] as string));
        return ok({ number: req.params[0], hash: hash(n), parentHash: hash(n - 1) });
      }
      stats.inFlight++;
      return new Promise<string>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => { stats.cancelled++; reject(new Error('aborted')); }, { once: true });
      });
    },
  };
  return { transport, calls, stats, markAborted: () => { aborted = true; } };
}

describe('runScan: cancelling aborts the in-flight RPC (not only the next one)', () => {
  it('settles quickly with no further RPC, no cursor advance and no unhandled rejection', async () => {
    const keys = generateKeySet();
    const node = hangingGetLogs();
    // A real client with the default retries: a missing signal would hang to the 10 s timeout, then retry.
    const client = await createClient(chain, 'https://rpc.example.test', { transport: node.transport, sleep: () => Promise.resolve() });
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown): void => { unhandled.push(r); };
    process.on('unhandledRejection', onUnhandled);
    const ctl = new AbortController();
    const worker = new InlineWorker();
    try {
      const started = Date.now();
      const task = runScan({
        chain, manifest, client, cursor: { nextBlock: 0n },
        spendingPublicKeyHex: hex(keys.spendingPublicKey), keyId: KEY,
        viewingKey: unsafeRevealSecret(keys.viewingSecret), createWorker: () => worker, signal: ctl.signal,
      });
      await vi.waitFor(() => expect(node.stats.inFlight).toBe(1));
      node.markAborted();
      ctl.abort();
      const res = await task;
      expect(Date.now() - started).toBeLessThan(2000);
      expect(node.stats.cancelled).toBe(1);
      expect(node.stats.afterAbort).toBe(0);
      expect(node.calls.filter((m) => m === 'eth_getLogs')).toHaveLength(1);
      expect(res.cursor.nextBlock).toBe(0n);
      expect(res.matches).toEqual([]);
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
      expect(worker.terminated).toBe(true);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 8000);
});
