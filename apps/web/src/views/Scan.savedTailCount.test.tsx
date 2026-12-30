// @vitest-environment jsdom
import { cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it } from 'vitest';
import { CHAINS } from '@ghostpay/chain-adapters';
import { clearSession, importSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import { FAKE_ANNOUNCER } from '../test/fakeManifest';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { InlineWorker } from '../test/inlineWorker';
import { makeLog } from '../test/announcements';
import { chainWithLogs } from '../test/mockChain';
import { makeServices, renderApp } from '../test/render';

afterEach(() => {
  cleanup();
  clearSession();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

it('counts only the still missing payment when a resume rediscovers one of two in the same block', async () => {
  clearSession();
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
  const scalar = (n: number) => n.toString(16).padStart(64, '0');
  const { metaAddress } = importSession({ spendingKeyHex: scalar(11), viewingKeyHex: scalar(12), signingKeyHex: scalar(13) });
  const at = (index: number) => makeLog({ announcer: FAKE_ANNOUNCER, metaAddress, block: 120, index, caller: `0x${'8'.repeat(40)}` });
  const a = at(0);
  const b = at(1);
  const tip = 119 + CHAINS.find((c) => c.chainId === 84532)!.finalityDepth;
  const data = new Map<string, string>();
  let rpc = chainWithLogs(84532, tip, [a.log, b.log]);
  const services = makeServices({
    loadManifest: (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id), trust: 'unsigned-dev', warning: 'UNSIGNED DEV MANIFEST: test.' }),
    createRpc: () => Promise.resolve(withManifestChain(rpc)),
    createScanWorker: () => new InlineWorker(),
    privateScanStore: {
      read: (key) => Promise.resolve(data.get(key) ?? null),
      compareAndSwap: (key, expected, next, guard) => {
        guard();
        if ((data.get(key) ?? null) !== expected) return Promise.resolve(false);
        data.set(key, next);
        return Promise.resolve(true);
      },
    },
  });
  const user = userEvent.setup();
  const scan = async (resume: boolean) => {
    const view = renderApp(services);
    await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Scan and receive' }));
    await user.selectOptions(screen.getByLabelText('Chain'), screen.getByRole('option', { name: 'Base Sepolia' }));
    if (resume) await screen.findByText(/^2 saved payment observations\./);
    await user.click(await screen.findByRole('button', { name: 'Start scan' }));
    return view;
  };
  const first = await scan(false);
  await screen.findByText(/Finished\./);
  first.unmount();

  rpc = chainWithLogs(84532, tip + 30, [a.log]);
  const partial = await scan(true);
  const warning = await screen.findByText(/saved payment observations were not re-checked/);
  expect(warning.textContent).toMatch(/^1 saved payment observations were not re-checked/);
  expect(screen.getByText(a.stealthAddress)).toBeTruthy();
  expect(screen.queryByText(/Finished\./)).toBeNull();
  partial.unmount();

  rpc = chainWithLogs(84532, tip + 31, [a.log, b.log]);
  await scan(true);
  await screen.findByText(/Finished\./);
  expect(screen.queryByText(/saved payment observations were not re-checked/)).toBeNull();
  expect(screen.getByText(a.stealthAddress)).toBeTruthy();
  expect(screen.getByText(b.stealthAddress)).toBeTruthy();
});
