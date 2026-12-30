import { createIntent, runProviderConformance, type Operation, type SettlementIntent } from '@ghostpay/settlement-provider';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CAPTURE } from '../fixtures.testutil.js';
import { checkArtifacts, checkBalances, checkGas, checkProved, checkShield, checkStatus, type TransferRequest, type UnshieldRequest } from '../port.js';
import type { AuthorizeContext } from '../provider.js';
import { railgunWalletFingerprint } from '../recovery/index.js';
import {
  DEPOSITOR, EXIT, FIX, NOW, PAYEE_0ZK, PAYER_0ZK, PROXY, SUBMITTER, TOKEN, authorizeReviewed, capturedProof, capturedVerifier, fakePort, harness, reason, type Harness,
} from '../testkit.testutil.js';
import { createRuntimeClient, type RuntimeClient, type RuntimeClientOptions, type RuntimeState } from './client.js';
import { FakeRuntime, NEVER, Refusal, SEED_TEXT, codeOf, seed, wire, type FakeRuntimeOptions } from './fake-runtime.testutil.js';
import type { RuntimeOp, RuntimeValues } from './protocol.js';

const open: RuntimeClient[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(open.splice(0).map((c) => c.stop().catch(() => undefined)));
});

interface Rig { readonly runtime: FakeRuntime; readonly client: RuntimeClient; readonly states: RuntimeState[] }
function idle(o: FakeRuntimeOptions = {}, over: Partial<RuntimeClientOptions> = {}): Rig {
  const runtime = new FakeRuntime(o);
  const client = createRuntimeClient(runtime.options(over));
  open.push(client);
  const states: RuntimeState[] = [];
  client.subscribe((s) => states.push(s));
  return { runtime, client, states };
}
async function started(o: FakeRuntimeOptions = {}, over: Partial<RuntimeClientOptions> = {}): Promise<Rig> {
  const rig = idle(o, over);
  await rig.client.start();
  return rig;
}

const signal = (): AbortSignal => new AbortController().signal;
const transferReq = (over: Partial<TransferRequest> = {}): TransferRequest => ({
  chainId: 31337, token: TOKEN, amount: 250_000n, recipient: PAYEE_0ZK, sendWithPublicWallet: true, gas: { maxFeePerGas: 2n, maxPriorityFeePerGas: 1n }, signal: signal(), onProgress: () => undefined, ...over,
});
const unshieldReq = (over: Partial<UnshieldRequest> = {}): UnshieldRequest => ({
  chainId: 31337, token: TOKEN, amount: 100_000n, recipient: EXIT, sendWithPublicWallet: true, gas: { maxFeePerGas: 2n, maxPriorityFeePerGas: 1n }, signal: signal(), onProgress: () => undefined, ...over,
});
const estimate = (operation: 'shield' | 'transfer' | 'unshield', recipient: string) => ({ operation, chainId: 31337, token: TOKEN, amount: 5n, recipient, sendWithPublicWallet: true });
/** Lets queued port messages arrive. */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

