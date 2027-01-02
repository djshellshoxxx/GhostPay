// @vitest-environment jsdom
import { CHAINS, type Hex } from '@ghostpay/chain-adapters';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as lifecycle from '../lib/privateScanLifecycle';
import type { ReconciliationVaultStore } from '../lib/reconciliationVault';
import * as scanClient from '../lib/scanClient';
import type { Services } from '../lib/services';
import { clearSession, generateSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { blockHash, chainWithLogs } from '../test/mockChain';
import { makeServices, renderApp } from '../test/render';

const primary = 'https://rpc.test/path';
const secondary = 'https://second.test/path';
const cursor = { nextBlock: 100n, last: { number: 99n, hash: blockHash(99) as Hex } };

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({
    rpcUrls: { '84532': primary }, rpcUrlsSecondary: { '84532': secondary },
  }));
  generateSession();
});
afterEach(() => { clearSession(); vi.restoreAllMocks(); });

async function lateCheckpoint(value: string, matches: readonly scanClient.ScanMatch[] = []) {
  const records = new Map<string, string>();
  const store: ReconciliationVaultStore = {
    read: (key) => Promise.resolve(records.get(key) ?? null),
    compareAndSwap: (key, expected, next, guard) => {
      guard();
      if ((records.get(key) ?? null) !== expected) return Promise.resolve(false);
      records.set(key, next);
      return Promise.resolve(true);
    },
  };
  const open = vi.spyOn(lifecycle, 'openCurrentPrivateScanVault');
  const run = vi.spyOn(scanClient, 'runScan');
  const createRpc = vi.fn<Services['createRpc']>(() => Promise.resolve(withManifestChain(chainWithLogs(84532, 500, []))));
  const fetchFn = vi.fn<Services['fetchFn']>();
  renderApp(makeServices({
    chains: CHAINS.filter((chain) => chain.chainId === 84532),
    loadManifest: (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id), trust: 'unsigned-dev', warning: 'UNSIGNED DEV MANIFEST: test.' }),
    createRpc, fetchFn, privateScanStore: store,
  }));
  fireEvent.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Scan and receive' }));
  const start = screen.getByRole<HTMLButtonElement>('button', { name: 'Start scan' });
  await waitFor(() => expect(start.disabled).toBe(false));
  const input = screen.getByLabelText<HTMLInputElement>('Start block');
  fireEvent.change(input, { target: { value } });

  // A second tab saves its first checkpoint in this exact scope without notifying the open form.
  const peer = await lifecycle.openCurrentPrivateScanVault(open.mock.calls[0]![0], store, () => undefined);
  try {
    expect(await peer.load()).toBeUndefined();
    await peer.save({ cursor, startBlock: 0n, matches });
  } finally { peer.lock(); }
  expect(screen.queryByLabelText('Resume from checkpoint')).toBeNull();
  const write = vi.spyOn(store, 'compareAndSwap');
  const auto = screen.getByLabelText<HTMLInputElement>(/Keep checking for new payments/);
  const expectNoDispatch = (): void => {
    expect(createRpc).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  };
  const resume = async (): Promise<void> => {
    const roles = ['Scan RPC: https://rpc.test', 'Second RPC: https://second.test'];
    expect(within(screen.getByRole('list', { name: 'RPC privacy' })).getAllByRole('listitem').map((item) => item.textContent)).toEqual(roles);
    expect(screen.getByRole('button', { name: 'Start scan', description: 'RPC privacy ' + roles.join(' ') })).toBe(start);
    expectNoDispatch();
    fireEvent.click(start);
    if (matches.length === 0) {
      await screen.findByText(/Finished\./);
    } else {
      // This RPC fixture has no logs. It must not report the saved observation as verified.
      await screen.findByText(/1 saved payment observations were not re-checked in this run/);
      expect(screen.queryByText(/Finished\./)).toBeNull();
      expect(run.mock.calls[0]![0].replayBlocks).toEqual([20n]);
      expect(run.mock.calls[0]![0].replayExpected).toEqual([{ blockNumber: 20n, id: matches[0]!.announcement.id }]);
    }
    expect(createRpc.mock.calls.map(([, url]) => url)).toEqual([primary, secondary]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![0].cursor).toEqual(cursor);
  };
  return { store, start, input, auto, expectNoDispatch, resume, open, run, createRpc, fetchFn, write };
}

