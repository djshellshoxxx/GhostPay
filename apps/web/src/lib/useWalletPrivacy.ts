import { useCallback, useLayoutEffect, useRef } from 'react';
import { withSignal, type RpcClient } from '@ghostpay/chain-adapters';
import { getPendingAppLockReason, isAppLockBroadcasting, subscribeAppLock } from './appLock';
import { UserFacingError } from './errors';
import { revokePrivacyReveal } from './privacyMode';
import { captureActiveSessionVersionGuard, subscribeSession } from './session';
import { observeConnectedWallet, type WalletSession } from './wallet';

export interface WalletPrivacyScope {
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
}

export type WalletPrivacyInvalidation = 'wallet' | 'context';

/** A captured presentation lease also bounds every follow-up read from its RPC client. */
export function scopeWalletRpc(rpc: RpcClient, scope: WalletPrivacyScope): RpcClient {
  // Stop in-flight reads and transport retries as soon as this view loses authority.
  // Other views may still use the original cached client.
  const bound = withSignal(rpc, scope.signal);
  const run = async <T,>(operation: () => Promise<T>): Promise<T> => {
    scope.assertCurrent();
    const result = await operation();
    scope.assertCurrent();
    return result;
  };
  return {
    chainId: rpc.chainId,
    request: (method, params, signal) => run(() => bound.request(method, params, signal)),
    blockNumber: () => run(() => bound.blockNumber()),
    getBlock: (number) => run(() => bound.getBlock(number)),
    getLogs: (filter) => run(() => bound.getLogs(filter)),
  };
}

/** View authority only: no keys, history storage, provider requests or broadcast outcomes are erased here. */
export function useWalletPrivacy(
  wallet: WalletSession | undefined,
  onInvalidate: (cause: WalletPrivacyInvalidation) => void,
  onIdleLock?: () => void,
): {
  readonly capture: () => WalletPrivacyScope;
  readonly begin: () => WalletPrivacyScope;
  readonly invalidate: () => void;
} {
  const mounted = useRef(false);
  const revision = useRef(0);
  const operation = useRef(new AbortController());
  const latest = useRef(onInvalidate);
  latest.current = onInvalidate;
  const latestIdleLock = useRef(onIdleLock);
  latestIdleLock.current = onIdleLock;

  const rotate = useCallback((): void => {
    revision.current++;
    const previous = operation.current;
    operation.current = new AbortController();
    previous.abort();
  }, []);
  const invalidate = useCallback((cause: WalletPrivacyInvalidation = 'context'): void => {
    if (!mounted.current) return;
    rotate();
    // An account, network or provider change also ends a temporary privacy reveal (#286 item 1).
    if (cause === 'wallet') revokePrivacyReveal();
    latest.current(cause);
  }, [rotate]);
  const capture = useCallback((): WalletPrivacyScope => {
    // Expiry can revoke this hook synchronously, even when it leaves an empty session.
    // Capture the presentation lease first so an old callback cannot acquire the next generation.
    const expected = revision.current;
    const controller = operation.current;
    const assertSession = captureActiveSessionVersionGuard();
    const assertCurrent = (): void => {
      assertSession();
      if (!mounted.current || revision.current !== expected || controller.signal.aborted) {
        throw new UserFacingError({ key: 'error.wallet.theWalletAccountNetworkOrProviderChangedReconnectAndReview' });
      }
    };
    assertCurrent();
    return { signal: controller.signal, assertCurrent };
  }, []);
  const begin = useCallback((): WalletPrivacyScope => {
    // A retained callback must not revive a disposed view or replace a newer pending connection.
    capture().assertCurrent();
    rotate();
    return capture();
  }, [capture, rotate]);

  useLayoutEffect(() => {
    mounted.current = true;
    if (operation.current.signal.aborted) operation.current = new AbortController();
    let idleLockSeenFromSession = false;
    let resetToken = 0;
    const clearSeen = (): void => {
      idleLockSeenFromSession = false;
      resetToken++;
    };
    const runIdleLock = (): void => {
      if (!mounted.current) return;
      rotate();
      latestIdleLock.current?.();
    };
    const unLock = subscribeAppLock((reason) => {
      if (reason === 'idle' && latestIdleLock.current !== undefined) {
        if (idleLockSeenFromSession) {
          clearSeen();
          if (mounted.current) rotate();
          return;
        }
        runIdleLock();
        return;
      }
      clearSeen();
      invalidate();
    });
    const unSession = subscribeSession(() => {
      if (getPendingAppLockReason() === 'idle' && !isAppLockBroadcasting() && latestIdleLock.current !== undefined) {
        idleLockSeenFromSession = true;
        const token = ++resetToken;
        queueMicrotask(() => {
          if (resetToken === token) idleLockSeenFromSession = false;
        });
        runIdleLock();
        return;
      }
      clearSeen();
      invalidate();
    });
    return () => {
      mounted.current = false;
      clearSeen();
      revision.current++;
      operation.current.abort();
      unLock(); unSession();
    };
  }, [invalidate, rotate]);

  useLayoutEffect(() => {
    if (wallet === undefined) return;
    let active = true;
    let stop = (): void => undefined;
    const changed = (): void => {
      if (!active || !mounted.current) return;
      active = false;
      stop();
      invalidate('wallet');
    };
    try {
      stop = observeConnectedWallet(wallet, changed);
      if (!active) stop(); // A provider may synchronously emit while registering a listener.
    } catch { changed(); }
    return () => {
      active = false;
      stop();
      rotate();
    };
  }, [wallet, invalidate, rotate]);

  return { capture, begin, invalidate };
}