describe('RT-C01: engine port over the wire', () => {
  it('RT-C01: every call gives what the engine gave and passes the port checks', async () => {
    const { client } = await started();
    const direct = fakePort();
    const { port } = client;
    expect(checkStatus(await port.status())).toEqual(await direct.status());
    expect(await port.walletAddress()).toBe(PAYER_0ZK);
    expect(checkBalances(await port.balances({ chainId: 31337, token: TOKEN }))).toEqual(await direct.balances({ chainId: 31337, token: TOKEN }));
    for (const r of [estimate('shield', PAYER_0ZK), estimate('transfer', PAYEE_0ZK), estimate('unshield', EXIT)]) expect(checkGas(await port.estimateGas(r))).toEqual(await direct.estimateGas(r));
    const shield = { chainId: 31337, token: TOKEN, amount: 1_000_000n, recipient: PAYER_0ZK, from: DEPOSITOR };
    expect(checkShield(await port.populateShield(shield), 31337)).toEqual(await direct.populateShield(shield));
    expect(checkProved(await port.proveTransfer(transferReq()), 31337)).toEqual(await direct.proveTransfer(transferReq()));
    expect(checkProved(await port.proveUnshield(unshieldReq()), 31337)).toEqual(await direct.proveUnshield(unshieldReq()));
    expect(checkArtifacts(await port.artifacts({ nullifiers: 1, commitments: 2 }))).toEqual(await direct.artifacts({ nullifiers: 1, commitments: 2 }));
    expect(await port.poiNodeStatus(31337)).toBe('not-configured');
    expect(Object.keys(port).filter((k) => k === 'poiLists' || k === 'outputPoiStatus')).toEqual([]);
  });
  it('RT-C01: requests carry lowercase addresses, decimal text and nothing else', async () => {
    const { client, runtime } = await started();
    const upper = CAPTURE.token.address as `0x${string}`;
    await client.port.proveUnshield(unshieldReq({ token: upper, recipient: CAPTURE.eoas.exit as `0x${string}` }));
    await client.port.populateShield({ chainId: 31337, token: upper, amount: 7n, recipient: PAYER_0ZK, from: CAPTURE.eoas.payer as `0x${string}` });
    await client.port.estimateGas(estimate('unshield', CAPTURE.eoas.exit));
    expect(runtime.worker.received.slice(1).map((r) => r.args)).toEqual([
      { chainId: 31337, token: TOKEN, amount: '100000', recipient: EXIT, sendWithPublicWallet: true, gas: { maxFeePerGas: '2', maxPriorityFeePerGas: '1' } },
      { chainId: 31337, token: TOKEN, amount: '7', recipient: PAYER_0ZK, from: DEPOSITOR },
      { operation: 'unshield', chainId: 31337, token: TOKEN, amount: '5', recipient: EXIT, sendWithPublicWallet: true },
    ]);
    expect(runtime.worker.received[0]?.args).toMatchObject({ chainId: 31337, proxy: PROXY, deploymentBlock: 3, rpcPath: '/rpc' });
    expect(runtime.worker.received.map((r) => r.id)).toEqual([1, 2, 3, 4]);
  });
  it('RT-C01: a shield without an approval keeps null', async () => {
    const { client } = await started({ on: { 'engine.populateShield': async (a) => ({ ...(wire(await fakePort().populateShield({ ...a, amount: 1n })) as object), approval: null }) } });
    expect((await client.port.populateShield({ chainId: 31337, token: TOKEN, amount: 1n, recipient: PAYER_0ZK, from: DEPOSITOR })).approval).toBeNull();
  });
  it('RT-C01: progress is a fraction for a scan and a percentage for a proof; a listener that throws changes nothing', async () => {
    const { client } = await started();
    const seen: number[] = [];
    await client.port.sync({ chainId: 31337, signal: signal(), onProgress: (f) => seen.push(f) });
    await client.port.proveTransfer(transferReq({ onProgress: (p) => seen.push(p) }));
    expect(seen).toEqual([0.5, 1, 50]);
    expect(await codeOf(client.port.sync({ chainId: 31337, signal: signal(), onProgress: () => { throw new Error('listener'); } }))).toBe('accepted');
  });
  it('RT-C01: the verifier returns the verdict and sends key and proof as text', async () => {
    const { client, runtime } = await started();
    const { publicSignals } = CAPTURE.transfer.snarkjs;
    const proof = capturedProof(CAPTURE.transfer);
    expect(await client.verifier(CAPTURE.vkey01x02, publicSignals, proof)).toBe(true);
    expect(await client.verifier(CAPTURE.vkey01x02, ['1', ...publicSignals.slice(1)], proof)).toBe(false);
    expect(runtime.worker.received[1]?.args).toEqual({ vkey: JSON.stringify(CAPTURE.vkey01x02), publicSignals, proof: JSON.stringify(proof) });
  });
  it('RT-C01: a refusal of the worker keeps its code and leaves the runtime usable', async () => {
    const { client } = await started({ on: { 'engine.estimateGas': () => { throw new Refusal('insufficient-balance'); } } });
    expect(await codeOf(client.port.estimateGas(estimate('transfer', PAYEE_0ZK)))).toBe('insufficient-balance');
    expect(client.state()).toBe('ready');
    expect(await client.port.walletAddress()).toBe(PAYER_0ZK);
  });
  it('RT-C01: calls go out one at a time', async () => {
    let running = 0;
    let most = 0;
    const slow = async (): Promise<unknown> => {
      most = Math.max(most, ++running);
      await settle();
      running--;
      return { address: PAYER_0ZK };
    };
    const { client, runtime, states } = await started({ on: { 'engine.walletAddress': slow, 'wallet.load': slow } });
    await Promise.all([client.port.walletAddress(), client.wallet.load(PAYER_0ZK), client.port.walletAddress()]);
    expect([most, runtime.worker.ops()]).toEqual([1, ['boot', 'engine.walletAddress', 'wallet.load', 'engine.walletAddress']]);
    expect(states).toEqual(['starting', 'ready', 'busy', 'ready', 'busy', 'ready', 'busy', 'ready']);
  });
});

describe('waiting calls', () => {
  it('WP1-R9: at most 32 calls wait, one more is refused with busy and the runtime stays usable', async () => {
    let done: () => void = () => undefined;
    const { client, runtime } = await started({ on: { 'engine.sync': () => new Promise((r) => { done = () => r({ scannedToBlock: 1 }); }) } });
    const sync = client.port.sync({ chainId: 31337, signal: signal(), onProgress: () => undefined });
    await settle();
    const reads = Array.from({ length: 500 }, () => codeOf(client.port.balances({ chainId: 31337, token: TOKEN })));
    const words = seed();
    expect(await codeOf(client.wallet.derive(words))).toBe('busy');
    expect(words.every((b) => b === 0)).toBe(true);
    expect(client.state()).toBe('busy');
    done();
    await sync;
    const codes = await Promise.all(reads);
    expect([codes.filter((c) => c === 'accepted').length, codes.filter((c) => c === 'busy').length]).toEqual([32, 468]);
    expect(runtime.worker.ops().filter((o) => o === 'engine.balances').length).toBe(32);
    // The places are free again.
    expect(await Promise.all(Array.from({ length: 32 }, () => codeOf(client.port.walletAddress())))).toEqual(new Array(32).fill('accepted'));
    expect(client.state()).toBe('ready');
  });
});

