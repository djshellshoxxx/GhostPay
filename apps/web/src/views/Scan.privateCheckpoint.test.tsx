// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppLean } from '../AppLean';
import * as scanClient from '../lib/scanClient';
import * as browserChecks from '../lib/browserChecks';
import * as reconciliationVault from '../lib/reconciliationVault';
import { clearSession, generateSession, getSessionBackup, getSessionPublic, importSession, isSessionSuspended } from '../lib/session';
import { notifyAppLock } from '../lib/appLock';
import { PrivateScanVault } from '../lib/privateScanStore';
import type { ReconciliationVaultStore } from '../lib/reconciliationVault';
import type { Services } from '../lib/services';
import { SETTINGS_KEY } from '../lib/settings';
import { FAKE_ANNOUNCER, FAKE_ROUTER } from '../test/fakeManifest';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { InlineWorker } from '../test/inlineWorker';
import { makeLog } from '../test/announcements';
import { chainWithLogs } from '../test/mockChain';
import { makeServices, renderApp, renderWith } from '../test/render';
import { AUTO_RESCAN_MAX_MS } from './Scan';

const scalar = (value: number): string => value.toString(16).padStart(64, '0');
const KEYS = { spendingKeyHex: scalar(11), viewingKeyHex: scalar(12), signingKeyHex: scalar(13) };
const OTHER = { spendingKeyHex: scalar(21), viewingKeyHex: scalar(22), signingKeyHex: scalar(23) };
const loaded: Services['loadManifest'] = (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id), trust: 'unsigned-dev', warning: 'UNSIGNED DEV MANIFEST: test.' });

function memoryStore() {
  const data = new Map<string, string>();
  let gate: Promise<void> | undefined;
  let waiting = false;
  let reject = false;
  const store: ReconciliationVaultStore = {
    read: (key) => Promise.resolve(data.get(key) ?? null),
    compareAndSwap: async (key, expected, next, guard) => {
      if (gate !== undefined) { waiting = true; await gate; }
      guard();
      if (reject) throw new Error('synthetic private RPC diagnostic must not be rendered');
      if ((data.get(key) ?? null) !== expected) return false;
      data.set(key, next);
      return true;
    },
  };
  return { store, data, setGate: (value: Promise<void> | undefined) => { gate = value; }, waiting: () => waiting, fail: () => { reject = true; } };
}

function setup(custody: 'imported' | 'sole-copy' = 'imported') {
  const pub = custody === 'sole-copy' ? generateSession() : importSession(KEYS);
  const mine = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 120, index: 0, caller: `0x${'8'.repeat(40)}`, amount: 2_500_000n });
  const rpc = chainWithLogs(84532, 500, [mine.log]);
  const saved = memoryStore();
  const legacy = { load: vi.fn(() => ({ nextBlock: 999_999n })), save: vi.fn(), clear: vi.fn() };
  const services = makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)), createScanWorker: () => new InlineWorker(), checkpoints: legacy, privateScanStore: saved.store });
  return { pub, mine, saved, services, legacy };
}

/** Start scan accepts a press again: a running scan leaves it focusable but marks it aria-disabled. */
async function startReady(): Promise<void> {
  await waitFor(() => {
    const start = screen.getByRole<HTMLButtonElement>('button', { name: 'Start scan' });
    expect(start.disabled).toBe(false);
    expect(start.getAttribute('aria-disabled')).toBeNull();
  });
}

async function open(services: Services, ready = true) {
  const user = userEvent.setup();
  const view = renderApp(services);
  await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Scan and receive' }));
  await user.selectOptions(screen.getByLabelText('Chain'), screen.getByRole('option', { name: 'Base Sepolia' }));
  if (ready) await startReady();
  return { user, view };
}

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
});
afterEach(() => { cleanup(); clearSession(); vi.restoreAllMocks(); });

