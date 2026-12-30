// @vitest-environment jsdom
import { cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import * as scanClient from '../lib/scanClient';
import { clearSession, generateSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { chainWithLogs } from '../test/mockChain';
import { makeServices, renderApp } from '../test/render';

afterEach(() => {
  cleanup();
  clearSession();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

it.each([
  { cause: 'block limit', result: { limitReached: true }, warning: /This scan reached its safety limit/i },
  { cause: 'disagreement', result: { discrepancies: [{ kind: 'secondary_error' as const, ref: '120' }] }, warning: /second RPC provider disagreed/ },
  { cause: 'deferred work', result: { backlog: 2 }, warning: /deferred by the per-scan budget/ },
  { cause: 'provider lag', result: { secondaryLag: { secondaryHead: 119n, head: 1000n } }, warning: /second RPC reports block 119/ },
])('does not report success or keep retrying after $cause, then accepts a fresh run', async ({ result, warning }) => {
  generateSession();
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
  const runner = vi.spyOn(scanClient, 'runScan').mockImplementation((p) => {
    p.viewingKey.fill(0);
    const first = runner.mock.calls.length === 1;
    const cursor = { nextBlock: first ? 120n : 1001n };
    p.checkpoints?.save(p.chain.chainId, p.keyId, cursor);
    p.onProgress?.({ ...cursor, scanned: 1, matches: 0, skipped: 0, caughtUp: !first });
    return Promise.resolve({ cursor, matches: [], scanned: 1, discrepancies: [], limitReached: false, ...(first ? result : {}) });
  });
  renderApp(makeServices({
    loadManifest: (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id), trust: 'unsigned-dev', warning: 'UNSIGNED DEV MANIFEST: test.' }),
    createRpc: () => Promise.resolve(withManifestChain(chainWithLogs(84532, 1000, []))),
  }));
  const user = userEvent.setup();
  await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Scan and receive' }));
  await user.selectOptions(screen.getByLabelText('Chain'), screen.getByRole('option', { name: 'Base Sepolia' }));
  await user.type(screen.getByLabelText('Start block'), '10');
  const auto = screen.getByRole<HTMLInputElement>('checkbox', { name: /Keep checking for new payments/ });
  const start = screen.getByRole('button', { name: 'Start scan' });
  await user.click(auto);
  await user.click(start);
  await screen.findByText(warning);
  expect(screen.queryByText(/Finished\.|Scan finished\./)).toBeNull();
  expect(auto.checked).toBe(false);
  expect(screen.getByText(/Automatic checking stopped/)).toBeTruthy();
  expect(screen.getByText(/Started at block 10/)).toBeTruthy();

  await user.click(start);
  await screen.findByText(/Finished\. 1 announcements checked/);
  expect(screen.queryByText(warning)).toBeNull();
  expect(screen.queryByText(/Automatic checking stopped/)).toBeNull();
  expect(runner).toHaveBeenCalledTimes(2);
});