describe('start and stop', () => {
  it('reports the store, the wallet and the shapes; a second start is refused', async () => {
    const { client, states } = idle();
    expect(client.state()).toBe('stopped');
    expect(await client.start()).toEqual({ store: 'opened', wallet: true, shapes: ['01x02', '02x02', '03x02'] });
    expect(client.state()).toBe('ready');
    expect(await codeOf(client.start())).toBe('already-booted');
    await client.stop();
    expect(states).toEqual(['starting', 'ready', 'stopped']);
  });
  it('RT-C04: the store key buffer is detached after boot', async () => {
    const { runtime } = await started();
    expect(runtime.storeKeys.map((k) => k.byteLength)).toEqual([0]);
    expect((runtime.worker.received[0]?.args as { storeKey: ArrayBuffer }).storeKey.byteLength).toBe(32);
  });
  it('RT-C04: a store key that is a view of a larger buffer is copied and wiped, and one of another length is refused', async () => {
    const big = new Uint8Array(64).fill(9);
    const { client } = await started({}, { storeKey: () => Promise.resolve(big.subarray(16, 48)) });
    expect([big.byteLength, big[15], big[16], big[47], big[48]]).toEqual([64, 9, 0, 0, 9]);
    expect(client.state()).toBe('ready');
    const short = new Uint8Array(31).fill(9);
    const other = idle({}, { storeKey: () => Promise.resolve(short) });
    expect(await codeOf(other.client.start())).toBe('bad-request');
    expect(short.every((b) => b === 0)).toBe(true);
    expect([other.client.state(), other.runtime.worker.received, other.runtime.worker.terminated]).toEqual(['failed', [], true]);
  });
  it('RT-C04: a store key that arrives after stop is wiped and not sent', async () => {
    const key = new Uint8Array(32).fill(9);
    let give: (k: Uint8Array<ArrayBuffer>) => void = () => undefined;
    const { client, runtime } = idle({}, { storeKey: () => new Promise((r) => { give = r; }) });
    const p = codeOf(client.start());
    await settle();
    await client.stop();
    give(key);
    expect(await p).toBe('stopped');
    await settle();
    expect([key.every((b) => b === 0), runtime.worker.received]).toEqual([true, []]);
  });
  it('WP1-R7: seed words and a store key in a pooled Node Buffer are copied, and the rest of the pool stays as it is', async () => {
    const other = Buffer.from('other data in the same pool');
    const words = Buffer.from(SEED_TEXT) as Uint8Array<ArrayBuffer>;
    const key = Buffer.from(new Uint8Array(32).fill(7)) as Uint8Array<ArrayBuffer>;
    // Without this the test would show nothing.
    expect([words.buffer === other.buffer, key.buffer === other.buffer]).toEqual([true, true]);
    const seen: Uint8Array[] = [];
    const { client, runtime } = await started({ on: { 'wallet.derive': (a) => { seen.push(new Uint8Array(a.mnemonic)); return { address: PAYER_0ZK }; } } }, { storeKey: () => Promise.resolve(key) });
    expect(await client.wallet.derive(words)).toBe(PAYER_0ZK);
    expect(seen.map((b) => new TextDecoder().decode(b))).toEqual([SEED_TEXT]);
    expect(new Uint8Array((runtime.worker.received[0]?.args as { storeKey: ArrayBuffer }).storeKey)).toEqual(new Uint8Array(32).fill(7));
    expect([other.toString(), words.every((b) => b === 0), key.every((b) => b === 0)]).toEqual(['other data in the same pool', true, true]);
    // A refused call wipes the copy and the words, and nothing else.
    await client.stop();
    const again = Buffer.from(SEED_TEXT) as Uint8Array<ArrayBuffer>;
    expect(await codeOf(client.wallet.import({ mnemonic: again, creationBlock: 0, expectedAddress: null }))).toBe('stopped');
    expect([other.toString(), again.every((b) => b === 0)]).toEqual(['other data in the same pool', true]);
  });
  it('WP1-R8: a checksummed proxy is sent in lowercase', async () => {
    const proxy = CAPTURE.deployment.proxy as `0x${string}`;
    expect(proxy).not.toBe(PROXY);
    const { client, runtime } = await started({}, { boot: { chainId: 31337, proxy, deploymentBlock: 3 } });
    expect(client.state()).toBe('ready');
    expect(runtime.worker.received[0]?.args).toMatchObject({ proxy: PROXY });
  });
  it('a boot refusal ends the worker and keeps the code; the next start uses a new epoch', async () => {
    let refuse = true;
    const { client, runtime } = idle({ on: { boot: () => {
      if (refuse) throw new Refusal('store-locked');
      return { runtime: '0.1.0', sdk: { wallet: '11.3.5', engine: '9.9.1', sharedModels: '8.2.3', snarkjs: '0.7.6' }, store: 'empty', wallet: false, shapes: ['01x02'] };
    } } });
    expect(await codeOf(client.start())).toBe('store-locked');
    expect([client.state(), runtime.worker.terminated]).toEqual(['failed', true]);
    refuse = false;
    expect(await client.start()).toMatchObject({ store: 'empty', wallet: false });
    expect(new Set(runtime.workers.map((w) => w.epoch)).size).toBe(2);
  });
  it('an error of the start and the store key callbacks passes through', async () => {
    const a = idle({}, { start: () => Promise.reject(new Error('pin mismatch')) });
    expect(await codeOf(a.client.start())).toBe('other:pin mismatch');
    expect(a.client.state()).toBe('failed');
    const b = idle({}, { storeKey: () => Promise.reject(new Error('vault locked')) });
    expect(await codeOf(b.client.start())).toBe('other:vault locked');
    expect(b.runtime.worker.terminated).toBe(true);
  });
  it('a malformed epoch from the start callback is refused before the store key is asked for', async () => {
    const { client, runtime } = idle({}, {});
    const bad = createRuntimeClient(runtime.options({ start: async () => ({ ...(await runtime.start()), epoch: 'x' }) }));
    expect(await codeOf(bad.start())).toBe('protocol');
    expect([runtime.storeKeys.length, runtime.worker.terminated, client.state()]).toEqual([0, true, 'stopped']);
  });
  it('a stop in the middle of a start rejects it at once, also when the store key never comes', async () => {
    const runtime = new FakeRuntime();
    const client: RuntimeClient = createRuntimeClient(runtime.options({
      start: async () => {
        const i = await runtime.start();
        return { port: i.port, terminate: () => i.terminate(), get epoch() { void client.stop(); return i.epoch; } };
      },
      storeKey: () => NEVER,
    }));
    expect(await codeOf(client.start())).toBe('stopped');
    await client.stop();
    expect([client.state(), runtime.worker.terminated, runtime.worker.received]).toEqual(['stopped', true, []]);
  });
  it('a boot for another chain is refused before anything is sent', async () => {
    const { client, runtime } = idle({}, { boot: { chainId: 11155111 as 31337, proxy: PROXY, deploymentBlock: 0 } });
    expect(await codeOf(client.start())).toBe('bad-request');
    expect(runtime.worker.received).toEqual([]);
    expect(runtime.storeKeys[0]?.every((b) => b === 0)).toBe(true);
  });
  it('a start waits until the previous worker is gone', async () => {
    let gone: () => void = () => undefined;
    const { client, runtime } = await started({ terminate: () => new Promise((r) => { gone = r; }) });
    const stopped = client.stop();
    const again = client.start();
    await settle();
    expect(runtime.workers.length).toBe(1);
    gone();
    await stopped;
    await again;
    expect(runtime.workers.length).toBe(2);
    const last = client.stop();
    await settle();
    gone();
    await last;
  });
  it('a stop before the previous worker is gone starts nothing', async () => {
    let gone: () => void = () => undefined;
    const { client, runtime } = await started({ terminate: () => new Promise((r) => { gone = r; }) });
    void client.stop();
    const again = codeOf(client.start());
    const stopped = client.stop();
    await settle();
    gone();
    await stopped;
    expect([await again, runtime.workers.length, client.state()]).toEqual(['stopped', 1, 'stopped']);
  });
  it('a stop after a start that never began still reports the old worker that stays', async () => {
    let refuse: () => void = () => undefined;
    const { client, runtime } = await started({ terminate: () => new Promise((_, reject) => { refuse = () => reject(new Error('lock still held')); }) });
    const first = codeOf(client.stop());
    const again = codeOf(client.start());
    const second = codeOf(client.stop());
    await settle();
    refuse();
    expect([await first, await again, await second]).toEqual(['timeout', 'stopped', 'timeout']);
    expect([runtime.workers.length, client.state()]).toEqual([1, 'failed']);
  });
  it('an abort whose worker does not go away ends in failed', async () => {
    const { client } = await started({ on: { 'engine.sync': () => NEVER }, terminate: () => Promise.reject(new Error('lock still held')) });
    const ac = new AbortController();
    const p = codeOf(client.port.sync({ chainId: 31337, signal: ac.signal, onProgress: () => undefined }));
    await settle();
    ac.abort();
    expect(await p).toBe('aborted');
    await settle();
    expect(client.state()).toBe('failed');
  });
  it('a worker that does not go away makes stop reject and the state failed', async () => {
    const { client } = await started({ terminate: () => Promise.reject(new Error('lock still held')) });
    expect(await codeOf(client.stop())).toBe('timeout');
    expect(client.state()).toBe('failed');
  });
  it('a boot without an answer ends after the boot limit', async () => {
    const { client, runtime } = idle({ on: { boot: () => NEVER } }, { timeouts: { boot: 30 } });
    expect(await codeOf(client.start())).toBe('timeout');
    expect([client.state(), runtime.worker.terminated]).toEqual(['failed', true]);
  });
  it('a call without an answer ends the runtime after its limit; a slow scan has none', async () => {
    const { client } = await started({ on: { 'engine.balances': () => NEVER } }, { timeouts: { light: 30 } });
    expect(await codeOf(client.port.balances({ chainId: 31337, token: TOKEN }))).toBe('timeout');
    expect(client.state()).toBe('failed');
    const b = await started({ on: { 'engine.estimateGas': () => NEVER } }, { timeouts: { wallet: 30 } });
    expect(await codeOf(b.client.port.estimateGas(estimate('shield', PAYER_0ZK)))).toBe('timeout');
    const c = await started({ on: { 'engine.sync': async () => { await settle(); return { scannedToBlock: 1 }; } } }, { timeouts: { boot: 5_000, wallet: 1, light: 1 } });
    expect(await codeOf(c.client.port.sync({ chainId: 31337, signal: signal(), onProgress: () => undefined }))).toBe('accepted');
  });
  it('a listener can leave, and one that throws does not stop the others', async () => {
    const { client } = idle();
    const seen: string[] = [];
    client.subscribe(() => { throw new Error('listener'); });
    const off = client.subscribe((s) => seen.push(s));
    await client.start();
    off();
    await client.stop();
    expect(seen).toEqual(['starting', 'ready']);
  });
});

