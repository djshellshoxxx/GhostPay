// @vitest-environment jsdom
import type { Address, Hex, RpcClient } from '@ghostpay/chain-adapters';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryKeyVaultStore, setKeyVaultStoreForTests } from '../lib/keyVault';
import type { ScanMatch } from '../lib/scanClient';
import { ServicesContext } from '../lib/services';
import { clearSession, generateSession } from '../lib/session';
import { DEFAULT_SETTINGS, SETTINGS_KEY } from '../lib/settings';
import * as sweepLib from '../lib/sweep';
import { AppContext, refreshSweepAttemptsForTests, resetSweepAttemptsForTests, type AppState } from '../state';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { makeServices } from '../test/render';
import { Sweep } from './Sweep';

const CHAIN = 84532;
const OWNER = '0x5555555555555555555555555555555555555555' as Address;
const DEST = '0x6666666666666666666666666666666666666666' as Address;
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as Address;
const HASH_1: Hex = `0x${'aa'.repeat(32)}`;
const GAS_LINK_TEXT = 'Funding gas from a known wallet publicly links that wallet to this payment.';
const RPC_DISCLOSURE_TEXT = 'Reviewing sends the one-time address, destination and, for token transfers, the token contract to your configured RPC provider. Review does not sign or broadcast a transaction.';

function mountSweep(kind: 'native' | 'erc20'): void {
  const inner: RpcClient = {
    chainId: CHAIN,
    request: (method) => {
      if (method === 'eth_getBalance') return Promise.resolve(`0x${(500_000_000_000_000_000n).toString(16)}`);
      if (method === 'eth_call') return Promise.resolve(`0x${(1_000_000n).toString(16).padStart(64, '0')}`);
      return Promise.resolve(null);
    },
    blockNumber: () => Promise.resolve(0n),
    getBlock: () => Promise.resolve(null),
    getLogs: () => Promise.resolve([]),
  };
  const rpc = withManifestChain(inner);
  const match = {
    chainId: CHAIN,
    stealthAddress: OWNER,
    viaRouter: false,
    tagMatches: true,
    receipt: 'claimed',
    metadata: kind === 'native' ? { kind: 'native' } : { kind: 'erc20', token: USDC, netAmount: 1_000_000n },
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
    getRpc: () => Promise.resolve(rpc),
    getSecondaryRpc: () => Promise.resolve(undefined),
    announce: () => undefined,
  };
  const services = makeServices({
    loadManifest: (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) }),
  });
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, rpcUrls: app.settings.rpcUrls }));
  render(
    <ServicesContext.Provider value={services}>
      <AppContext.Provider value={app}>
        <Sweep />
      </AppContext.Provider>
    </ServicesContext.Provider>,
  );
}

beforeEach(async () => {
  await refreshSweepAttemptsForTests(true);
  clearSession();
  setKeyVaultStoreForTests(new MemoryKeyVaultStore());
  window.localStorage.clear();
  window.sessionStorage.clear();
  resetSweepAttemptsForTests();
  await refreshSweepAttemptsForTests();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Sweep direct gas-linkability and RPC review disclosures (#842)', () => {
  it('warns about token gas funding and discloses RPC access before and during review', async () => {
    const review = vi.spyOn(sweepLib, 'reviewDirectSweep').mockImplementation(({ target, destination, amount }) =>
      Promise.resolve<sweepLib.DirectSweepReview>({
        owner: target.owner,
        destination,
        sent: amount,
        feeBudget: 42_000_000_000_000n,
        gas: 21_000n,
        maxFeePerGas: 2_000_000_000n,
        maxGasCost: 42_000_000_000_000n,
        reviewedAt: 1_800_000_000,
        digest: HASH_1,
        simulation: 'ok',
      }),
    );

    mountSweep('erc20');
    expect(screen.getByText(GAS_LINK_TEXT)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
    await screen.findByText('1 USDC');
    fireEvent.change(screen.getByLabelText('Destination address (your own wallet)'), { target: { value: DEST } });
    expect(screen.getByText(RPC_DISCLOSURE_TEXT)).toBeTruthy();
    expect(review).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Review direct sweep', description: RPC_DISCLOSURE_TEXT }));

    const region = await screen.findByRole('region', { name: 'Review direct sweep' });
    expect(region.textContent).toContain(RPC_DISCLOSURE_TEXT);
  });

  it('does not show the token gas-funding warning for native sweeps', () => {
    mountSweep('native');
    expect(screen.queryByText(GAS_LINK_TEXT)).toBeNull();
    expect(screen.getByText(RPC_DISCLOSURE_TEXT)).toBeTruthy();
  });
});
