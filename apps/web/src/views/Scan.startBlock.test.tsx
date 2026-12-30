// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdbReconciliationVaultStore } from '../lib/reconciliationVault';
import * as scanClient from '../lib/scanClient';
import type { Services } from '../lib/services';
import { clearSession, importSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { memoryIndexedDb } from '../test/memoryIndexedDb';
import { chainWithLogs } from '../test/mockChain';
import { makeServices, renderApp } from '../test/render';

const keys = { spendingKeyHex: '11'.repeat(32), viewingKeyHex: '12'.repeat(32), signingKeyHex: '13'.repeat(32) };
const field = () => screen.getByLabelText<HTMLInputElement>('Start block');
const start = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Start scan' });
const ready = () => waitFor(() => { expect(start().disabled).toBe(false); });
const settings = (url: string) => window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': url } }));

afterEach(() => {
  cleanup();
  clearSession();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

async function openPending() {
  vi.stubGlobal('indexedDB', memoryIndexedDb());
  window.history.replaceState(null, '', '/');
  settings('https://rpc.test');
  importSession(keys);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const loadManifest = vi.fn<Services['loadManifest']>(async (id) => {
    if (id === 84532) await pending;
    return { status: 'loaded', manifest: backedManifest(id), trust: 'unsigned-dev', warning: 'UNSIGNED DEV MANIFEST: test.' };
  });
  const createRpc = vi.fn<Services['createRpc']>(() => Promise.resolve(withManifestChain(chainWithLogs(84532, 500, []))));
  const user = userEvent.setup();
  const privateScanStore = new IdbReconciliationVaultStore();
  renderApp(makeServices({ loadManifest, createRpc, privateScanStore }));
  const visit = (name: string) => user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name }));
  const selectBase = () => user.selectOptions(screen.getByLabelText('Chain'), '84532');
  await visit('Scan and receive');
  await selectBase();
  expect(loadManifest).toHaveBeenCalledWith(84532);
  expect(start().disabled).toBe(true);
  expect(field().value).toBe('');
  const resolveManifest = async () => {
    await act(async () => { release(); await pending; });
    await ready();
  };
  return { user, visit, selectBase, createRpc, resolveManifest, privateScanStore };
}

describe('Scan start block while the manifest loads', () => {
  it('retains invalid input and focuses the field with an accessible refusal before any RPC', async () => {
    const { user, resolveManifest, createRpc } = await openPending();
    await user.clear(field());
    await user.type(field(), '12x');
    await resolveManifest();
    expect(field().value).toBe('12x');
    await user.click(start());
    expect((await screen.findByRole('alert')).textContent).toContain('Enter the block number to start scanning from.');
    expect(field().getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(field());
    expect(createRpc).not.toHaveBeenCalled();
  });

  it('uses the explicit start on the chosen chain after deep scan, an RPC change and a Settings visit', async () => {
    const runner = vi.spyOn(scanClient, 'runScan');
    const { user, resolveManifest, visit, selectBase, createRpc } = await openPending();
    await user.clear(field());
    await user.type(field(), '123');
    await resolveManifest();
    expect(field().value).toBe('123');
    await user.click(screen.getByLabelText(/Deep scan/));
    await ready();
    expect(field().value).toBe('123');
    settings('https://next.test/');
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: SETTINGS_KEY })); });
    await ready();
    expect(field().value).toBe('123');
    await visit('Settings');
    await visit('Scan and receive');
    expect(screen.getByLabelText<HTMLSelectElement>('Chain').value).toBe('11155111');
    expect(field().value).toBe('');
    await selectBase();
    await ready();
    expect(field().value).toBe('123');
    expect(createRpc).not.toHaveBeenCalled();
    await user.click(start());
    await waitFor(() => { expect(runner).toHaveBeenCalledOnce(); });
    expect(createRpc.mock.calls[0]?.[1]).toBe('https://next.test/');
    expect(runner.mock.calls[0]?.[0].cursor).toEqual({ nextBlock: 123n });
    await act(async () => { await runner.mock.results[0]?.value; });
    await screen.findByText(/Finished\./);
    expect(runner).toHaveBeenCalledOnce();
  });

  it.each(['same', 'different'])('starts a new session with an empty field for %s seller keys', async (which) => {
    const { user, resolveManifest, createRpc } = await openPending();
    await resolveManifest();
    await user.clear(field());
    await user.type(field(), '321');
    act(() => {
      clearSession(false);
      importSession(which === 'same' ? keys : { ...keys, spendingKeyHex: '21'.repeat(32) });
    });
    await ready();
    expect(field().value).toBe('');
    expect(createRpc).not.toHaveBeenCalled();
  });

  it.each([
    { edit: false, expected: '0' },
    { edit: true, expected: '321' },
  ])('clearing saved history leaves start block $expected (edited while clearing: $edit)', async ({ edit, expected }) => {
    const { user, resolveManifest, privateScanStore, createRpc } = await openPending();
    await resolveManifest();
    await user.clear(field());
    await user.type(field(), '123');
    await user.click(start());
    await screen.findByText(/Finished\./);
    createRpc.mockClear();
    await user.clear(field());
    await user.click(screen.getByRole('button', { name: 'Find earlier payments' }));
    expect(field().value).toBe('123');

    // Pause the actual history clear after the earlier start has been read from the saved checkpoint.
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const commit = privateScanStore.compareAndSwap.bind(privateScanStore);
    const write = vi.spyOn(privateScanStore, 'compareAndSwap').mockImplementationOnce(async (...args) => {
      await pending;
      return commit(...args);
    });
    await user.click(screen.getByRole('button', { name: 'Clear saved scan history' }));
    await waitFor(() => { expect(write).toHaveBeenCalledOnce(); });
    if (edit) {
      await user.clear(field());
      await user.type(field(), '321');
    }
    await act(async () => { release(); await write.mock.results[0]?.value; });
    await screen.findByText(/Saved scan history cleared\./);
    expect(screen.queryByLabelText('Resume from checkpoint')).toBeNull();
    expect(field().value).toBe(expected);
    expect(createRpc).not.toHaveBeenCalled();
  });
});