describe('state listeners', () => {
  it('WP1-R5: every listener sees the changes in the same order, also when one of them starts the client again', async () => {
    const { client, runtime } = await started({ on: { 'engine.walletAddress': () => NEVER } });
    let again: Promise<unknown> = Promise.resolve();
    client.subscribe((s) => { if (s === 'failed') again = client.start(); });
    const seen: RuntimeState[] = [];
    client.subscribe((s) => seen.push(s));
    const p = codeOf(client.port.walletAddress());
    await settle();
    runtime.worker.reply(0, { t: 'fatal', code: 'rpc' });
    expect(await p).toBe('rpc');
    await again;
    await settle();
    expect([seen, client.state()]).toEqual([['busy', 'failed', 'starting', 'ready'], 'ready']);
  });
  it.each(['every time', 'after the wipe'] as const)('WP1-R5: a wipe finishes and leaves a runtime alone that a listener starts on stopped: %s', async (when) => {
    const { client, runtime } = await started();
    const restarts: Promise<string>[] = [];
    client.subscribe((s) => { if (s === 'stopped' && (when === 'every time' || runtime.workers.length === 2)) restarts.push(codeOf(client.start())); });
    await client.wallet.wipe();
    const codes = await Promise.all(restarts);
    expect(codes.at(-1)).toBe('accepted');
    // The start that comes while the wipe runs is refused, it does not take the place of the wipe.
    expect(codes.slice(0, -1)).toEqual(when === 'every time' ? ['already-booted'] : []);
    expect([client.state(), runtime.workers.map((w) => [w.ops(), w.terminated])]).toEqual(['ready', [[['boot'], true], [['wallet.wipe'], true], [['boot'], false]]]);
  });
  it('WP1-R5: a wipe whose worker does not go away rejects', async () => {
    const { client } = idle({ terminate: () => Promise.reject(new Error('lock still held')) });
    expect(await codeOf(client.wallet.wipe())).toBe('timeout');
    expect(client.state()).toBe('failed');
  });
});

