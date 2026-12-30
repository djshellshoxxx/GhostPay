// @vitest-environment jsdom
import { StrictMode } from 'react';
import { App } from '../App';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as scanClient from '../lib/scanClient';
import { checkpointKeyId } from '../lib/scanClient';
import { clearSession, generateSession, importSession, suspendSession, withSessionSecrets } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import { makeServices, memoryCheckpoints, renderWith } from '../test/render';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { chainWithLogs } from '../test/mockChain';
import type { Services } from '../lib/services';

beforeEach(() => {
  vi.restoreAllMocks();
  clearSession();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

const loadedManifest: Services['loadManifest'] = (id) =>
  Promise.resolve({
    status: 'loaded',
    manifest: backedManifest(id),
    trust: 'unsigned-dev',
    warning: 'UNSIGNED DEV MANIFEST: test.',
  });

async function openScan(services: Services): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup();
  renderWith(<StrictMode><App /></StrictMode>, services);
  await user.click(
    within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', {
      name: 'Scan and receive',
    }),
  );
  await user.selectOptions(
    screen.getByLabelText('Chain'),
    screen.getByRole('option', { name: 'Base Sepolia' }),
  );
  return user;
}

describe('Scan view C01 cancellation and concurrency race boundaries', () => {
  it('prevents late aborted runScan rejection/resolution from mutating state after session change or lock', async () => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));

    let resolveLate!: (v: Awaited<ReturnType<typeof scanClient.runScan>>) => void;
    let calls = 0;
    const runSpy = vi.spyOn(scanClient, 'runScan').mockImplementation(
      () =>
        new Promise((resolve) => {
          calls += 1;
          resolveLate = resolve;
        }),
    );

    const user = await openScan(
      makeServices({
        loadManifest: loadedManifest,
        createRpc: (c) => Promise.resolve(withManifestChain(chainWithLogs(c.chainId, 500, []))),
      }),
    );
    await user.type(screen.getByLabelText('Start block'), '0');
    await user.click(screen.getByRole('checkbox', { name: /Keep checking for new payments/i }));
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await waitFor(() => expect(calls).toBe(1));

    // Lock / suspend session while scan is in flight
    act(() => {
      suspendSession();
    });

    // Late resolution with discrepancy/backlog/lag/anonymity must be completely ignored
    await act(async () => {
      resolveLate({
        matches: [],
        cursor: { nextBlock: 50n },
        scanned: 25,
        discrepancies: [{ kind: 'block_hash_differs', ref: '12' }],
        limitReached: true,
        backlog: 5,
        routerOnlyBlocks: [12n],
        secondaryLag: { secondaryHead: 40n, head: 50n },
        telemetry: { trusted: 1, open: 0, suspected: 0, anonymity: undefined },
      });
      await Promise.resolve();
    });

    expect(screen.queryByText(/Cancelled\./)).toBeNull();
    expect(screen.queryByText(/Automatic checking stopped/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(runSpy).toHaveBeenCalledTimes(1);
  });

  it('prevents late runScan resolution after chain switch from updating notices or auto-rescan', async () => {
    generateSession();
    window.localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({
        rpcUrls: { '84532': 'https://rpc-base.test', '11155111': 'https://rpc-sep.test' },
      }),
    );

    let rejectLate!: (err: Error) => void;
    vi.spyOn(scanClient, 'runScan').mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectLate = reject;
        }),
    );

    const user = await openScan(
      makeServices({
        loadManifest: loadedManifest,
        createRpc: (c) => Promise.resolve(withManifestChain(chainWithLogs(c.chainId, 500, []))),
      }),
    );

    await user.type(screen.getByLabelText('Start block'), '0');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await waitFor(() => expect(scanClient.runScan).toHaveBeenCalledTimes(1));

    // Switch chain mid-scan (clears running & bumps activeRun)
    await user.selectOptions(
      screen.getByLabelText('Chain'),
      screen.getByRole('option', { name: 'Ethereum Sepolia' }),
    );

    await act(async () => {
      rejectLate(new Error('late stale failure'));
      await Promise.resolve();
    });

    expect(screen.queryByText(/late stale failure/)).toBeNull();
    expect(screen.queryByText(/Cancelled\./)).toBeNull();
  });

  it('keeps new scan running state intact when an aborted prior scan finishes draining concurrently', async () => {
    const pub = generateSession();
    const keys = withSessionSecrets(({ keys: k, signingKey }) => ({
      spendingKeyHex: Array.from(k.spendingSecret, (b) => b.toString(16).padStart(2, '0')).join(''),
      viewingKeyHex: Array.from(k.viewingSecret, (b) => b.toString(16).padStart(2, '0')).join(''),
      signingKeyHex: Array.from(signingKey, (b) => b.toString(16).padStart(2, '0')).join(''),
    }));
    void pub;
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));

    let resolveFirst!: (v: Awaited<ReturnType<typeof scanClient.runScan>>) => void;
    let runCount = 0;
    vi.spyOn(scanClient, 'runScan').mockImplementation(
      () =>
        new Promise((resolve) => {
          runCount += 1;
          if (runCount === 1) resolveFirst = resolve;
          // Second scan intentionally remains in flight.
        }),
    );

    const user = await openScan(
      makeServices({
        loadManifest: loadedManifest,
        createRpc: (c) => Promise.resolve(withManifestChain(chainWithLogs(c.chainId, 500, []))),
      }),
    );

    await user.type(screen.getByLabelText('Start block'), '0');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await waitFor(() => expect(runCount).toBe(1));

    // Reimport session while scan 1 is mid-flight, then immediately start scan 2 before scan 1 drains
    act(() => {
      clearSession();
      importSession(keys);
    });
    await waitFor(() => {
      const start = screen.getByRole<HTMLButtonElement>('button', { name: 'Start scan' });
      expect(start.disabled).toBe(false);
      expect(start.getAttribute('aria-disabled')).toBeNull();
    });
    const freshStart = screen.getByLabelText<HTMLInputElement>('Start block');
    expect(freshStart.value).toBe('');
    await user.type(freshStart, '0');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await waitFor(() => expect(runCount).toBe(2));

    const startBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Start scan' });
    expect(startBtn.disabled).toBe(false);
    expect(startBtn.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(false);

    // Clicking Start scan while running must remain a no-op.
    await user.click(startBtn);
    expect(runCount).toBe(2);

    // Drain aborted scan 1 while scan 2 is still running: running must remain true for scan 2
    await act(async () => {
      resolveFirst({
        matches: [],
        cursor: { nextBlock: 1n },
        scanned: 0,
        discrepancies: [],
        limitReached: false,
      });
      await Promise.resolve();
    });

    expect(startBtn.disabled).toBe(false);
    expect(startBtn.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(false);
    expect(screen.queryByText(/Cancelled\./)).toBeNull();
  });

  it('C6 N1: keeps focus on Start scan while a scan runs and never moves focus to Cancel', async () => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    let finish!: (v: Awaited<ReturnType<typeof scanClient.runScan>>) => void;
    let started = 0;
    vi.spyOn(scanClient, 'runScan').mockImplementation(
      () =>
        new Promise((resolve) => {
          started += 1;
          finish = resolve;
        }),
    );

    const user = await openScan(
      makeServices({
        loadManifest: loadedManifest,
        createRpc: (c) => Promise.resolve(withManifestChain(chainWithLogs(c.chainId, 500, []))),
      }),
    );

    await user.type(screen.getByLabelText('Start block'), '0');
    const startBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Start scan' });
    startBtn.focus();
    expect(document.activeElement).toBe(startBtn);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(started).toBe(1));

    expect(startBtn.disabled).toBe(false);
    expect(startBtn.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(startBtn);
    expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'Cancel' }));
    await user.keyboard('{Enter} ');
    expect(started).toBe(1);
    expect(document.activeElement).toBe(startBtn);

    await act(async () => {
      finish({ matches: [], cursor: { nextBlock: 1n }, scanned: 0, discrepancies: [], limitReached: false });
      await Promise.resolve();
    });
    await waitFor(() => expect(startBtn.getAttribute('aria-disabled')).toBeNull());
    expect(document.activeElement).toBe(startBtn);
  });

  it('unchecks resume checkpoint when deep scan is toggled on', async () => {
    const pub = generateSession();
    const keyId = checkpointKeyId(pub.spendingPublicKey, pub.viewingPublicKey);
    const checkpoints = memoryCheckpoints();
    checkpoints.save(84532, keyId, { nextBlock: 500n });

    const user = await openScan(makeServices({ checkpoints }));
    const resume = screen.getByRole<HTMLInputElement>('checkbox', { name: /Resume from/ });
    const deep = screen.getByRole<HTMLInputElement>('checkbox', { name: /Deep scan/ });

    expect(resume.checked).toBe(true);
    expect(deep.checked).toBe(false);

    await user.click(deep);
    expect(deep.checked).toBe(true);
    expect(resume.checked).toBe(false);
  });

  it('Delete all tags enforces sessionGuard across window.confirm and refuses wipe when session changes', async () => {
    generateSession();
    const services = makeServices();
    const wipeSpy = vi.spyOn(services.vault, 'wipe');
    vi.spyOn(window, 'confirm').mockImplementation(() => {
      generateSession();
      return true;
    });

    const user = await openScan(services);
    await user.click(screen.getByRole('button', { name: 'Delete all tags' }));

    expect(wipeSpy).not.toHaveBeenCalled();
    expect(await screen.findByRole('alert')).toBeTruthy();
  });
});
