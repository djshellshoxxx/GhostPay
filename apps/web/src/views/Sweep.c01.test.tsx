// @vitest-environment jsdom
import type { Address, RpcClient } from '@ghostpay/chain-adapters';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadBlob } from '../components/Common';
import { notifyAppLock } from '../lib/appLock';
import { DEFAULT_SCAN_PRIVACY, SCAN_PRIVACY_KEY, type ScanPrivacySettings } from '../lib/scanPrivacy';
import type { ScanMatch } from '../lib/scanClient';
import { ServicesContext } from '../lib/services';
import { clearSession, generateSession } from '../lib/session';
import { DEFAULT_SETTINGS, SETTINGS_KEY } from '../lib/settings';
import { AppContext, beginSweepAttempt, resetSweepAttemptsForTests, type AppState } from '../state';
import { makeServices } from '../test/render';
import { Sweep } from './Sweep';

const CHAIN = 84532;
const STEALTH = '0x1111111111111111111111111111111111111111' as Address;
const TX_HASH: `0x${string}` = `0x${'aa'.repeat(32)}`;
const PRIVATE: ScanPrivacySettings = { ...DEFAULT_SCAN_PRIVACY, transport: 'local-proxy', endpoints: { [String(CHAIN)]: 'http://127.0.0.1:1/' }, requireProxy: true };

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  resetSweepAttemptsForTests();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  cleanup();
  clearSession();
});

function mountWithAttempt(options: { readonly rpcReady?: Promise<void> } = {}) {
  const calls: { method: string; params: readonly unknown[] }[] = [];
  let getRpcCalls = 0;
  const settingsRpc: RpcClient = {
    chainId: CHAIN,
    request: (method, params) => {
      calls.push({ method, params });
      return Promise.resolve(null);
    },
    blockNumber: () => Promise.resolve(0n),
    getBlock: () => Promise.resolve(null),
    getLogs: () => Promise.resolve([]),
  };
  const match = {
    chainId: CHAIN,
    stealthAddress: STEALTH,
    viaRouter: false,
    tagMatches: true,
    receipt: 'claimed',
    metadata: { kind: 'native' },
    announcement: {},
  } as unknown as ScanMatch;
  const app: AppState = {
    view: 'sweep',
    setView: () => undefined,
    settings: { ...DEFAULT_SETTINGS, rpcUrls: { [String(CHAIN)]: 'https://rpc.example/' } },
    updateSettings: () => true,
    session: generateSession(),
    fragment: undefined,
    setFragment: () => undefined,
    matches: [match],
    setMatches: () => undefined,
    sweepTarget: { match, chainId: CHAIN },
    selectForSweep: () => undefined,
    getRpc: () => {
      getRpcCalls += 1;
      return (options.rpcReady ?? Promise.resolve()).then(() => settingsRpc);
    },
    getSecondaryRpc: () => Promise.resolve(settingsRpc),
    announce: () => undefined,
  };
  beginSweepAttempt({
    chainId: CHAIN,
    owner: STEALTH,
    nonce: 0,
    expectedHash: TX_HASH,
    status: 'unknown-after-handoff',
  });
  const services = makeServices();
  render(
    <ServicesContext.Provider value={services}>
      <AppContext.Provider value={app}>
        <Sweep />
      </AppContext.Provider>
    </ServicesContext.Provider>,
  );
  return { calls, getRpcCalls: () => getRpcCalls };
}

const settle = async (): Promise<void> => {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};

describe('Sweep onCheckStatus cross-tab route & privacy guard', () => {
  it('refuses to call RPC or leak attempt.owner when another tab changes RPC URL before Check status', async () => {
    const m = mountWithAttempt();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, rpcUrls: { [String(CHAIN)]: 'https://other.example/' } }));

    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    await settle();

    expect(screen.getByText(/changed in another tab after this page opened/)).toBeTruthy();
    expect(m.getRpcCalls()).toBe(0);
    expect(m.calls).toEqual([]);
  });

  it('refuses to call RPC when another tab enables privatePathRequired before Check status', async () => {
    const m = mountWithAttempt();
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify(PRIVATE));

    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    await settle();

    expect(screen.getByText(/changed in another tab after this page opened/)).toBeTruthy();
    expect(m.getRpcCalls()).toBe(0);
    expect(m.calls).toEqual([]);
  });

  it('drops status check if scan privacy changes while getRpc is awaiting', async () => {
    let release!: () => void;
    const rpcReady = new Promise<void>((resolve) => { release = resolve; });
    const m = mountWithAttempt({ rpcReady });

    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    expect(m.getRpcCalls()).toBe(1);

    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify(PRIVATE));
    release();
    await settle();

    expect(screen.getByText(/changed in another tab after this page opened/)).toBeTruthy();
    expect(m.calls).toEqual([]);
  });
});

describe('Common downloadBlob app-lock blob URL revocation', () => {
  it('revokes pending blob URL immediately on app lock without double-revoking at timeout', () => {
    vi.useFakeTimers();
    let seq = 0;
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-${++seq}`);
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    downloadBlob('ghostpay-private-key.txt', new Blob(['secret'], { type: 'text/plain' }));
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).not.toHaveBeenCalled();

    notifyAppLock('idle');
    expect(revokeSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).toHaveBeenCalledWith('blob:test-1');

    // Timer was cleared; timeout and repeated locks do not double-revoke.
    vi.advanceTimersByTime(2000);
    notifyAppLock('idle');
    expect(revokeSpy).toHaveBeenCalledTimes(1);
  });

  it('unsubscribes app-lock listener once the 1000ms timer revokes the blob URL', () => {
    vi.useFakeTimers();
    let seq = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-${++seq}`);
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    downloadBlob('ghostpay-private-key.txt', new Blob(['secret'], { type: 'text/plain' }));
    vi.advanceTimersByTime(1000);
    expect(revokeSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).toHaveBeenCalledWith('blob:test-1');

    notifyAppLock('idle');
    expect(revokeSpy).toHaveBeenCalledTimes(1);
  });
});
