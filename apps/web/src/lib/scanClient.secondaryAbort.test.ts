import { CHAINS, createClient, type RpcTransport } from '@ghostpay/chain-adapters';
import { generateKeySet, unsafeRevealSecret } from '@ghostpay/core-crypto';
import { describe, expect, it, vi } from 'vitest';
import { fakeManifest } from '../test/fakeManifest';
import { InlineWorker } from '../test/inlineWorker';
import { mockRpc } from '../test/mockRpc';
import { checkpointKeyId, runScan } from './scanClient';

const chain = CHAINS.find((c) => c.chainId === 84532)!;
const manifest = fakeManifest(84532);
const hash = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** A second provider that answers the head and chain id, then hangs on `hangOn` until the request's signal aborts. */
function hangingSecondary(hangOn: string) {
  const stats = { hung: 0, cancelled: 0, afterAbort: 0, aborted: false, methods: [] as string[] };
  const transport: RpcTransport = {
    send(_url, body, init) {
      const req = JSON.parse(body) as { id: number; method: string; params: unknown[] };
      stats.methods.push(req.method);
      if (stats.aborted) stats.afterAbort++;
      const ok = (result: unknown): Promise<string> => Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }));
      if (req.method === 'eth_chainId') return ok('0x14a34');
      if (req.method === 'eth_blockNumber') return ok('0x1f4');
      if (req.method === hangOn) {
        stats.hung++;
        return new Promise<string>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => { stats.cancelled++; reject(new Error('aborted')); }, { once: true });
        });
      }
      if (req.method === 'eth_getBlockByNumber') {
        const n = Number(BigInt(req.params[0] as string));
        return ok({ number: req.params[0], hash: hash(n), parentHash: hash(n - 1) });
      }
      return ok([]);
    },
  };
  return { transport, stats };
}

function primaryClient() {
  return mockRpc(84532, (method, params) => {
    if (method === 'eth_chainId') return '0x14a34';
    if (method === 'eth_blockNumber') return '0x1f4';
    if (method === 'eth_getBlockByNumber') {
      const n = Number(params[0]);
      return { hash: hash(n), parentHash: hash(n - 1), number: `0x${n.toString(16)}` };
    }
    if (method === 'eth_getLogs') return [];
    throw new Error(`unexpected ${method}`);
  });
}

describe('runScan: Cancel reaches the second provider too', () => {
  it.each(['eth_getBlockByNumber', 'eth_getLogs'])('settles quickly and sends no further second-RPC request when it hangs on %s', async (hangOn) => {
    const second = hangingSecondary(hangOn);
    const secondary = await createClient(chain, 'https://second.example.test', { transport: second.transport, sleep: () => Promise.resolve() });
    const keys = generateKeySet();
    const ctl = new AbortController();
    const worker = new InlineWorker();
    const task = runScan({
      chain, manifest, client: primaryClient(), secondaryClient: secondary, cursor: { nextBlock: 0n },
      spendingPublicKeyHex: hex(keys.spendingPublicKey), keyId: checkpointKeyId('02aa', '03bb'),
      viewingKey: unsafeRevealSecret(keys.viewingSecret), createWorker: () => worker, signal: ctl.signal,
    });
    await vi.waitFor(() => expect(second.stats.hung).toBeGreaterThanOrEqual(1), { timeout: 4000 });
    second.stats.aborted = true;
    ctl.abort();
    const outcome = await Promise.race([task.then(() => 'settled' as const, () => 'settled' as const), new Promise<'hung'>((r) => { setTimeout(() => { r('hung'); }, 2000); })]);
    expect(outcome, 'runScan must settle within 2 s of Cancel').toBe('settled');
    expect(second.stats.cancelled).toBeGreaterThanOrEqual(1);
    expect(second.stats.afterAbort).toBe(0);
    expect(worker.terminated).toBe(true);
  }, 10_000);
});