describe('Scan contact disclosure when a private checkpoint appears after render', () => {
  it.each(['not-a-block', '1234567890123456'])('requires a new Start when %j showed no destinations', async (value) => {
    const { start, input, auto, expectNoDispatch, resume } = await lateCheckpoint(value);
    fireEvent.click(auto);
    expect(auto.checked).toBe(true);
    expect(screen.queryByRole('list', { name: 'RPC privacy' })).toBeNull();
    expect(start.hasAttribute('aria-describedby')).toBe(false);
    fireEvent.click(start);
    await waitFor(() => expect(start.getAttribute('aria-disabled')).toBeNull());
    expect(start.disabled).toBe(false);
    expectNoDispatch();
    expect(auto.checked).toBe(false);
    expect(input.value).toBe(value);
    expect(screen.getByLabelText<HTMLInputElement>('Resume from checkpoint').checked).toBe(true);
    const status = screen.getByTestId('private-scan-state').textContent;
    expect(status).toContain('Saved scan history is available');
    expect(status).toContain('Last durably completed block: 99');
    await resume();
  });

  // An empty field is a valid start (the router deployment block), so the page must name the providers for it too.
  it.each(['17', ''])('resumes on the first Start when %j already disclosed both providers', async (value) => {
    const { resume } = await lateCheckpoint(value);
    await resume();
  });

  const match: scanClient.ScanMatch = {
    chainId: 84532,
    stealthAddress: `0x${'78'.repeat(20)}`,
    announcement: {
      schemeId: 1n, stealthAddress: `0x${'78'.repeat(20)}`, caller: `0x${'34'.repeat(20)}`,
      ephemeralPublicKey: '0x0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
      metadata: '0x01', blockNumber: 20n, blockHash: blockHash(20) as Hex, logIndex: 1,
      transactionHash: `0x${'bc'.repeat(32)}`, blockTimestamp: '1800000000', id: `${blockHash(20)}:1`,
    },
    metadata: undefined, viaRouter: true, tagMatches: true, receipt: 'verified',
  };

  it('pauses for replayDisclosure when a late checkpoint introduces saved matches on a valid start', async () => {
    const { start, auto, expectNoDispatch, resume } = await lateCheckpoint('', [match]);
    fireEvent.click(auto);
    fireEvent.click(start);
    await waitFor(() => expect(start.getAttribute('aria-disabled')).toBeNull());
    expectNoDispatch();
    expect(auto.checked).toBe(false);
    expect(screen.getByText(/Resuming rechecks saved payments\./)).toBeTruthy();
    await resume();
  });

  it('pauses an automatic check before replaying a block newly saved in another tab', async () => {
    const { store, auto, resume, open, run, createRpc, fetchFn, write, expectNoDispatch } = await lateCheckpoint('');
    await resume();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const timers = vi.spyOn(window, 'setTimeout');
    fireEvent.click(auto);
    const tick = timers.mock.calls.find(([, delay]) => delay !== undefined && delay >= 60_000 && delay <= 90_000)?.[0];
    if (typeof tick !== 'function') throw new Error('Missing automatic scan timer');
    const peer = await lifecycle.openCurrentPrivateScanVault(open.mock.calls[0]![0], store, () => undefined);
    try {
      const saved = await peer.load();
      if (saved === undefined) throw new Error('Missing saved checkpoint');
      await peer.save({ ...saved, matches: [match] });
    } finally { peer.lock(); }
    for (const spy of [run, createRpc, fetchFn, write]) spy.mockClear();
    await act(async () => { tick(); await Promise.resolve(); });
    await screen.findByText(/Resuming rechecks saved payments\./);
    await waitFor(() => expect(auto.checked).toBe(false));
    expectNoDispatch();
  });

  it('disarms and ignores the late checkpoint when cancelled during the read', async () => {
    const { store, start, auto, expectNoDispatch } = await lateCheckpoint('not-a-block');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const read = store.read.bind(store);
    const pending = vi.spyOn(store, 'read').mockImplementationOnce(async (key) => { await gate; return read(key); });
    fireEvent.click(auto);
    fireEvent.click(start);
    await waitFor(() => expect(pending).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await screen.findByText(/Cancelled\. The scan stopped before completing/);
    await act(async () => { release(); await pending.mock.results[0]!.value; });
    expect(start.disabled).toBe(false);
    expect(auto.checked).toBe(false);
    expect(screen.queryByLabelText('Resume from checkpoint')).toBeNull();
    expect(screen.queryByRole('list', { name: 'RPC privacy' })).toBeNull();
    expectNoDispatch();
  });
});
