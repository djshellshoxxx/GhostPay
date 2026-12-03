import { CHAINS } from '@ghostpay/chain-adapters';
import { generateKeySet, unsafeRevealSecret } from '@ghostpay/core-crypto';
import { describe, expect, it } from 'vitest';
import { FAKE_ANNOUNCER, fakeManifest } from '../test/fakeManifest';
import { InlineWorker } from '../test/inlineWorker';
import { checkpointKeyId, runScan } from './scanClient';
import { DEFAULT_SCAN_PRIVACY, openScanClients, planScan } from './scanPrivacy';

const chain = CHAINS.find((c) => c.chainId === 84532)!;
const manifest = fakeManifest(84532);
const SCAN_ENDPOINT = 'https://scan.example.org';
const hash = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/**
 * Cancelling a scan must cancel the request already in flight through the clients the app really assembles
 * (`openScanClients`: the private-path endpoint, the route guard, the windowed client), not only through a bare
 * `createClient`. `runScan` scopes the client with `withSignal` when it has one; every wrapper in between has to keep it,
 * and the fetch transport has to honour the signal it is given.
 */
describe('runScan over the clients openScanClients builds: cancelling aborts the in-flight RPC', () => {
  it('settles quickly after Cancel and the hung eth_getLogs request is aborted', async () => {
    const stats = { getLogs: 0, cancelled: 0, urls: new Set<string>() };
    const fetchImpl = (url: string, init: RequestInit): Promise<Response> => {
      stats.urls.add(url);
      const req = JSON.parse(init.body as string) as { id: number; method: string; params: unknown[] };
      const ok = (result: unknown): Promise<Response> => Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }), { status: 200 }));
      if (req.method === 'eth_chainId') return ok('0x14a34');
      if (req.method === 'eth_blockNumber') return ok('0x7a120'); // 500 000
      if (req.method === 'eth_getBlockByNumber') {
        const n = Number(BigInt(req.params[0] as string));
        return ok({ number: req.params[0], hash: hash(n), parentHash: hash(n - 1) });
      }
      stats.getLogs++;
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => { stats.cancelled++; reject(new DOMException('aborted', 'AbortError')); }, { once: true });
      });
    };
    const plan = planScan({ ...DEFAULT_SCAN_PRIVACY, transport: 'tor-browser', endpoints: { '84532': SCAN_ENDPOINT } }, chain);
    if (plan.kind !== 'ready') throw new Error('plan');
    const ctl = new AbortController();
    const clients = await openScanClients({
      plan, chain, announcer: FAKE_ANNOUNCER, appRpc: () => Promise.resolve(undefined), fetchImpl,
      sleep: () => Promise.resolve(), assertCurrent: () => undefined, signal: ctl.signal,
    });
    if (clients === undefined) throw new Error('clients');
    const keys = generateKeySet();
    const worker = new InlineWorker();
    const task = runScan({
      chain, manifest, client: clients.scan, cursor: { nextBlock: 0n },
      spendingPublicKeyHex: hex(keys.spendingPublicKey), keyId: checkpointKeyId('02aa', '03bb'),
      viewingKey: unsafeRevealSecret(keys.viewingSecret), createWorker: () => worker, signal: ctl.signal,
    });
    await new Promise((resolve) => { setTimeout(resolve, 300); });
    expect(stats.getLogs).toBe(1);
    ctl.abort();
    const outcome = await Promise.race([task.then(() => 'settled' as const), new Promise<'hung'>((resolve) => { setTimeout(() => { resolve('hung'); }, 2000); })]);
    expect(outcome, 'runScan must settle within 2 s of Cancel').toBe('settled');
    expect(stats.cancelled).toBe(1);
    expect(stats.getLogs).toBe(1);
    // Only the configured scan endpoint was ever contacted.
    expect([...stats.urls]).toEqual([`${SCAN_ENDPOINT}/`]);
    expect(worker.terminated).toBe(true);
  }, 8000);
});
