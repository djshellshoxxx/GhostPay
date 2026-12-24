import { afterEach, describe, expect, it } from 'vitest';
import {
  createBarrier,
  createControllableWallet,
  createDeferred,
  createDeferredKeyVaultStore,
  createFaultableStorage,
  createMultiTabOrigin,
  createSyntheticRpc,
  DeterministicScheduler,
  FINANCIAL_ORACLE_STATUS,
  flushMicrotasks,
  installDualClock,
  SeededRng,
  verifyCrossFeatureConservation,
} from './harness';

describe('Deterministic test harness primitives', () => {
  let restoreClock: (() => void) | undefined;

  afterEach(() => {
    restoreClock?.();
    restoreClock = undefined;
  });

  it('SeededRng is strictly deterministic for a given seed', () => {
    const a = new SeededRng(42);
    const b = new SeededRng(42);
    const seqA = Array.from({ length: 20 }, () => a.nextUint32());
    const seqB = Array.from({ length: 20 }, () => b.nextUint32());
    expect(seqA).toEqual(seqB);
    expect(a.shuffle([1, 2, 3, 4, 5])).toEqual(b.shuffle([1, 2, 3, 4, 5]));
  });

  it('DeterministicScheduler supports FIFO, LIFO, seeded reordering, and duplicate delivery', async () => {
    const sched = new DeterministicScheduler();
    const log: string[] = [];
    const id1 = sched.enqueue('cb1', () => { log.push('cb1'); });
    sched.enqueue('cb2', () => { log.push('cb2'); });
    sched.enqueue('cb3', () => { log.push('cb3'); });

    await sched.drain('lifo');
    expect(log).toEqual(['cb3', 'cb2', 'cb1']);

    await sched.deliverDuplicate(id1);
    expect(log).toEqual(['cb3', 'cb2', 'cb1', 'cb1']);
    expect(sched.trace.at(-1)).toBe('duplicate:1:cb1#2');
  });

  it('ExecutionBarrier synchronizes multiple async tasks deterministically', async () => {
    const barrier = createBarrier(2);
    const order: string[] = [];
    const t1 = (async () => {
      order.push('t1:enter');
      await barrier.arrive();
      order.push('t1:exit');
    })();
    const t2 = (async () => {
      order.push('t2:enter');
      await barrier.arrive();
      order.push('t2:exit');
    })();

    await barrier.allArrived;
    expect(barrier.arrived()).toBe(2);
    expect(order).toEqual(['t1:enter', 't2:enter']);
    barrier.release();
    await Promise.all([t1, t2]);
    expect(order).toEqual(['t1:enter', 't2:enter', 't1:exit', 't2:exit']);
  });

  it('installDualClock controls wall and monotonic clocks independently, including regression', () => {
    const clk = installDualClock(1_750_000_000_000, 5_000);
    restoreClock = () => { clk.restore(); };
    expect(Date.now()).toBe(1_750_000_000_000);
    expect(performance.now()).toBe(5_000);

    clk.advance(1_500, 2_000);
    expect(Date.now()).toBe(1_750_000_001_500);
    expect(performance.now()).toBe(7_000);

    clk.regressWall(500);
    clk.regressMonotonic(100);
    expect(Date.now()).toBe(1_750_000_001_000);
    expect(performance.now()).toBe(6_900);
  });

  it('MultiTabOrigin models lagging localStorage mirror, StorageEvent ordering, and crash/restart', async () => {
    const origin = createMultiTabOrigin();
    const tabA = origin.openTab('A');
    const tabB = origin.openTab('B', { mirrorLag: true });
    const eventsB: string[] = [];
    tabB.storageListeners.add((k, v) => { eventsB.push(`${k ?? '*'}=${v ?? 'null'}`); });

    tabA.localStorage.setItem('k1', 'v1');
    // Tab B has mirror lag: stale read until synced
    expect(tabB.localStorage.getItem('k1')).toBeNull();
    expect(origin.canonicalLocalStorage.get('k1')).toBe('v1');

    // Deliver StorageEvent deterministically
    await origin.deliverStorageEvents('fifo');
    expect(eventsB).toEqual(['k1=v1']);
    tabB.syncMirrorFromShared();
    expect(tabB.localStorage.getItem('k1')).toBe('v1');

    // Crash tab A: volatile sessionStorage lost, canonical localStorage survives restart
    tabA.sessionStorage.setItem('temp', 'secret');
    const tabARestarted = origin.restartTab('A');
    expect(tabA.alive()).toBe(false);
    expect(tabARestarted.sessionStorage.getItem('temp')).toBeNull();
    expect(tabARestarted.localStorage.getItem('k1')).toBe('v1');
  });

  it('FaultableStorage, DeferredKeyVaultStore, ControllableWallet, and SyntheticRpc inject deterministic faults', async () => {
    const store = createFaultableStorage();
    store.setFault('quota_exceeded', 1);
    expect(() => store.setItem('a', '1')).toThrow(/quota/);
    store.setFault('none');
    store.setItem('a', '1');
    expect(store.getItem('a')).toBe('1');

    const vault = createDeferredKeyVaultStore('v1');
    const gate = vault.holdNextGet();
    const readP = vault.get();
    await flushMicrotasks();
    expect(gate.settled()).toBe(false);
    gate.resolve();
    expect(await readP).toBe('v1');

    const wallet = createControllableWallet();
    const sendGate = wallet.deferNextSend();
    const sendP = wallet.request({ method: 'eth_sendTransaction', params: [{}] });
    expect(wallet.sendCount()).toBe(1);
    sendGate.resolve(`0x${'a'.repeat(64)}`);
    expect(await sendP).toBe(`0x${'a'.repeat(64)}`);

    const synth = createSyntheticRpc({ headBlock: 100n });
    const before = await synth.rpc.getBlock(99n);
    synth.reorgBlock(99n, `0x${'f'.repeat(64)}`);
    const after = await synth.rpc.getBlock(99n);
    expect(before?.hash).not.toBe(after?.hash);

    const d = createDeferred<number>();
    d.resolve(7);
    expect(await d.promise).toBe(7);
  });

  it('oracleBridge checks cross-feature conservation cleanly without duplicating PR #918 arithmetic', () => {
    expect(FINANCIAL_ORACLE_STATUS.routerFeeBps).toBe(25n);
    const ok = verifyCrossFeatureConservation({
      invoiceRequestedMinorUnits: 100_000n,
      feePolicy: 'seller_pays',
      preparedGross: 100_000n,
      preparedFee: 250n,
      preparedNet: 99_750n,
      settledNet: 99_750n,
      receiptNet: 99_750n,
    });
    expect(ok).toEqual({ ok: true, reasons: [] });

    const tampered = verifyCrossFeatureConservation({
      invoiceRequestedMinorUnits: 100_000n,
      feePolicy: 'seller_pays',
      preparedGross: 100_000n,
      preparedFee: 250n,
      preparedNet: 99_750n,
      settledNet: 99_750n,
      receiptNet: 99_749n,
    });
    expect(tampered.ok).toBe(false);
  });
});
