// @vitest-environment jsdom
import { createClient, findChain, RpcHttpError } from '@ghostpay/chain-adapters';
import { act, cleanup, renderHook } from '@testing-library/react';
import { StrictMode, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPendingAppLockReason, notifyAppLock, runWithAppLockReason, subscribeAppLock, type AppLockReason } from './appLock';
import { clearSession, generateSession, subscribeSessionExpiryCheck, suspendSession } from './session';
import { scopeWalletRpc, useWalletPrivacy } from './useWalletPrivacy';
import { MOCK_ACCOUNT, MockWallet } from '../test/mockWallet';
import { mockRpc } from '../test/mockRpc';
import { recheckWallet, type WalletSession } from './wallet';

class EventWallet extends MockWallet {
  public readonly listeners = new Map<string, Set<() => void>>();
  public on(event: string, listener: () => void): void { const set = this.listeners.get(event) ?? new Set<() => void>(); set.add(listener); this.listeners.set(event, set); }
  public removeListener(event: string, listener: () => void): void { this.listeners.get(event)?.delete(listener); }
  public emit(event: string): void { for (const listener of [...(this.listeners.get(event) ?? [])]) listener(); }
  public count(): number { return [...this.listeners.values()].reduce((sum, set) => sum + set.size, 0); }
}
const session = (provider: MockWallet): WalletSession => ({ wallet: { id: 'fixture', name: 'Fixture', kind: 'injected', provider }, account: MOCK_ACCOUNT, chainId: 84532 });
beforeEach(clearSession);
afterEach(() => { cleanup(); clearSession(); vi.restoreAllMocks(); });