describe('RT-C02: abort', () => {
  const calls: readonly [RuntimeOp, (c: RuntimeClient, s: AbortSignal) => Promise<unknown>][] = [
    ['engine.sync', (c, s) => c.port.sync({ chainId: 31337, signal: s, onProgress: () => undefined })],
    ['engine.proveTransfer', (c, s) => c.port.proveTransfer(transferReq({ signal: s }))],
    ['engine.proveUnshield', (c, s) => c.port.proveUnshield(unshieldReq({ signal: s }))],
    ['restore.scan', (c, s) => c.scan(31337, 0, () => Promise.resolve(), s)],
  ];
  it.each(calls)('RT-C02: abort during %s ends the worker and rejects once', async (op, call) => {
    const { client, runtime, states } = await started({ on: { [op]: () => NEVER } });
    const ac = new AbortController();
    const settled = vi.fn();
    const p = codeOf(call(client, ac.signal)).then((c) => { settled(); return c; });
    const queued = codeOf(client.port.walletAddress());
    await settle();
    expect(runtime.worker.ops()).toEqual(['boot', op]);
    ac.abort();
    ac.abort();
    expect(client.state()).toBe('stopped');
    expect([await p, await queued]).toEqual(['aborted', 'stopped']);
    await client.stop();
    expect([settled.mock.calls.length, runtime.worker.terminated, states]).toEqual([1, true, ['starting', 'ready', 'busy', 'stopped']]);
    await client.start();
    expect(await client.wallet.load(PAYER_0ZK)).toBe(PAYER_0ZK);
    expect(runtime.workers.map((w) => w.ops())).toEqual([['boot', op], ['boot', 'wallet.load']]);
  });
  it('RT-C02: an abort before the call or while it waits sends nothing and keeps the runtime', async () => {
    let release: () => void = () => undefined;
    const { client, runtime } = await started({ on: { 'engine.walletAddress': () => new Promise((r) => { release = () => r({ address: PAYER_0ZK }); }) } });
    expect(await codeOf(client.port.sync({ chainId: 31337, signal: AbortSignal.abort(), onProgress: () => undefined }))).toBe('aborted');
    const first = client.port.walletAddress();
    const ac = new AbortController();
    const waiting = codeOf(client.port.proveTransfer(transferReq({ signal: ac.signal })));
    await settle();
    ac.abort();
    expect(await waiting).toBe('aborted');
    release();
    expect(await first).toBe(PAYER_0ZK);
    await client.port.status();
    expect(runtime.worker.ops()).toEqual(['boot', 'engine.walletAddress', 'engine.status']);
  });
  it('RT-C02: an abort after the answer does nothing', async () => {
    const { client } = await started();
    const ac = new AbortController();
    await client.port.sync({ chainId: 31337, signal: ac.signal, onProgress: () => undefined });
    ac.abort();
    expect(client.state()).toBe('ready');
  });
});

describe('RT-C03: a runtime that breaks the protocol is ended', () => {
  const ok = (value: unknown): object => ({ t: 'res', ok: true, value });
  const cases: readonly [string, (r: FakeRuntime) => void][] = [
    ['no object', (r) => r.worker.send('ready')],
    ['unknown key', (r) => r.worker.reply(2, { ...ok({ address: PAYER_0ZK }), extra: 1 })],
    ['value of another op', (r) => r.worker.reply(2, ok({ scannedToBlock: 1 }))],
    ['unknown id', (r) => r.worker.reply(3, ok({ address: PAYER_0ZK }))],
    ['answer to the boot again', (r) => r.worker.reply(1, ok({ address: PAYER_0ZK }))],
    ['wrong epoch', (r) => r.worker.send({ p: 'ghostpay.railgun-runtime', v: 1, epoch: 'f'.repeat(32), id: 2, ...ok({ address: PAYER_0ZK }) })],
    ['event of another op', (r) => r.worker.reply(2, { t: 'evt', kind: 'progress', n: 1 })],
  ];
  it.each(cases)('RT-C03: %s', async (_name, send) => {
    const { client, runtime } = await started({ on: { 'engine.walletAddress': () => NEVER } });
    const p = codeOf(client.port.walletAddress());
    const queued = codeOf(client.port.status());
    await settle();
    send(runtime);
    expect([await p, await queued]).toEqual(['protocol', 'protocol']);
    expect(client.state()).toBe('failed');
    await client.stop();
    expect(runtime.worker.terminated).toBe(true);
    expect(client.state()).toBe('stopped');
  });
  it('RT-C03: a second answer to the same call', async () => {
    const { client, runtime } = await started();
    await client.port.walletAddress();
    runtime.worker.reply(2, ok({ address: PAYER_0ZK }));
    await settle();
    expect([client.state(), runtime.worker.terminated]).toEqual(['failed', true]);
  });
  it('RT-C03: an event after the answer and a message while nothing is open', async () => {
    const { client, runtime } = await started();
    await client.port.sync({ chainId: 31337, signal: signal(), onProgress: () => undefined });
    runtime.worker.reply(2, { t: 'evt', kind: 'progress', n: 1 });
    await settle();
    expect(client.state()).toBe('failed');
  });
  it('RT-C03: a fatal message ends every call with its code', async () => {
    const { client, runtime } = await started({ on: { 'engine.balances': () => NEVER } });
    const p = codeOf(client.port.balances({ chainId: 31337, token: TOKEN }));
    await settle();
    runtime.worker.reply(0, { t: 'fatal', code: 'store-write' });
    expect(await p).toBe('store-write');
    expect(client.state()).toBe('failed');
  });
  it.each(['busy', 'fatal'] as const)('RT-C03: the refusal %s is reported as fatal and ends the runtime', async (code) => {
    const { client, runtime } = await started({ on: { 'engine.balances': () => { throw new Refusal(code); } } });
    expect(await codeOf(client.port.balances({ chainId: 31337, token: TOKEN }))).toBe('fatal');
    expect([client.state(), runtime.worker.terminated]).toEqual(['failed', true]);
  });
  it('RT-C03: a message that cannot be read, and a port that cannot send', async () => {
    const a = await started();
    a.runtime.worker.app.onmessageerror?.(new MessageEvent('messageerror'));
    expect(a.client.state()).toBe('failed');
    const runtime = new FakeRuntime();
    const client = createRuntimeClient(runtime.options({ start: async () => {
      const i = await runtime.start();
      return { ...i, port: { postMessage: () => { throw new Error('closed'); }, onmessage: null, onmessageerror: null, start: () => undefined, close: () => undefined } };
    } }));
    expect(await codeOf(client.start())).toBe('protocol');
    expect(client.state()).toBe('failed');
  });
});

