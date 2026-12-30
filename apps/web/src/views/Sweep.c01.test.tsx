// @vitest-environment jsdom
import type { Address, RpcClient } from '@ghostpay/chain-adapters';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

async function mountWithAttempt(options: { readonly rpcReady?: Promise<void>; readonly afterRead?: () => void } = {}) {
  const calls: { method: string; params: readonly unknown[] }[] = [];
  let getRpcCalls = 0;
  const settingsRpc: RpcClient = {
    chainId: CHAIN,
    request: (method, params) => {
      calls.push({ method, params });
      options.afterRead?.();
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
  await beginSweepAttempt({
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
    const m = await mountWithAttempt();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, rpcUrls: { [String(CHAIN)]: 'https://other.example/' } }));

    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    await settle();

    expect(screen.getByText(/changed in another tab after this page opened/)).toBeTruthy();
    expect(m.getRpcCalls()).toBe(0);
    expect(m.calls).toEqual([]);
  });

  it('refuses to call RPC when another tab changes only the second RPC before Check status', async () => {
    const m = await mountWithAttempt();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, rpcUrlsSecondary: { [String(CHAIN)]: 'https://other.example/' } }));

    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    await settle();

    expect(screen.getByText(/changed in another tab after this page opened/)).toBeTruthy();
    expect(m.getRpcCalls()).toBe(0);
    expect(m.calls).toEqual([]);
  });

  it('refuses to call RPC when another tab enables privatePathRequired before Check status', async () => {
    const m = await mountWithAttempt();
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify(PRIVATE));

    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    await settle();

    expect(screen.getByText(/changed in another tab after this page opened/)).toBeTruthy();
    expect(m.getRpcCalls()).toBe(0);
    expect(m.calls).toEqual([]);
  });

  it('stops before disclosing the owner nonce if the RPC path changes during receipt lookup', async () => {
    const m = await mountWithAttempt({ afterRead: () => {
      window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify(PRIVATE));
    } });
    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    await settle();
    expect(m.calls.map((call) => call.method)).toEqual(['eth_getTransactionReceipt']);
    expect(screen.getByText(/changed in another tab after this page opened/)).toBeTruthy();
  });

  it('drops status check if scan privacy changes while getRpc is awaiting', async () => {
    let release!: () => void;
    const rpcReady = new Promise<void>((resolve) => { release = resolve; });
    const m = await mountWithAttempt({ rpcReady });

    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    expect(m.getRpcCalls()).toBe(1);

    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify(PRIVATE));
    release();
    await settle();

    expect(screen.getByText(/changed in another tab after this page opened/)).toBeTruthy();
    expect(m.calls).toEqual([]);
  });
});