describe('view wallet privacy authority', () => {
  it('stops transaction lookups during retry backoff on lock, then lets a new scope check the same hash', async () => {
    const chain = findChain(84532)!;
    const methods: string[] = [];
    let retrying!: () => void;
    const backoff = new Promise<void>((resolve) => { retrying = resolve; });
    let wake!: () => void;
    const delay = new Promise<void>((resolve) => { wake = resolve; });
    const rpc = await createClient(chain, 'https://rpc.example.test', {
      transport: { send(_url, body) {
        const { id, method } = JSON.parse(body) as { id: number; method: string };
        methods.push(method);
        if (methods.length === 2) return Promise.reject(new RpcHttpError(503));
        return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'eth_chainId' ? '0x14a34' : null }));
      } },
      sleep: () => { retrying(); return delay; },
    });
    const hook = renderHook(() => useWalletPrivacy(undefined, vi.fn()));
    const check = () => scopeWalletRpc(rpc, hook.result.current.capture())
      .request('eth_getTransactionByHash', [`0x${'a'.repeat(64)}`]);
    const pending = check();
    await backoff;
    act(() => { notifyAppLock('manual'); });
    wake();
    await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
    expect(methods).toEqual(['eth_chainId', 'eth_getTransactionByHash']);
    await expect(check()).resolves.toBeNull();
    expect(methods.slice(2)).toEqual(['eth_chainId', 'eth_getTransactionByHash']);
  });
  it('forwards request cancellation and aborts the remaining in-flight reads on unmount', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const rpc = mockRpc(84532, () => undefined);
    const hook = renderHook(() => useWalletPrivacy(undefined, vi.fn()));
    const scoped = scopeWalletRpc({
      ...rpc,
      request: (_method, _params, signal) => {
        signals.push(signal);
        return new Promise(() => { /* A custom client may never respond. */ });
      },
    }, hook.result.current.capture());
    const caller = new AbortController();
    const first = scoped.request('eth_call', [], caller.signal);
    const second = scoped.request('eth_blockNumber', []);
    caller.abort();
    expect(signals.map((signal) => signal?.aborted)).toEqual([true, false]);
    await expect(first).rejects.toMatchObject({ code: 'ABORTED' });
    hook.unmount();
    expect(signals[1]?.aborted).toBe(true);
    await expect(second).rejects.toMatchObject({ code: 'ABORTED' });
  });
  it('permits current RPC reads and refuses every RPC method after the captured view is locked', async () => {
    const hash = `0x${'1'.repeat(64)}`;
    const rpc = mockRpc(84532, (method) => method === 'eth_getLogs' ? []
      : method === 'eth_getBlockByNumber' ? { hash, parentHash: hash } : '0x1');
    const hook = renderHook(() => useWalletPrivacy(undefined, vi.fn()));
    const scoped = scopeWalletRpc(rpc, hook.result.current.capture());
    const reads = [
      () => scoped.request('eth_call', []),
      () => scoped.blockNumber(),
      () => scoped.getBlock(1n),
      () => scoped.getLogs({ address: MOCK_ACCOUNT, topics: [], fromBlock: 0n, toBlock: 1n }),
    ];
    for (const read of reads) await read();
    expect(rpc.calls).toHaveLength(4);
    act(() => { notifyAppLock('manual'); });
    for (const read of reads) await expect(read()).rejects.toThrow();
    expect(rpc.calls).toHaveLength(4);
  });
  it('discards a current RPC response when its presentation lease was revoked while awaiting it', async () => {
    let release!: (value: unknown) => void;
    const held = new Promise<unknown>((resolve) => { release = resolve; });
    const rpc = mockRpc(84532, () => held);
    const hook = renderHook(() => useWalletPrivacy(undefined, vi.fn()));
    const pending = scopeWalletRpc(rpc, hook.result.current.capture()).request('eth_call', []);
    act(() => { notifyAppLock('idle'); });
    release('private response');
    await expect(pending).rejects.toThrow();
    expect(rpc.calls).toHaveLength(1);
  });
  it.each(['accountsChanged', 'chainChanged', 'disconnect'])('revokes on %s and removes listeners synchronously', (event) => {
    const provider = new EventWallet(); const wallet = session(provider); const invalidated = vi.fn();
    const hook = renderHook(() => useWalletPrivacy(wallet, invalidated));
    const scope = hook.result.current.capture();
    expect(provider.count()).toBe(3);
    act(() => { provider.emit(event); });
    expect(scope.signal.aborted).toBe(true); expect(() => scope.assertCurrent()).toThrow();
    expect(provider.count()).toBe(0); expect(invalidated).toHaveBeenCalledTimes(1);
    expect(invalidated).toHaveBeenCalledWith('wallet');
  });
  it.each([
    ['app lock', () => { notifyAppLock('manual'); }],
    ['session clear', clearSession],
    ['session suspension', suspendSession],
  ] as const)('invalidates pending connections on %s', (_name, invalidate) => {
    const invalidated = vi.fn(); const hook = renderHook(() => useWalletPrivacy(undefined, invalidated));
    const scope = hook.result.current.begin(); act(invalidate);
    expect(scope.signal.aborted).toBe(true); expect(() => scope.assertCurrent()).toThrow(); expect(invalidated).toHaveBeenCalledTimes(1);
    expect(invalidated).toHaveBeenCalledWith('context');
  });
  it('routes synchronous suspendSession notifications to onIdleLock during an idle app lock, and to onInvalidate on manual lock', () => {
    const idleInvalidated = vi.fn();
    const idleLock = vi.fn();
    const idleHook = renderHook(() => useWalletPrivacy(undefined, idleInvalidated, idleLock));
    const idleScope = idleHook.result.current.begin();
    act(() => {
      runWithAppLockReason('idle', () => {
        suspendSession();
        notifyAppLock('idle');
      });
    });
    expect(idleScope.signal.aborted).toBe(true);
    expect(() => idleScope.assertCurrent()).toThrow();
    expect(idleLock).toHaveBeenCalledTimes(1);
    expect(idleInvalidated).not.toHaveBeenCalled();
    expect(getPendingAppLockReason()).toBeUndefined();

    // A scope opened synchronously before the app-lock broadcast is still revoked, and standalone/consecutive idle locks fire once each.
    let directReason: AppLockReason | undefined;
    const directInvalidated = vi.fn();
    const directLock = vi.fn(() => { directReason = getPendingAppLockReason(); });
    renderHook(() => useWalletPrivacy(undefined, directInvalidated, directLock));
    act(() => {
      notifyAppLock('idle');
      notifyAppLock('idle');
    });
    expect(directReason).toBe('idle');
    expect(directLock).toHaveBeenCalledTimes(2);
    expect(directInvalidated).not.toHaveBeenCalled();
    expect(getPendingAppLockReason()).toBeUndefined();

    // A synchronous session change triggered by another listener during notifyAppLock('idle') must fail closed to onInvalidate.
    const broadcastInvalidated = vi.fn();
    const broadcastLock = vi.fn();
    let cleared = false;
    const stopMutator = subscribeAppLock(() => {
      if (!cleared) {
        cleared = true;
        clearSession();
      }
    });
    try {
      renderHook(() => useWalletPrivacy(undefined, broadcastInvalidated, broadcastLock));
      act(() => {
        notifyAppLock('idle');
        notifyAppLock('idle');
      });
    } finally {
      stopMutator();
    }
    expect(broadcastInvalidated).toHaveBeenCalledTimes(1);
    expect(broadcastLock).toHaveBeenCalledTimes(2);
    expect(getPendingAppLockReason()).toBeUndefined();

    const manualInvalidated = vi.fn();
    const manualLock = vi.fn();
    renderHook(() => useWalletPrivacy(undefined, manualInvalidated, manualLock));
    act(() => {
      runWithAppLockReason('manual', () => {
        suspendSession();
        notifyAppLock('manual');
      });
    });
    expect(manualInvalidated).toHaveBeenCalled();
    expect(manualLock).not.toHaveBeenCalled();
    expect(getPendingAppLockReason()).toBeUndefined();

    expect(() => {
      runWithAppLockReason('unexpected' as unknown as AppLockReason, () => {
        expect(getPendingAppLockReason()).toBe('manual');
        throw new Error('boom');
      });
    }).toThrow('boom');
    expect(getPendingAppLockReason()).toBeUndefined();
  });
  it('revokes a request-only wallet as soon as a recheck reports another account', async () => {
    const wallet = session(new MockWallet({ lieAboutAccounts: true }));
    const invalidated = vi.fn();
    const hook = renderHook(() => useWalletPrivacy(wallet, invalidated));
    const scope = hook.result.current.capture();
    await act(async () => { await expect(recheckWallet(wallet)).rejects.toThrow(); });
    expect(invalidated).toHaveBeenCalledOnce();
    expect(invalidated).toHaveBeenCalledWith('wallet');
    expect(scope.signal.aborted).toBe(true);
    expect(() => scope.assertCurrent()).toThrow();
  });
  it('rejects an old callback when synchronous expiry clears keys before a new lease can be captured', () => {
    generateSession();
    const invalidated = vi.fn();
    const hook = renderHook(() => useWalletPrivacy(undefined, invalidated));
    const old = hook.result.current.capture();
    let expired = false;
    const stop = subscribeSessionExpiryCheck(() => {
      if (!expired) { expired = true; clearSession(); }
    });
    act(() => { expect(() => hook.result.current.capture()).toThrow(); });
    stop();
    expect(invalidated).toHaveBeenCalledOnce();
    expect(old.signal.aborted).toBe(true);
    expect(() => old.assertCurrent()).toThrow();
    expect(() => hook.result.current.capture().assertCurrent()).not.toThrow();
  });
  it('rejects a captured begin after unmount and does not revive a scope', () => {
    const invalidated = vi.fn(); const hook = renderHook(() => useWalletPrivacy(undefined, invalidated));
    const begin = hook.result.current.begin; const scope = begin(); hook.unmount();
    expect(scope.signal.aborted).toBe(true); expect(() => begin()).toThrow(); expect(invalidated).not.toHaveBeenCalled();
  });
  it('replaces an earlier pending connection without allowing it to regain authority', () => {
    const hook = renderHook(() => useWalletPrivacy(undefined, vi.fn()));
    const first = hook.result.current.begin(); const second = hook.result.current.begin();
    expect(first.signal.aborted).toBe(true); expect(() => first.assertCurrent()).toThrow(); expect(() => second.assertCurrent()).not.toThrow();
  });
  it('keeps one live subscription in Strict Mode and removes it at unmount', () => {
    const provider = new EventWallet(); const wallet = session(provider);
    const hook = renderHook(() => useWalletPrivacy(wallet, vi.fn()), { wrapper: ({ children }: { readonly children: ReactNode }) => <StrictMode>{children}</StrictMode> });
    expect(provider.count()).toBe(3); expect(() => hook.result.current.capture().assertCurrent()).not.toThrow();
    hook.unmount(); expect(provider.count()).toBe(0);
  });
  it.each(['throws', 'emits'] as const)('cleans up when provider registration %s synchronously', (kind) => {
    const provider = new EventWallet(); const on = provider.on.bind(provider);
    provider.on = (event, listener) => { on(event, listener); if (event === 'chainChanged') { if (kind === 'throws') throw new Error('fixture'); listener(); } };
    const invalidated = vi.fn(); const wallet = session(provider);
    renderHook(() => useWalletPrivacy(wallet, invalidated));
    expect(invalidated).toHaveBeenCalledTimes(1); expect(provider.count()).toBe(0);
  });
  it('makes orphaned callbacks inert when provider removal fails', () => {
    const provider = new EventWallet(); const wallet = session(provider); const invalidated = vi.fn();
    provider.removeListener = () => { throw new Error('fixture removal failure'); };
    const hook = renderHook(() => useWalletPrivacy(wallet, invalidated)); hook.unmount();
    act(() => { provider.emit('disconnect'); notifyAppLock('manual'); });
    expect(invalidated).not.toHaveBeenCalled();
  });
});