describe('RT-C05 and RT-C06: refused calls', () => {
  it('RT-C05: relayed fields and other chains are refused before any message', async () => {
    const { client, runtime } = await started();
    const fee = { token: TOKEN, amount: 1n, recipient: PAYEE_0ZK };
    const { port } = client;
    for (const f of [
      () => port.proveTransfer(transferReq({ broadcasterFee: fee })), () => port.proveUnshield(unshieldReq({ broadcasterFee: fee })), () => port.proveTransfer(transferReq({ minGasPrice: 0n })),
      () => port.proveUnshield(unshieldReq({ minGasPrice: 1n })), () => port.proveTransfer(transferReq({ sendWithPublicWallet: false })), () => port.estimateGas({ ...estimate('transfer', PAYEE_0ZK), sendWithPublicWallet: false }),
      () => port.sync({ chainId: 11155111, signal: signal(), onProgress: () => undefined }), () => port.balances({ chainId: 1, token: TOKEN }), () => port.proveTransfer(transferReq({ amount: -1n })),
      () => port.poiNodeStatus(1), () => client.activity(1), () => client.localState(1), () => client.scan(31337, -1, () => Promise.resolve()), () => port.artifacts({ nullifiers: 14, commitments: 1 }),
    ]) expect(await codeOf(f)).toBe('bad-request');
    expect(runtime.worker.ops()).toEqual(['boot']);
    expect(client.state()).toBe('ready');
  });
  it('RT-C06: every call before start and after stop rejects with stopped', async () => {
    const { client, runtime } = idle();
    const { port, wallet } = client;
    const all = [
      () => port.status(), () => port.walletAddress(), () => port.sync({ chainId: 31337, signal: signal(), onProgress: () => undefined }), () => port.balances({ chainId: 31337, token: TOKEN }),
      () => port.estimateGas(estimate('shield', PAYER_0ZK)), () => port.populateShield({ chainId: 31337, token: TOKEN, amount: 1n, recipient: PAYER_0ZK, from: DEPOSITOR }), () => port.proveTransfer(transferReq()),
      () => port.proveUnshield(unshieldReq()), () => port.artifacts({ nullifiers: 1, commitments: 2 }), () => port.poiNodeStatus(31337), () => client.verifier({}, ['1'], capturedProof(CAPTURE.transfer)),
      () => wallet.create(0), () => wallet.import({ mnemonic: seed(), creationBlock: 0, expectedAddress: null }), () => wallet.load(PAYER_0ZK), () => wallet.derive(seed()),
      () => client.activity(31337), () => client.localState(31337), () => client.scan(31337, 0, () => Promise.resolve()),
    ];
    for (const f of all) expect(await codeOf(f)).toBe('stopped');
    await client.start();
    const running = codeOf(client.port.status());
    await client.stop();
    expect(await running).toBe('stopped');
    for (const f of all) expect(await codeOf(f)).toBe('stopped');
    expect(runtime.workers.length).toBe(1);
  });
  it('RT-C06: a call while the runtime starts rejects with stopped', async () => {
    const { client } = idle({ on: { boot: () => NEVER } });
    const p = codeOf(client.start());
    await settle();
    expect(await codeOf(client.port.status())).toBe('stopped');
    await client.stop();
    expect(await p).toBe('stopped');
  });
});

describe('wallet', () => {
  it('create returns the address and the seed words as bytes', async () => {
    const { client } = await started();
    const { address, mnemonic } = await client.wallet.create(12);
    expect([address, new TextDecoder().decode(mnemonic)]).toEqual([PAYER_0ZK, SEED_TEXT]);
  });
  it('import and derive transfer the seed; a refused call wipes it', async () => {
    const { client, runtime } = await started();
    const words = [seed(), seed(), seed()] as const;
    expect(await client.wallet.import({ mnemonic: words[0], creationBlock: 4, expectedAddress: null })).toBe(PAYER_0ZK);
    expect(await client.wallet.derive(words[1])).toBe(PAYER_0ZK);
    expect(words.map((w) => w.byteLength > 0)).toEqual([false, false, true]);
    expect(runtime.worker.received[1]?.args).toMatchObject({ creationBlock: 4, expectedAddress: null });
    await client.stop();
    expect(await codeOf(client.wallet.derive(words[2]))).toBe('stopped');
    expect(words[2].every((b) => b === 0)).toBe(true);
  });
  it('a worker that names another wallet than the expected one is ended', async () => {
    for (const f of [(c: RuntimeClient) => c.wallet.load(PAYEE_0ZK), (c: RuntimeClient) => c.wallet.import({ mnemonic: seed(), creationBlock: 0, expectedAddress: PAYEE_0ZK })]) {
      const { client } = await started();
      expect(await codeOf(f(client))).toBe('wallet-mismatch');
      expect(client.state()).toBe('failed');
    }
  });
  it('wipe runs alone in a fresh worker that is not booted, also after a corrupt store', async () => {
    const a = await started();
    await a.client.wallet.wipe();
    expect(a.runtime.workers.map((w) => [w.ops(), w.terminated])).toEqual([[['boot'], true], [['wallet.wipe'], true]]);
    expect([a.client.state(), a.runtime.storeKeys.length]).toEqual(['stopped', 1]);
    const b = idle({ on: { boot: () => { throw new Refusal('store-corrupt'); } } });
    expect(await codeOf(b.client.start())).toBe('store-corrupt');
    await b.client.wallet.wipe();
    expect(b.runtime.worker.ops()).toEqual(['wallet.wipe']);
    expect(b.states).toEqual(['starting', 'failed', 'starting', 'stopped']);
  });
  it('a refused or unanswered wipe is an error', async () => {
    const a = idle({ on: { 'wallet.wipe': () => { throw new Refusal('store-locked'); } } });
    expect(await codeOf(a.client.wallet.wipe())).toBe('store-locked');
    expect(a.client.state()).toBe('failed');
    const b = idle({ on: { 'wallet.wipe': () => NEVER } }, { timeouts: { boot: 30 } });
    expect(await codeOf(b.client.wallet.wipe())).toBe('timeout');
  });
});