describe('private seller checkpoint UI', () => {
  it('scans for this page only, saving nothing, when the browser refuses IndexedDB outright', async () => {
    const s = setup();
    s.saved.store.read = () => Promise.reject(new DOMException('private window', 'InvalidStateError'));
    const write = vi.spyOn(s.saved.store, 'compareAndSwap');
    vi.spyOn(browserChecks, 'indexedDbRefused').mockResolvedValue(true);
    const reconciliation = vi.spyOn(reconciliationVault, 'createCurrentReconciliationVault');
    const runner = vi.spyOn(scanClient, 'runScan');
    const { user } = await open(s.services);
    expect(screen.getByText(/does not allow saved scan history/)).toBeTruthy();
    expect(screen.queryByLabelText(/Keep checking for new payments/)).toBeNull();
    expect(screen.queryByText(/could not be saved or opened/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    expect(screen.getByText(s.mine.stealthAddress)).toBeTruthy();
    const params = runner.mock.calls[0]![0];
    expect(params.checkpoints).toBeUndefined();
    expect(params.onCheckpoint).toBeUndefined();
    expect(params.cursor.nextBlock).toBe(0n);
    expect(write).not.toHaveBeenCalled();
    expect(s.legacy.save).not.toHaveBeenCalled();
    expect(s.legacy.load).not.toHaveBeenCalled();
    // Observations stay in the page: no reconciliation write is attempted, so no storage warning appears.
    expect(screen.queryByText(/Payment observations could not be saved/)).toBeNull();
    expect(reconciliation).not.toHaveBeenCalled();
    // Never saved-history or checkpoint wording after a session-only scan.
    const panel = screen.getByTestId('private-scan-state');
    expect(panel.textContent).toMatch(/Scanned through block \d+ for this page only\. Nothing was saved\./);
    expect(panel.textContent).not.toMatch(/Saved scan history is available|saved payment observation|durably|[Cc]heckpoint|encrypted in this browser|Resume/);
  });

  it('session-only limit and narrowed-overflow alerts never suggest resuming saved progress', async () => {
    const s = setup();
    s.saved.store.read = () => Promise.reject(new DOMException('private window', 'InvalidStateError'));
    vi.spyOn(browserChecks, 'indexedDbRefused').mockResolvedValue(true);
    vi.spyOn(scanClient, 'runScan').mockImplementation(async (p) => {
      try {
        const blocks = Array.from({ length: 1001 }, (_, index) => BigInt(index));
        const cursor = { nextBlock: 1301n, last: { number: 1300n, hash: `0x${scalar(1300)}` as const } };
        p.onProgress?.({ nextBlock: 1301n, scanned: 0, matches: 0, skipped: 0, caughtUp: false, routerOnlyBlocks: blocks });
        return Promise.resolve({ cursor, matches: [], scanned: 0, discrepancies: [], limitReached: true, routerOnlyBlocks: blocks });
      } finally { p.viewingKey.fill(0); }
    });
    const { user } = await open(s.services);
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Nothing was saved: to continue, start a new scan with start block 1301/);
    expect(screen.getByRole('alert').textContent).not.toMatch(/resume/i);
    // Hidden narrowed blocks are flagged as soon as they are seen, without a save.
    expect(screen.getByText(/More than 1000 blocks were too large to read whole/)).toBeTruthy();
  });

  it('says nothing was saved when a session-only scan is cancelled', async () => {
    const s = setup();
    s.saved.store.read = () => Promise.reject(new DOMException('private window', 'InvalidStateError'));
    vi.spyOn(browserChecks, 'indexedDbRefused').mockResolvedValue(true);
    vi.spyOn(scanClient, 'runScan').mockImplementation(async (p) => {
      try {
        await new Promise<void>((resolve) => { p.signal.addEventListener('abort', () => { resolve(); }, { once: true }); });
        return { cursor: p.cursor, matches: [], scanned: 0, discrepancies: [], limitReached: false };
      } finally { p.viewingKey.fill(0); }
    });
    const { user } = await open(s.services);
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect((await screen.findByTestId('private-scan-state')).textContent).toMatch(/Scanning for this page only/);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.getByTestId('private-scan-state').textContent).toMatch(/Stopped before the latest block\. Nothing was saved/));
    expect(screen.getByTestId('private-scan-state').textContent).not.toMatch(/Saved scan history is available|saved payment observation|durably|[Cc]heckpoint|encrypted in this browser|Resume/);
  });

  it('keeps failing closed when storage exists but the saved history cannot be opened', async () => {
    const s = setup();
    s.saved.store.read = () => Promise.reject(new Error('transient'));
    vi.spyOn(browserChecks, 'indexedDbRefused').mockResolvedValue(false);
    await open(s.services, false);
    expect(await screen.findByText(/could not be saved or opened/)).toBeTruthy();
    expect(screen.queryByText(/does not allow saved scan history/)).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Start scan' }).disabled).toBe(true);
  });

  it('atomically saves discovery and resumes it after remount without using legacy plaintext progress', async () => {
    const s = setup();
    const runner = vi.spyOn(scanClient, 'runScan');
    const first = await open(s.services);
    await first.user.clear(screen.getByLabelText('Start block'));
    await first.user.type(screen.getByLabelText('Start block'), '100');
    await first.user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    expect(screen.getByText(s.mine.stealthAddress)).toBeTruthy();
    const encrypted = [...s.saved.data.values()].filter((text) => text.includes('ciphertext'));
    expect(encrypted).toHaveLength(1);
    expect(encrypted[0]).not.toContain(s.mine.stealthAddress.toLowerCase());
    expect(encrypted[0]).not.toContain(KEYS.viewingKeyHex);
    expect(s.legacy.load).not.toHaveBeenCalled();
    expect(s.legacy.save).not.toHaveBeenCalled();
    first.view.unmount();

    const second = await open(s.services);
    expect(await screen.findByText(/1 saved payment observation/)).toBeTruthy();
    expect(screen.queryByText(s.mine.stealthAddress)).toBeNull();
    await second.user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    expect(screen.getByText(s.mine.stealthAddress)).toBeTruthy();
    expect(runner.mock.calls[1]?.[0].cursor.nextBlock).toBeGreaterThan(120n);
    expect((runner.mock.calls[1]?.[0] as scanClient.ScanParams & { replayBlocks?: readonly bigint[] }).replayBlocks).toEqual([120n]);
    // The saved observation itself is handed to replay, so a provider that omits it cannot erase it from the journal.
    const firstMatch = (await runner.mock.results[0]?.value as Awaited<ReturnType<typeof scanClient.runScan>>).matches[0]!;
    expect(runner.mock.calls[1]?.[0].replayExpected).toEqual([{ blockNumber: 120n, id: firstMatch.announcement.id }]);
  });

  it('shows earlier rows after local navigation, without opening a provider or restoring export authority', async () => {
    const s = setup();
    const createRpc = vi.fn(s.services.createRpc);
    const { user } = await open({ ...s.services, createRpc });
    await user.clear(screen.getByLabelText('Start block'));
    await user.type(screen.getByLabelText('Start block'), '100');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    expect(screen.getByTestId('payment-details')).toBeTruthy();
    const nav = within(screen.getByRole('navigation', { name: 'Main' }));
    await user.click(nav.getByRole('button', { name: 'Settings' }));
    createRpc.mockClear();
    await user.click(nav.getByRole('button', { name: 'Scan and receive' }));
    expect(await screen.findByText(s.mine.stealthAddress)).toBeTruthy();
    expect(screen.getByText(/Earlier result/)).toBeTruthy();
    expect(screen.queryByTestId('payment-details')).toBeNull();
    expect(screen.getByText(/Resuming rechecks saved payments/)).toBeTruthy();
    expect(createRpc).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    expect(screen.getByTestId('payment-details')).toBeTruthy();
    expect(screen.queryByText(/Earlier result/)).toBeNull();
    expect(screen.getAllByText(s.mine.stealthAddress)).toHaveLength(1);
    expect(createRpc.mock.calls.map(([, url]) => url)).toEqual(['https://rpc.test/']);

    await user.click(nav.getByRole('button', { name: 'Settings' }));
    createRpc.mockClear();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://next.test/' } }));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: SETTINGS_KEY })); });
    await user.click(nav.getByRole('button', { name: 'Scan and receive' }));
    await startReady();
    expect(screen.queryByText(s.mine.stealthAddress)).toBeNull();
    expect(screen.queryByLabelText('Resume from checkpoint')).toBeNull();
    expect(createRpc).not.toHaveBeenCalled();
  });

  it.each(['0', '100'])('keeps a saved start of %s on a blank rescan, including payments before the current router', async (block) => {
    const s = setup();
    const receipt = vi.fn(() => ({ status: '0x1', contractAddress: FAKE_ROUTER, blockNumber: '0x100' }));
    const rpc = chainWithLogs(84532, 500, [s.mine.log], (method) => method === 'eth_getTransactionReceipt' ? receipt() : undefined);
    const runner = vi.spyOn(scanClient, 'runScan');
    const { user } = await open({ ...s.services, createRpc: () => Promise.resolve(withManifestChain(rpc)) });
    const field = screen.getByLabelText<HTMLInputElement>('Start block');
    expect(field.value).toBe('');
    await user.type(field, block);
    const scan = async () => {
      await user.click(screen.getByRole('button', { name: 'Start scan' }));
      await screen.findByText(/Finished\./);
      expect(screen.getByText(s.mine.stealthAddress)).toBeTruthy();
    };
    await scan();
    expect(runner.mock.calls[0]?.[0].cursor.nextBlock).toBe(BigInt(block));
    await user.clear(field);
    await scan();
    expect(runner.mock.calls[1]?.[0].cursor.nextBlock).toBeGreaterThan(120n);
    await user.click(screen.getByLabelText('Resume from checkpoint'));
    await scan();
    expect(runner.mock.calls[2]?.[0].cursor.nextBlock).toBe(BigInt(block));
    expect(screen.getByText(/where your saved scan history starts/).textContent).toContain(`block ${block},`);
    // Nothing can be earlier than block 0. Any other saved start is compared with the deployment block.
    expect(receipt).toHaveBeenCalledTimes(block === '0' ? 0 : 1);
  });

  it('a blank rescan recovers from a saved start that a wrong deploy receipt had set too late', async () => {
    const s = setup();
    let deployedAt = '0xc8'; // 200, after the payment in block 120.
    const rpc = chainWithLogs(84532, 500, [s.mine.log], (method) => method === 'eth_getTransactionReceipt'
      ? { status: '0x1', contractAddress: FAKE_ROUTER, blockNumber: deployedAt } : undefined);
    const runner = vi.spyOn(scanClient, 'runScan');
    const { user } = await open({ ...s.services, createRpc: () => Promise.resolve(withManifestChain(rpc)) });
    const scan = async () => {
      await user.click(screen.getByRole('button', { name: 'Start scan' }));
      await screen.findByText(/Finished\./);
    };
    await scan();
    expect(runner.mock.lastCall?.[0].cursor.nextBlock).toBe(200n);
    expect(screen.queryByText(s.mine.stealthAddress)).toBeNull();

    deployedAt = '0x64';
    await user.click(screen.getByLabelText('Resume from checkpoint'));
    await scan();
    expect(runner.mock.lastCall?.[0].cursor.nextBlock).toBe(100n);
    expect(screen.getByText(/starts at block 100, the deployment block/)).toBeTruthy();
    expect(screen.getByText(s.mine.stealthAddress)).toBeTruthy();
  });

  it('prefills the authenticated earlier start on a fresh page only when requested, without contacting a provider', async () => {
    const s = setup();
    const first = await open(s.services);
    await first.user.clear(screen.getByLabelText('Start block'));
    await first.user.type(screen.getByLabelText('Start block'), '100');
    await first.user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    first.view.unmount();

    const createRpc = vi.fn(s.services.createRpc);
    const { user } = await open({ ...s.services, createRpc });
    expect(screen.queryByText(s.mine.stealthAddress)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Find earlier payments' }));
    expect(screen.getByLabelText<HTMLInputElement>('Start block').value).toBe('100');
    expect(screen.getByLabelText<HTMLInputElement>('Resume from checkpoint').checked).toBe(false);
    expect(screen.queryByText(/Resuming rechecks saved payments/)).toBeNull();
    expect(createRpc).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    expect(screen.getByText(s.mine.stealthAddress)).toBeTruthy();
    expect(s.legacy.load).not.toHaveBeenCalled();
  });

  it('keeps the completed checkpoint behind a failed durable write and reports a fixed recoverable failure', async () => {
    const s = setup();
    const { user } = await open(s.services);
    const automatic = screen.getByLabelText<HTMLInputElement>('Keep checking for new payments while this page is open');
    await user.click(automatic);
    s.saved.fail();
    await user.clear(screen.getByLabelText('Start block'));
    await user.type(screen.getByLabelText('Start block'), '100');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    const alert = await screen.findByRole('alert');
    expect(automatic.checked).toBe(false);
    expect(screen.getByText(/Automatic checking stopped/)).toBeTruthy();
    expect(alert.textContent).toMatch(/saved|storage|checkpoint/i);
    expect(alert.textContent).not.toContain('synthetic private RPC diagnostic');
    expect(screen.queryByText(/Finished\./)).toBeNull();
    expect([...s.saved.data.values()].filter((text) => text.includes('ciphertext'))).toHaveLength(0);
  });

  it('rejects a pending save after replacement with the same seller keys', async () => {
    const s = setup();
    let release!: () => void;
    const { user } = await open(s.services);
    s.saved.setGate(new Promise<void>((resolve) => { release = resolve; }));
    await user.clear(screen.getByLabelText('Start block'));
    await user.type(screen.getByLabelText('Start block'), '100');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    try {
      await waitFor(() => expect(s.saved.waiting()).toBe(true));
      act(() => { clearSession(false); importSession(KEYS); });
      release();
      await startReady();
      expect([...s.saved.data.values()].filter((text) => text.includes('ciphertext'))).toHaveLength(0);
      expect(screen.queryByText(/Finished\./)).toBeNull();
      expect(screen.queryByText(s.mine.stealthAddress)).toBeNull();
    } finally { release(); }
  });

  it('does not reuse discovery after changing seller or enabling deep scanning', async () => {
    const s = setup();
    const { user } = await open(s.services);
    await user.clear(screen.getByLabelText('Start block'));
    await user.type(screen.getByLabelText('Start block'), '100');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    await user.click(screen.getByLabelText(/Deep scan/));
    await waitFor(() => expect(screen.queryByText(/1 saved payment observation/)).toBeNull());
    expect(screen.queryByLabelText('Resume from the last checkpoint')).toBeNull();
    act(() => { importSession(OTHER); });
    await waitFor(() => expect(screen.queryByText(s.mine.stealthAddress)).toBeNull());
    expect(screen.queryByText(/Finished\./)).toBeNull();
  });

  it('keeps a typed start block through deep scan, an RPC change and a visit to Settings, and scans from it', async () => {
    const s = setup();
    const runner = vi.spyOn(scanClient, 'runScan');
    const { user } = await open(s.services);
    const field = () => screen.getByLabelText<HTMLInputElement>('Start block');
    const ready = () => waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Start scan' }).disabled).toBe(false));
    await user.type(field(), '100');
    await user.click(screen.getByLabelText(/Deep scan/));
    await ready();
    expect(field().value).toBe('100');
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://next.test/' } }));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: SETTINGS_KEY })); });
    await ready();
    expect(field().value).toBe('100');
    const nav = within(screen.getByRole('navigation', { name: 'Main' }));
    await user.click(nav.getByRole('button', { name: 'Settings' }));
    await user.click(nav.getByRole('button', { name: 'Scan and receive' }));
    // A block number belongs to one chain: the view reopens on the default chain, which has its own empty field.
    expect(field().value).toBe('');
    await user.selectOptions(screen.getByLabelText('Chain'), screen.getByRole('option', { name: 'Base Sepolia' }));
    await ready();
    expect(field().value).toBe('100');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    expect(runner.mock.calls[0]?.[0].cursor).toEqual({ nextBlock: 100n });
  });

  it('never marks a replay complete or restores payment actions after a ledger write fails', async () => {
    const s = setup();
    const { user } = await open(s.services);
    const start = screen.getByRole('button', { name: 'Start scan' });
    await user.click(start);
    await screen.findByText(/Finished\./);
    expect(screen.getByTestId('payment-details')).toBeTruthy();
    const before = [...s.saved.data.entries()];
    const openLedger = vi.spyOn(reconciliationVault, 'createCurrentReconciliationVault')
      .mockRejectedValue(new Error('untrusted storage diagnostic'));
    await user.click(start);
    const failed = await screen.findByText(/Payment observations could not be saved/);
    expect(failed.textContent).toContain('Review the scan results and resolve storage before relying on them.');
    expect(failed.textContent).toContain('If the ledger is locked');
    expect(screen.queryByRole('group', { name: 'Encrypted reconciliation data cannot be opened' })).toBeNull();
    await waitFor(() => expect(start.hasAttribute('disabled')).toBe(false));
    expect(openLedger).toHaveBeenCalled();
    expect([...s.saved.data.entries()]).toEqual(before);
    expect(screen.getByTestId('private-scan-state').textContent).toContain('Interrupted by a recoverable error');
    expect(screen.queryByText(/Finished\./)).toBeNull();
    expect(screen.queryByTestId('payment-details')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Sweep this payment/ })).toBeNull();
    expect(screen.queryByText('Seller-signed receipt')).toBeNull();
    expect(screen.queryByText(/untrusted storage diagnostic/)).toBeNull();
    openLedger.mockRestore();
    await user.click(start);
    await screen.findByText(/Finished\./);
    expect(screen.getByTestId('payment-details')).toBeTruthy();
  });

  it('HD-13: lean Scan names the unlock control and keeps unreadable ledger data until a saved export is checked', async () => {
    const s = setup();
    const storage = reconciliationVault.IdbReconciliationVaultStore.prototype;
    vi.spyOn(storage, 'read').mockResolvedValue('{"format":"ghostpay-reconciliation","truncated');
    const write = vi.spyOn(storage, 'compareAndSwap');
    const user = userEvent.setup();
    renderWith(<AppLean />, s.services);
    await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Scan and receive' }));
    await user.selectOptions(screen.getByLabelText('Chain'), screen.getByRole('option', { name: 'Base Sepolia' }));
    const start = screen.getByRole<HTMLButtonElement>('button', { name: 'Start scan' });
    await waitFor(() => {
      expect(start.disabled).toBe(false);
      expect(start.getAttribute('aria-disabled')).not.toBe('true');
    });
    await user.click(start);
    const failed = await screen.findByText(/Payment observations could not be saved/);
    const unlock = 'Unlock encrypted reconciliation vault';
    expect(failed.closest('[role="alert"]')?.textContent).toContain(unlock);
    expect(failed.textContent).toMatch(/If .*cannot be opened.*export.*Check the saved copy.*discard/);
    await user.click(screen.getByRole('button', { name: unlock }));
    const panel = within(await screen.findByRole('group', { name: 'Encrypted reconciliation data cannot be opened' }));
    expect(panel.getByRole('button', { name: 'Export the stored text unchanged' })).toBeTruthy();
    expect(panel.getByRole<HTMLButtonElement>('button', { name: 'Discard the unreadable data' }).disabled).toBe(true);
    expect(write).not.toHaveBeenCalled();
  });

  it('withholds earlier payment actions throughout replay and a failed journal commit', async () => {
    const s = setup();
    const { user } = await open(s.services);
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    expect(screen.getByTestId('payment-details')).toBeTruthy();
    const before = [...s.saved.data.entries()];
    let release!: () => void;
    s.saved.setGate(new Promise<void>((resolve) => { release = resolve; }));
    s.saved.fail();
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    const expectWithheld = (): void => {
      expect(screen.queryByTestId('payment-details')).toBeNull();
      expect(screen.queryByRole('button', { name: /^Sweep this payment/ })).toBeNull();
      expect(screen.queryByText('Seller-signed receipt')).toBeNull();
    };
    try {
      await waitFor(() => expect(s.saved.waiting()).toBe(true));
      expectWithheld();
      release();
      expect((await screen.findByRole('alert')).textContent).toMatch(/could not be saved or opened/);
      expectWithheld();
      expect([...s.saved.data.entries()]).toEqual(before);
    } finally { release(); }
  });

  it.each(['corrupt', 'oversized'] as const)('invalidates %s history and allows an explicit reset followed by safe rediscovery', async (kind) => {
    const s = setup();
    const first = await open(s.services);
    await first.user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    first.view.unmount();
    const key = [...s.saved.data.entries()].find(([, text]) => text.includes('ciphertext'))?.[0];
    expect(key).toBeDefined();
    s.saved.data.set(key!, kind === 'corrupt' ? '{"version":99,"privateDiagnostic":"do-not-echo"}' : 'x'.repeat(4_000_513));
    const second = await open(s.services, false);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(kind === 'corrupt' ? /could not be authenticated|incompatible format/ : /safety limit/);
    expect(alert.textContent).not.toContain('do-not-echo');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Start scan' }).disabled).toBe(true);
    await second.user.click(screen.getByRole('button', { name: 'Clear saved scan history' }));
    await startReady();
    expect(s.saved.data.get(key!)).not.toContain('do-not-echo');
    await second.user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    expect(screen.getByText(s.mine.stealthAddress)).toBeTruthy();
  });

  it('preserves the old durable journal when a manual rescan has an invalid start block', async () => {
    const s = setup();
    const createRpc = vi.fn(s.services.createRpc);
    const { user } = await open({ ...s.services, createRpc });
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    const before = [...s.saved.data.entries()];
    createRpc.mockClear();
    await user.click(screen.getByLabelText('Resume from checkpoint'));
    await user.clear(screen.getByLabelText('Start block'));
    await user.type(screen.getByLabelText('Start block'), 'invalid');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Enter the block number/);
    expect(createRpc).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByLabelText('Start block'));
    expect([...s.saved.data.entries()]).toEqual(before);
    expect(screen.getByText(/1 saved payment observation/)).toBeTruthy();
  });

  it('cancels a pending durable write when network settings change and uses the newly selected RPC', async () => {
    const s = setup();
    const createRpc = vi.fn(s.services.createRpc);
    const { user } = await open({ ...s.services, createRpc });
    let release!: () => void;
    s.saved.setGate(new Promise<void>((resolve) => { release = resolve; }));
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    try {
      await waitFor(() => expect(s.saved.waiting()).toBe(true));
      act(() => {
        window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://replacement-rpc.test' } }));
        window.dispatchEvent(new StorageEvent('storage', { key: SETTINGS_KEY }));
      });
      release();
      s.saved.setGate(undefined);
      await startReady();
      expect([...s.saved.data.values()].filter((text) => text.includes('ciphertext'))).toHaveLength(0);
      expect(screen.queryByText(/Finished\./)).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Start scan' }));
      await screen.findByText(/Finished\./);
      expect(createRpc.mock.calls.map(([, endpoint]) => endpoint)).toEqual(['https://rpc.test/', 'https://replacement-rpc.test/']);
    } finally { release(); }
  });

  it('pauses before a pending checkpoint commits and retains the last complete position', async () => {
    const s = setup();
    const { user } = await open(s.services);
    let release!: () => void;
    s.saved.setGate(new Promise<void>((resolve) => { release = resolve; }));
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    try {
      await waitFor(() => expect(s.saved.waiting()).toBe(true));
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      release();
      await screen.findByText(/Paused\. Resume from the last durably saved checkpoint/);
      await startReady();
      expect([...s.saved.data.values()].filter((text) => text.includes('ciphertext'))).toHaveLength(0);
      expect(screen.queryByText(/Finished\./)).toBeNull();
    } finally { release(); }
  });

  it.each(['RPC setup', 'checkpoint commit'] as const)('cancels %s on a lock notification and reloads durable state while retaining the sole seller-key copy', async (stage) => {
    const s = setup('sole-copy');
    const runner = vi.spyOn(scanClient, 'runScan');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let opening = false;
    let firstRpc = true;
    let requests = 0;
    const createRpc: Services['createRpc'] = async (chain, endpoint) => {
      const client = await s.services.createRpc(chain, endpoint);
      if (stage === 'RPC setup' && firstRpc) {
        firstRpc = false;
        opening = true;
        await gate;
      }
      // Typed mock methods close over their original request function, so count each public RPC entry point.
      return {
        ...client,
        request: (...args: Parameters<typeof client.request>) => { requests++; return client.request(...args); },
        blockNumber: (...args: Parameters<typeof client.blockNumber>) => { requests++; return client.blockNumber(...args); },
        getBlock: (...args: Parameters<typeof client.getBlock>) => { requests++; return client.getBlock(...args); },
        getLogs: (...args: Parameters<typeof client.getLogs>) => { requests++; return client.getLogs(...args); },
      };
    };
    const { user } = await open({ ...s.services, createRpc });
    const lock = vi.spyOn(PrivateScanVault.prototype, 'lock');
    const retainedSession = getSessionPublic();
    expect(getSessionBackup()?.backedUp).toBe(false);
    const automatic = screen.getByLabelText<HTMLInputElement>('Keep checking for new payments while this page is open');
    await user.click(automatic);
    if (stage === 'checkpoint commit') s.saved.setGate(gate);
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    try {
      await waitFor(() => expect(stage === 'RPC setup' ? opening : s.saved.waiting()).toBe(true));
      const before = [...s.saved.data.entries()];
      const requestsBeforeLock = requests;
      const runsBeforeLock = runner.mock.calls.length;
      expect(lock).not.toHaveBeenCalled();
      // This exercises the notification seam. Actual AppShell idle expiry suspends authority before notifying.
      expect(isSessionSuspended()).toBe(false);
      act(() => { notifyAppLock('idle'); });
      expect(lock).toHaveBeenCalled();
      expect(getSessionPublic()).toBe(retainedSession);
      expect(automatic.checked).toBe(false);
      // The presentation boundary replaces its guarded writers, so Scan reloads the durable journal instead of
      // retaining the cancelled view's transient status. No page has committed in either held stage.
      await startReady();
      expect(screen.getByTestId('private-scan-state').textContent).toMatch(/Not started\./);
      await act(async () => {
        release();
        await gate;
        if (stage === 'checkpoint commit') await Promise.allSettled(runner.mock.results.map((result) => result.value as Promise<unknown>));
      });
      expect([...s.saved.data.entries()]).toEqual(before);
      expect(requests).toBe(requestsBeforeLock);
      expect(runner).toHaveBeenCalledTimes(runsBeforeLock);
      expect(screen.queryByText(/Finished\./)).toBeNull();
      expect(getSessionPublic()).toBe(retainedSession);
      expect(isSessionSuspended()).toBe(false);
      s.saved.setGate(undefined);
      await user.click(screen.getByRole('button', { name: 'Start scan' }));
      await screen.findByText(/Finished\./);
      expect(screen.getByText(s.mine.stealthAddress)).toBeTruthy();
      expect(automatic.checked).toBe(false);
    } finally { release(); }
  });

  it('disarms an already scheduled automatic scan synchronously on a lock notification before reloading history', async () => {
    const s = setup('sole-copy');
    const runner = vi.spyOn(scanClient, 'runScan');
    const { user } = await open(s.services);
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    const retainedSession = getSessionPublic();
    const before = [...s.saved.data.entries()];
    const automatic = screen.getByLabelText<HTMLInputElement>('Keep checking for new payments while this page is open');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(automatic);
      expect(automatic.checked).toBe(true);
      act(() => {
        notifyAppLock('idle');
        // Run the due callback before React can flush the checkbox state or clean up the timer effect.
        vi.advanceTimersByTime(AUTO_RESCAN_MAX_MS);
      });
      expect(automatic.checked).toBe(false);
      expect(runner).toHaveBeenCalledTimes(1);
      expect(getSessionPublic()).toBe(retainedSession);
    } finally { vi.useRealTimers(); }
    await startReady();
    expect(screen.getByTestId('private-scan-state').textContent).toMatch(/1 saved payment observations/);
    expect([...s.saved.data.entries()]).toEqual(before);
    expect(automatic.checked).toBe(false);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(isSessionSuspended()).toBe(false);
  });

  it.each(['RPC opening', 'manifest readback'] as const)('cancels noncooperative %s promptly and allows a fresh scan', async (stage) => {
    const s = setup();
    const runner = vi.spyOn(scanClient, 'runScan');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let opening = false;
    let clients = 0;
    let oldRequests = 0;
    const createRpc: Services['createRpc'] = async (chain, endpoint) => {
      const client = await s.services.createRpc(chain, endpoint);
      clients++;
      if (clients !== 1) return client;
      if (stage === 'RPC opening') {
        opening = true;
        await gate;
        return client;
      }
      return { ...client, request: async (method, params) => {
        oldRequests++;
        if (oldRequests === 1) { opening = true; await gate; }
        return client.request(method, params);
      } };
    };
    const { user } = await open({ ...s.services, createRpc });
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    try {
      await waitFor(() => expect(opening).toBe(true));
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      await startReady();
      expect(screen.getByText(/Paused\. Resume from the last durably saved checkpoint/)).toBeTruthy();
      await user.click(screen.getByRole('button', { name: 'Start scan' }));
      await screen.findByText(/Finished\./);
      expect(screen.getByText(s.mine.stealthAddress)).toBeTruthy();
      await act(async () => { release(); await gate; });
      expect(runner).toHaveBeenCalledTimes(1);
      if (stage === 'manifest readback') expect(oldRequests).toBe(1);
    } finally { release(); }
  });

  it('retains the saved incomplete-coverage warning after a clean resume', async () => {
    const s = setup();
    let runs = 0;
    vi.spyOn(scanClient, 'runScan').mockImplementation(async (p) => {
      try {
        const blocks = ++runs === 1 ? [120n] : [];
        const nextBlock = runs === 1 ? 140n : 180n;
        const cursor = { nextBlock, last: { number: nextBlock - 1n, hash: `0x${scalar(Number(nextBlock - 1n))}` as const } };
        await p.onCheckpoint?.(cursor, [], blocks, []);
        p.onProgress?.({ nextBlock: cursor.nextBlock, scanned: 0, matches: 0, skipped: 0, caughtUp: true, routerOnlyBlocks: blocks });
        return { cursor, matches: [], scanned: 0, discrepancies: [], limitReached: false, routerOnlyBlocks: blocks };
      } finally { p.viewingKey.fill(0); }
    });
    const first = await open(s.services);
    await first.user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    first.view.unmount();
    const second = await open(s.services);
    expect(screen.getByText(/Block 120 held more announcements/)).toBeTruthy();
    await second.user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    expect(screen.getByText(/Block 120 held more announcements/)).toBeTruthy();
  });

  it('lists a later payment when saved history cannot be re-read, keeping the saved observation unchanged', async () => {
    const pub = importSession(KEYS);
    const saved1 = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 120, index: 0, caller: `0x${'8'.repeat(40)}` });
    const later = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 600, index: 0, caller: `0x${'8'.repeat(40)}`, amount: 2_500_000n });
    let rpc = chainWithLogs(84532, 500, [saved1.log]);
    const store = memoryStore();
    const legacy = { load: vi.fn(() => undefined), save: vi.fn(), clear: vi.fn() };
    const services = makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)), createScanWorker: () => new InlineWorker(), checkpoints: legacy, privateScanStore: store.store });
    const first = await open(services);
    await first.user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    first.view.unmount();
    // The saved block cannot be read again: the provider refuses the first log read (the history re-read); later
    // reads of new blocks succeed.
    let refusals = 0;
    rpc = chainWithLogs(84532, 800, [saved1.log, later.log], (method) => {
      if (method === 'eth_getLogs' && refusals < 1) { refusals++; throw new Error('historical logs unavailable'); }
      return undefined;
    });
    const second = await open(services);
    expect(await screen.findByText(/1 saved payment observation/)).toBeTruthy();
    await second.user.click(screen.getByRole('button', { name: 'Start scan' }));
    await startReady();
    expect(refusals).toBe(1);
    await screen.findByText(/1 saved payment observations were not re-checked in this run/);
    expect(screen.queryByText(/Finished\.|Scan finished\.|Completed through block/)).toBeNull();
    expect(screen.getByText(later.stealthAddress)).toBeTruthy();
    // The unreplayed observation is still in saved history (not dropped), next to the new one.
    second.view.unmount();
    await open(services);
    expect(await screen.findByText(/2 saved payment observations/)).toBeTruthy();
  });

  it('keeps the cursor moving and finds a later payment after an attacker-sized announcement for this seller', async () => {
    const pub = importSession(KEYS);
    // Anyone can post an announcement for a seller's derived address with oversized metadata.
    const hostile = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 100, index: 0, caller: `0x${'7'.repeat(40)}`, padMetadataBytes: 64 * 1024 });
    const later = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 300, index: 0, caller: `0x${'8'.repeat(40)}`, amount: 2_500_000n });
    const rpc = chainWithLogs(84532, 500, [hostile.log, later.log]);
    const saved = memoryStore();
    const legacy = { load: vi.fn(() => undefined), save: vi.fn(), clear: vi.fn() };
    const services = makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)), createScanWorker: () => new InlineWorker(), checkpoints: legacy, privateScanStore: saved.store });
    const { user, view } = await open(services);
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    expect(screen.getByText(later.stealthAddress)).toBeTruthy();
    expect(screen.queryByText(/safety limit/)).toBeNull();
    const journal = [...saved.data.values()].find((value) => value.includes('ciphertext'));
    expect(journal).toBeDefined();
    expect(journal!.length).toBeLessThan(32 * 1024);
    view.unmount();
    await open(services);
    expect(await screen.findByText(/2 saved payment observations/)).toBeTruthy();
  });

  it('keeps advancing past the narrowed-block cap and flags the trimmed coverage list instead of stopping', async () => {
    const s = setup();
    let runs = 0;
    vi.spyOn(scanClient, 'runScan').mockImplementation(async (p) => {
      try {
        const blocks = ++runs === 1 ? Array.from({ length: 1000 }, (_, index) => BigInt(index)) : [1000n];
        const nextBlock = runs === 1 ? 1000n : 1001n;
        const cursor = { nextBlock, last: { number: nextBlock - 1n, hash: `0x${scalar(Number(nextBlock - 1n))}` as const } };
        await p.onCheckpoint?.(cursor, [], blocks, []);
        return { cursor, matches: [], scanned: 0, discrepancies: [], limitReached: false, routerOnlyBlocks: blocks };
      } finally { p.viewingKey.fill(0); }
    });
    const { user } = await open(s.services);
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    const before = [...s.saved.data.entries()];
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    // A flooded chain must not stop durable progress: the journal advances, the list is trimmed and flagged.
    await waitFor(() => expect([...s.saved.data.entries()]).not.toEqual(before));
    expect(await screen.findByText(/More than 1000 blocks were too large to read whole/)).toBeTruthy();
    expect(screen.queryByText(/safety limit/)).toBeNull();
  });

  it('offers reload after a conflicting checkpoint write and safely retries', async () => {
    const s = setup();
    const { user } = await open(s.services);
    vi.spyOn(s.saved.store, 'compareAndSwap').mockImplementationOnce((_key, _expected, _next, guard) => { guard(); return Promise.resolve(false); });
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/another tab|changed in another/i);
    await user.click(screen.getByRole('button', { name: 'Reload saved scan history' }));
    await startReady();
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    expect(screen.getByText(s.mine.stealthAddress)).toBeTruthy();
  });

  it.each(['500', '501'])('does not claim completed coverage for an unchanged checkpoint at block %s', async (startBlock) => {
    const s = setup();
    const { user } = await open(s.services);
    await user.clear(screen.getByLabelText('Start block'));
    await user.type(screen.getByLabelText('Start block'), startBlock);
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    expect(screen.queryByText(/Completed through block/)).toBeNull();
    expect(screen.queryByText(/Last durably completed block:/)).toBeNull();
    expect(screen.getByTestId('private-scan-state').textContent).toMatch(/Not started|Saved scan history is available/);
  });
});