describe('recovery calls', () => {
  it('localState adds the fingerprint of the loaded wallet, or none', async () => {
    const { client } = await started();
    expect(await client.localState(31337)).toEqual({ walletLoaded: true, scannedToBlock: 1000, scannedAt: 1_800_000_000, scannedFromBlock: 0, walletFingerprint: await railgunWalletFingerprint(PAYER_0ZK) });
    const none = { walletLoaded: false, scannedToBlock: null, scannedAt: null, scannedFromBlock: null };
    const b = await started({ on: { 'restore.localState': () => ({ ...none, address: null }) } });
    expect(await b.client.localState(31337)).toEqual(none);
  });
  it('activity passes the range or null', async () => {
    const { client } = await started();
    expect(await client.activity(31337)).toEqual({ firstBlock: 5, lastBlock: 9, scannedFromBlock: 0 });
    const b = await started({ on: { 'engine.activity': () => null } });
    expect(await b.client.activity(31337)).toBeNull();
  });
  it('scan writes the checkpoints in order and waits for the last one', async () => {
    const { client } = await started();
    const seen: string[] = [];
    const to = await client.scan(31337, 3, async (b) => {
      seen.push(`start ${String(b)}`);
      await settle();
      seen.push(`end ${String(b)}`);
    });
    expect([to, seen]).toEqual([1000, ['start 4', 'end 4', 'start 1000', 'end 1000']]);
  });
  type End = (r: Rig, ac: AbortController) => void;
  const ends: readonly [string, string, End][] = [
    ['a refusal', 'rpc', (r) => r.runtime.worker.reply(2, { t: 'res', ok: false, code: 'rpc' })],
    ['a fatal message', 'store-write', (r) => r.runtime.worker.reply(0, { t: 'fatal', code: 'store-write' })],
    ['a stop', 'stopped', (r) => void r.client.stop()],
    ['an abort', 'aborted', (_r, ac) => ac.abort()],
  ];
  it.each(ends)('WP1-R1: %s in a scan starts no further checkpoint and waits for the one that runs', async (_name, want, stopIt) => {
    const rig = await started({ on: { 'restore.scan': (_a, c) => { for (const n of [5, 6, 7, 8]) c.event('checkpoint', n); return NEVER; } } });
    const log: string[] = [];
    let finish: () => void = () => undefined;
    const checkpoint = async (b: number): Promise<void> => {
      log.push(`start ${String(b)}`);
      await new Promise<void>((r) => { finish = r; });
      log.push(`end ${String(b)}`);
    };
    const ac = new AbortController();
    const p = codeOf(rig.client.scan(31337, 0, checkpoint, ac.signal)).then((c) => { log.push(`rejected ${c}`); });
    await settle();
    stopIt(rig, ac);
    await settle();
    expect(log).toEqual(['start 5']);
    finish();
    await p;
    await settle();
    expect(log).toEqual(['start 5', 'end 5', `rejected ${want}`]);
  });
  it('WP1-R1: the reason of the end stays when the write that still runs fails after it', async () => {
    const rig = await started({ on: { 'restore.scan': (_a, c) => { c.event('checkpoint', 5); return NEVER; } } });
    let fail: () => void = () => undefined;
    const p = codeOf(rig.client.scan(31337, 0, () => new Promise((_, reject) => { fail = () => reject(new Error('lost the lease')); })));
    await settle();
    void rig.client.stop();
    await settle();
    fail();
    expect(await p).toBe('stopped');
  });
  it.each(ends.filter(([name]) => name !== 'a refusal'))('WP1-R6: %s after the answer ends the wait for a checkpoint that hangs, after its time limit', async (_name, want, stopIt) => {
    const rig = await started({}, { timeouts: { checkpoint: 60 } });
    const ac = new AbortController();
    const calls: number[] = [];
    let release: () => void = () => undefined;
    const p = codeOf(rig.client.scan(31337, 0, (b) => { calls.push(b); return new Promise((r) => { release = r; }); }, ac.signal));
    await settle();
    // The worker has answered: the scan only waits for the write.
    expect([rig.client.state(), calls]).toEqual(['ready', [1]]);
    expect(await rig.client.port.walletAddress()).toBe(PAYER_0ZK);
    stopIt(rig, ac);
    expect(await p).toBe(want);
    // The write comes back late: the next checkpoint does not start.
    release();
    await settle();
    expect(calls).toEqual([1]);
    expect(rig.client.state()).toBe(want === 'aborted' ? 'ready' : want === 'stopped' ? 'stopped' : 'failed');
  });
  it('a checkpoint that fails ends the scan with its own error, during the scan and after it', async () => {
    const during = await started({ on: { 'restore.scan': (_a, c) => { c.event('checkpoint', 5); c.event('checkpoint', 6); return NEVER; } } });
    const seen: number[] = [];
    expect(await codeOf(during.client.scan(31337, 0, (b) => { seen.push(b); return Promise.reject(new Error('lost the lease')); }))).toBe('other:lost the lease');
    expect([seen, during.client.state()]).toEqual([[5], 'stopped']);
    const after = await started();
    expect(await codeOf(after.client.scan(31337, 0, async () => { await settle(); throw new Error('lost the lease'); }))).toBe('other:lost the lease');
    expect(after.client.state()).toBe('ready');
  });
});

// ------------------------------------------------------------------------------------------------ provider

const intent = (operation: Operation, amount: bigint, recipient: string): SettlementIntent => createIntent({
  providerId: 'railgun-v2', operation, submission: 'self-submission', chainId: 31337, asset: TOKEN, amount, recipient, createdAt: NOW, expiresAt: NOW + 600,
});
async function overRuntime(o: FakeRuntimeOptions = {}): Promise<Harness> {
  const { client } = await started(o);
  return harness({ wallet: o.wallet ?? 'payer', over: { port: client.port, verifier: client.verifier } });
}
const ctx: AuthorizeContext = { from: SUBMITTER };
type Proved = RuntimeValues['engine.proveTransfer'];
/** The honest answer of the fake runtime with one change. */
async function altered(kind: 'engine.proveTransfer' | 'engine.proveUnshield', f: (p: Proved) => Proved): Promise<FakeRuntimeOptions['on']> {
  const v = await (kind === 'engine.proveTransfer' ? fakePort().proveTransfer(transferReq()) : fakePort().proveUnshield(unshieldReq()));
  const honest = wire(v) as Proved;
  return { [kind]: () => f(honest) };
}
const output = (p: Proved, over: Partial<Proved['outputs'][number]>): Proved => ({ ...p, outputs: p.outputs.map((o, i) => (i === 0 ? { ...o, ...over } : o)) });
const OTHER_RANDOM = `0x${'ab'.repeat(16)}` as const;
const OTHER_HASH = `0x${'01'.repeat(32)}` as const;

describe('RT-C07: the provider refuses what a lying runtime returns', () => {
  it('RT-C07: honest answers are accepted for all three operations', async () => {
    const payer = await overRuntime();
    expect((await authorizeReviewed(payer, intent('deposit', 1_000_000n, PAYER_0ZK), { from: DEPOSITOR })).transactions.length).toBe(2);
    expect((await authorizeReviewed(await overRuntime(), intent('private-transfer', 250_000n, PAYEE_0ZK), ctx)).transactions.length).toBe(1);
    expect((await authorizeReviewed(await overRuntime({ wallet: 'payee' }), intent('withdrawal', 100_000n, EXIT), ctx)).transactions.length).toBe(1);
  });
  it('RT-C07: a transfer with another recipient, amount, random or nullifier', async () => {
    const run = async (f: (p: Proved) => Proved, i = intent('private-transfer', 250_000n, PAYEE_0ZK)): Promise<string> =>
      reason(authorizeReviewed(await overRuntime({ on: await altered('engine.proveTransfer', f) } as FakeRuntimeOptions), i, ctx));
    // The capture pays the payee 250000. For an intent to the own address or of another amount it is a lie.
    expect({
      recipient: await run((p) => p, intent('private-transfer', 250_000n, PAYER_0ZK)),
      amount: await run((p) => p, intent('private-transfer', 250_001n, PAYEE_0ZK)),
      noteValue: await run((p) => output(p, { value: '250001' })),
      random: await run((p) => output(p, { random: OTHER_RANDOM })),
      nullifier: await run((p) => ({ ...p, nullifiers: [OTHER_HASH] })),
      target: await run((p) => ({ ...p, transaction: { ...p.transaction, to: TOKEN } })),
    }).toEqual({
      recipient: 'RECIPIENT_MISMATCH', amount: 'AMOUNT_MISMATCH', noteValue: 'AMOUNT_MISMATCH', random: 'RECIPIENT_MISMATCH', nullifier: 'PORT_OUTPUT_INVALID', target: 'TARGET_MISMATCH',
    });
  });
  it('RT-C07: a withdrawal to another address or of another amount', async () => {
    const run = async (i: SettlementIntent): Promise<string> => reason(authorizeReviewed(await overRuntime({ wallet: 'payee' }), i, ctx));
    expect(await run(intent('withdrawal', 100_000n, SUBMITTER))).toBe('RECIPIENT_MISMATCH');
    expect(await run(intent('withdrawal', 100_001n, EXIT))).toBe('AMOUNT_MISMATCH');
  });
  it('RT-C07: a deposit with another note random', async () => {
    const honest = wire(await fakePort().populateShield({ chainId: 31337, token: TOKEN, amount: 1_000_000n, recipient: PAYER_0ZK, from: DEPOSITOR })) as object;
    const h = await overRuntime({ on: { 'engine.populateShield': () => ({ ...honest, random: OTHER_RANDOM }) } });
    expect(await reason(authorizeReviewed(h, intent('deposit', 1_000_000n, PAYER_0ZK), { from: DEPOSITOR }))).toBe('RECIPIENT_MISMATCH');
  });
  it('RT-C07: a prover that refuses its own proof', async () => {
    let calls = 0;
    const h = await overRuntime({ on: { 'prover.verify': async (a) => ({ valid: ++calls <= 3 && await capturedVerifier(JSON.parse(a.vkey), a.publicSignals, JSON.parse(a.proof) as never) }) } });
    expect(await reason(authorizeReviewed(h, intent('private-transfer', 250_000n, PAYEE_0ZK), ctx))).toBe('PROOF_INVALID');
  });
});

describe('RT-C08: settlement-provider conformance over the fake runtime', () => {
  it('RT-C08: the three-operation instance passes', async () => {
    const { provider } = await overRuntime();
    const r = await runProviderConformance(provider, {
      chainId: 31337, unsupportedChainId: 84532, asset: FIX, amount: 100_000n, recipient: PAYEE_0ZK, nowSeconds: NOW, acknowledged: [],
      recipients: { deposit: PAYER_0ZK, 'private-transfer': PAYEE_0ZK, withdrawal: EXIT },
    });
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(r.passed).toBe(true);
  });
});
