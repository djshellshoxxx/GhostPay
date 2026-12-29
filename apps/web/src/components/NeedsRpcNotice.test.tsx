// @vitest-environment jsdom
import { erc20Abi, type Hex } from '@ghostpay/chain-adapters';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeFunctionData, encodeFunctionData } from 'viem/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../locales/en.json';
import { clearSession, generateSession } from '../lib/session';
import { DEFAULT_SETTINGS, SETTINGS_KEY } from '../lib/settings';
import { ServicesContext, type Services } from '../lib/services';
import type { WalletInfo } from '../lib/wallet';
import { AppContext, resetSweepAttemptsForTests, type AppState } from '../state';
import { checkoutBlock, checkoutReceipt } from '../test/checkoutReceipt';
import { FAKE_ROUTER } from '../test/fakeManifest';
import { generateWaivedSession } from '../test/keys';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { mockRpc, type RpcHandler } from '../test/mockRpc';
import { makeParsed } from '../test/invoiceFixtures';
import { MOCK_ACCOUNT, MockWallet } from '../test/mockWallet';
import { makeServices, renderApp, setHash } from '../test/render';
import { useAutoApprovedWalletDisclosures } from '../test/walletDisclosure';
import { findChain } from '@ghostpay/chain-adapters';
import type { PolicyRecord } from '@ghostpay/policy-scheme';
import { attemptTxDigest, beginAttempt, finishAttempt } from '../lib/duplicateAttemptJournal';
import { PolicyReceive } from '../features/policy/PolicyReceive';
import { PolicyView } from '../features/policy/PolicyView';
import { POLICY_FLAG } from '../features/policy/flag';
import type { PolicyChainDeployment } from '../features/policy/chain';
import type { ScanMatch } from '../lib/scanClient';
import { Sweep } from '../views/Sweep';
import { isNeedsRpcMessage, NeedsRpcNotice } from './NeedsRpcNotice';
import { WalletAttempts } from './WalletAttempts';

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  resetSweepAttemptsForTests();
});
afterEach(() => { cleanup(); });
useAutoApprovedWalletDisclosures();

const loaded: Services['loadManifest'] = (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) });
const SETTINGS_BUTTON = { name: /open settings/i } as const;

const mainNav = (name: string): HTMLElement => within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name });

describe('isNeedsRpcMessage', () => {
  it('recognises exactly the messages that ask the user to configure an RPC', () => {
    expect(isNeedsRpcMessage({ key: 'rpcSetup.manifest.needsRpc' })).toBe(true);
    expect(isNeedsRpcMessage({ key: 'scan.error.noRpc' })).toBe(true);
    expect(isNeedsRpcMessage({ key: 'sweep.balanceRead.noRpc' })).toBe(true);
    expect(isNeedsRpcMessage({ key: 'registry.noRpc' })).toBe(true);
    expect(isNeedsRpcMessage({ error: { key: 'rpcSetup.manifest.needsRpc' } })).toBe(true);
  });

  // Checkout messages that can appear after an RPC was removed mid flow.
  const CHECKOUT_KEYS = [
    'error.payExec.approvingATokenNeedsAnRPCForThisChainConfigure',
    'error.payExec.revokingNeedsAnRPCForThisChainConfigureOneIn',
    'error.payExec.aPermitPaymentNeedsAnRPCToReadTheToken',
    'error.pay.thisInvoiceIsPricedInFiatConfigureAnRPCFor',
    'error.pay.aGasBufferNeedsAnRPCForThisChainTo',
  ] as const;

  it.each(CHECKOUT_KEYS)('recognises the checkout message %s', (key) => {
    expect(key in en.messages).toBe(true);
    expect(isNeedsRpcMessage({ key })).toBe(true);
  });

  it('leaves no catalog message that asks for an RPC in Settings without the action or a named follow-up', () => {
    const followUps: readonly string[] = [];
    for (const key of ['policy.error.noRpc', 'walletAttempts.rpcRequired']) {
      expect(key in en.messages).toBe(true);
      expect(isNeedsRpcMessage({ key })).toBe(true);
    }
    const asksForRpc = /\b(?:configure|set an RPC)\b[^.]*\bin Settings\b/i;
    const unclassified = Object.entries(en.messages as Record<string, string>)
      .filter(([key, text]) => asksForRpc.test(text) && !isNeedsRpcMessage({ key }) && !followUps.includes(key))
      .map(([key]) => key);
    expect(unclassified).toEqual([]);
  });

  it('does not offer the action for other refusals, plain strings or hostile lookalikes', () => {
    expect(isNeedsRpcMessage(undefined)).toBe(false);
    expect(isNeedsRpcMessage({ key: 'rpcSetup.manifest.chainMismatch' })).toBe(false);
    expect(isNeedsRpcMessage({ key: 'scan.error.manifestMismatch' })).toBe(false);
    expect(isNeedsRpcMessage('An RPC for this chain is needed to verify the contracts. Configure one in Settings.')).toBe(false);
    expect(isNeedsRpcMessage({ key: 'constructor' })).toBe(false);
    expect(isNeedsRpcMessage({ key: '__proto__' })).toBe(false);
    expect(isNeedsRpcMessage({ error: 'scan.error.noRpc' })).toBe(false);
  });
});

describe('NeedsRpcNotice', () => {
  function appWith(setView: AppState['setView']): AppState {
    return {
      view: 'pay', setView, settings: DEFAULT_SETTINGS, updateSettings: () => true, session: undefined, fragment: 'keep-me',
      setFragment: vi.fn(), matches: [], setMatches: () => undefined, sweepTarget: undefined, selectForSweep: () => undefined,
      getRpc: () => Promise.resolve(undefined), getSecondaryRpc: () => Promise.resolve(undefined), announce: () => undefined,
    };
  }

  it('shows its message with one named Open Settings button that only opens Settings', () => {
    const setView = vi.fn();
    const app = appWith(setView);
    render(<AppContext.Provider value={app}><NeedsRpcNotice kind="error">Configure an RPC first.</NeedsRpcNotice></AppContext.Provider>);
    const notice = screen.getByRole('alert');
    expect(notice.textContent).toContain('Configure an RPC first.');
    const button = within(notice).getByRole<HTMLButtonElement>('button', SETTINGS_BUTTON);
    expect(button.type).toBe('button');
    fireEvent.click(button);
    expect(setView).toHaveBeenCalledTimes(1);
    expect(setView).toHaveBeenCalledWith('settings');
    // Leaving for Settings must not drop the pending invoice link or touch any other app state.
    expect(app.setFragment).not.toHaveBeenCalled();
  });

  it('uses a warning notice by default and keeps extra children before the action', () => {
    render(<AppContext.Provider value={appWith(vi.fn())}><NeedsRpcNotice>Body <b>extra</b></NeedsRpcNotice></AppContext.Provider>);
    const notice = screen.getByRole('note');
    expect(notice.className).toContain('notice-warn');
    expect(notice.textContent).toMatch(/Body extra\s*Open Settings$/);
  });

  it('gives its button a 44 px touch target', () => {
    render(<AppContext.Provider value={appWith(vi.fn())}><NeedsRpcNotice>Body</NeedsRpcNotice></AppContext.Provider>);
    const button = screen.getByRole('button', SETTINGS_BUTTON);
    expect(button.classList.contains('btn')).toBe(true);
    const css = readFileSync(join(import.meta.dirname, '../styles/app.css'), 'utf8');
    const tokens = readFileSync(join(import.meta.dirname, '../styles/tokens.css'), 'utf8');
    expect(css).toContain("@import './tokens.css';");
    expect(css).toMatch(/\n\.btn\s*\{[^}]*min-height:\s*var\(--control-height\);/);
    expect(tokens).toMatch(/:root\s*\{[^}]*--control-height:\s*44px;/);
  });
});

describe('Pay review without an RPC', () => {
  it('offers Open Settings, moves focus to main, and keeps the invoice so the user can come back', async () => {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    setHash(fragment);
    renderApp(makeServices({ loadManifest: loaded }));
    const user = userEvent.setup();
    expect(await screen.findByText(/RPC for this chain is needed to verify/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Continue' }).disabled).toBe(true);

    await user.click(screen.getByRole('button', SETTINGS_BUTTON));

    expect(await screen.findByRole('heading', { level: 2, name: 'Settings' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Review payment' })).toBeNull();
    expect(document.activeElement).toBe(document.getElementById('main'));

    await user.click(mainNav('Pay'));
    expect(await screen.findByRole('heading', { level: 2, name: 'Review payment' })).toBeTruthy();
    expect(await screen.findByText(/RPC for this chain is needed to verify/)).toBeTruthy();
    expect(screen.getByRole('button', SETTINGS_BUTTON)).toBeTruthy();
  });

  it('shows no Settings action for a refusal that more Settings cannot fix', async () => {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    setHash(fragment);
    renderApp(makeServices({ loadManifest: () => Promise.resolve({ status: 'invalid', reason: { key: 'rpcSetup.manifest.failedValidation' } }) }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Review payment' })).toBeTruthy();
    expect(screen.queryByRole('button', SETTINGS_BUTTON)).toBeNull();
  });
});

const USDC_BASE_SEPOLIA = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const L2_FEE_ORACLE = '0x420000000000000000000000000000000000000F';
const APPROVE_BUTTON = 'Approve exactly, then send payment in my wallet';

/**
 * A token checkout at its final check, with an RPC saved. The first wallet send (the approval) waits for `gate`; an
 * approval that goes through sets the allowance the chain then reports.
 */
async function toPreparedTokenCheckout(gate: Promise<void>): Promise<{ readonly user: ReturnType<typeof userEvent.setup>; readonly sends: () => number }> {
  const wallet = new MockWallet();
  const real = wallet.request.bind(wallet);
  const allowanceQuery = encodeFunctionData({ abi: erc20Abi, functionName: 'allowance', args: [MOCK_ACCOUNT, FAKE_ROUTER] });
  let allowance = 0n;
  let sends = 0;
  vi.spyOn(wallet, 'request').mockImplementation(async (args) => {
    if (args.method !== 'eth_sendTransaction') return real(args);
    if (++sends === 1) await gate;
    return real(args);
  });
  const answers: RpcHandler = (method, params) => {
    if (method === 'eth_chainId') return '0x14a34';
    const sent = wallet.sent;
    if (method === 'eth_getTransactionByHash') return sent === undefined ? null : { hash: params[0], from: sent['from'], to: sent['to'], input: sent['data'], value: sent['value'], chainId: '0x14a34' };
    if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
    if (method === 'eth_getTransactionReceipt') {
      const receipt = checkoutReceipt(params[0], sent);
      if (receipt?.status === '0x1' && sent !== undefined && String(sent['to']).toLowerCase() === USDC_BASE_SEPOLIA) {
        const call = decodeFunctionData({ abi: erc20Abi, data: sent['data'] as Hex });
        if (call.functionName === 'approve' && call.args[0] === FAKE_ROUTER) allowance = call.args[1];
      }
      return receipt;
    }
    if (method === 'eth_gasPrice') return '0x3b9aca00';
    if (method === 'eth_call') {
      const { to, data } = params[0] as { to?: string; data?: string };
      if (to === L2_FEE_ORACLE) return `0x${'0'.repeat(64)}`;
      if (to?.toLowerCase() === USDC_BASE_SEPOLIA && data === allowanceQuery) return `0x${allowance.toString(16).padStart(64, '0')}`;
    }
    return '0x';
  };
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
  const { fragment } = await makeParsed({});
  const info: WalletInfo = { id: 'mock', name: 'Mock Wallet', kind: 'eip6963', provider: wallet };
  setHash(fragment);
  renderApp(makeServices({
    createRpc: () => Promise.resolve(withManifestChain(mockRpc(84532, answers))),
    loadManifest: loaded,
    discoverWallets: () => Promise.resolve([info]),
  }));
  const user = userEvent.setup();
  await waitFor(() => { expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Continue' }).disabled).toBe(false); });
  await user.click(screen.getByRole('button', { name: 'Continue' }));
  await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
  await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
  await screen.findByRole('heading', { name: 'Final check before your wallet' });
  return { user, sends: () => sends };
}

/** Another tab saves settings without an RPC for any chain. */
function otherTabRemovesRpc(): void {
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: {} }));
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: SETTINGS_KEY })); });
}

describe('Pay after an approval, with the RPC removed in another tab', () => {
  async function approvedThenRpcRemoved() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const checkout = await toPreparedTokenCheckout(gate);
    await checkout.user.click(screen.getByRole('button', { name: APPROVE_BUTTON }));
    await waitFor(() => { expect(checkout.sends()).toBe(1); });
    otherTabRemovesRpc();
    release();
    await screen.findByText(/Allowance now: 100 USDC/);
    return checkout;
  }

  it('offers Open Settings on the revocation refusal, which tells the user to configure an RPC', async () => {
    const { user, sends } = await approvedThenRpcRemoved();
    const revoke = (): HTMLButtonElement => screen.getByRole<HTMLButtonElement>('button', { name: 'Revoke approval' });
    await waitFor(() => { expect(revoke().disabled).toBe(false); });
    await user.click(revoke());
    // A changed Settings route requires manifest verification before revocation can reach the wallet.
    const notice = (await screen.findByText(en.messages['rpcSetup.manifest.needsRpc'])).closest('.notice');
    expect(notice).not.toBeNull();
    // The wallet was not asked again: only the approval was ever sent.
    expect(sends()).toBe(1);

    await user.click(within(notice as HTMLElement).getByRole('button', SETTINGS_BUTTON));
    expect(await screen.findByRole('heading', { level: 2, name: 'Settings' })).toBeTruthy();
    expect(document.activeElement).toBe(document.getElementById('main'));
  });

  it('keeps the approved-payment outcome and offers Open Settings when Send is refused for a missing RPC', async () => {
    const { user, sends } = await approvedThenRpcRemoved();
    const send = (): HTMLButtonElement => screen.getByRole<HTMLButtonElement>('button', { name: 'Send payment in my wallet' });
    await waitFor(() => { expect(send().disabled).toBe(false); });
    await user.click(send());
    const outcome = await screen.findByText(/Approval was confirmed, but no payment was sent/);
    const notice = outcome.closest('.notice');
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain(en.messages['rpcSetup.manifest.needsRpc']);
    expect(sends()).toBe(1);

    await user.click(within(notice as HTMLElement).getByRole('button', SETTINGS_BUTTON));
    expect(await screen.findByRole('heading', { level: 2, name: 'Settings' })).toBeTruthy();
    expect(document.activeElement).toBe(document.getElementById('main'));
  });
});

describe('Scan without an RPC', () => {
  it('offers Open Settings on the configure-an-RPC message', async () => {
    generateSession();
    renderApp(makeServices({ loadManifest: loaded }));
    const user = userEvent.setup();
    await user.click(mainNav('Scan and receive'));
    await user.selectOptions(screen.getByLabelText('Chain'), screen.getByRole('option', { name: 'Base Sepolia' }));
    await user.type(screen.getByLabelText('Start block'), '0');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/Configure an RPC/);

    await user.click(within(alert).getByRole('button', SETTINGS_BUTTON));
    expect(await screen.findByRole('heading', { level: 2, name: 'Settings' })).toBeTruthy();
    expect(document.activeElement).toBe(document.getElementById('main'));
  });
});

describe('Registry without an RPC', () => {
  it('offers Open Settings on the configure-an-RPC message', async () => {
    renderApp(makeServices());
    const user = userEvent.setup();
    await user.click(mainNav('Public registry'));
    await user.type(screen.getByLabelText(/Wallet address/), `0x${'11'.repeat(20)}`);
    await user.click(screen.getByRole('button', { name: 'Look up' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/Set an RPC endpoint/);

    await user.click(within(alert).getByRole('button', SETTINGS_BUTTON));
    expect(await screen.findByRole('heading', { level: 2, name: 'Settings' })).toBeTruthy();
  });

  it.each([
    ['publish', 'Review publish transaction'],
    ['clear', 'Review clear transaction'],
  ] as const)('offers Open Settings when a connected wallet reviews a %s with no RPC saved', async (_action, reviewButton) => {
    generateWaivedSession();
    const info: WalletInfo = { id: 'mock', name: 'Mock Wallet', kind: 'eip6963', provider: new MockWallet({ chainId: 11155111 }) };
    renderApp(makeServices({ discoverWallets: () => Promise.resolve([info]) }));
    const user = userEvent.setup();
    await user.click(mainNav('Public registry'));
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Find wallets' }));
    await user.click(await screen.findByRole('button', { name: 'Connect Mock Wallet' }));
    await user.click(await screen.findByRole('button', { name: reviewButton }));
    const notice = (await screen.findByText(/Set an RPC endpoint/)).closest('.notice');
    expect(notice).not.toBeNull();
    // The review needs the chain check first, so nothing was prepared for the wallet.
    expect(screen.queryByRole('heading', { name: 'Transaction review' })).toBeNull();

    await user.click(within(notice as HTMLElement).getByRole('button', SETTINGS_BUTTON));
    expect(await screen.findByRole('heading', { level: 2, name: 'Settings' })).toBeTruthy();
  });
});

describe('Sweep without an RPC', () => {
  const CHAIN = 84532;
  const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
  interface MountOptions { readonly setView: AppState['setView']; readonly getRpc?: AppState['getRpc']; readonly erc20?: boolean }
  function mountSweep(options: MountOptions) {
    const match = {
      chainId: CHAIN, stealthAddress: '0x1111111111111111111111111111111111111111', viaRouter: false, tagMatches: true, receipt: 'claimed',
      metadata: options.erc20 === true ? { kind: 'erc20', token: USDC } : { kind: 'native' }, announcement: {},
    } as unknown as ScanMatch;
    const app: AppState = {
      view: 'sweep', setView: options.setView, settings: { ...DEFAULT_SETTINGS, rpcUrls: {}, ...(options.erc20 === true ? { relayerUrl: 'https://relayer.test' } : {}) },
      updateSettings: () => true, session: generateSession(),
      fragment: undefined, setFragment: () => undefined, matches: [match], setMatches: () => undefined,
      sweepTarget: { match, chainId: CHAIN }, selectForSweep: () => undefined,
      getRpc: options.getRpc ?? (() => Promise.resolve(undefined)), getSecondaryRpc: () => Promise.resolve(undefined), announce: () => undefined,
    };
    return render(
      <ServicesContext.Provider value={makeServices({ loadManifest: loaded })}><AppContext.Provider value={app}><Sweep /></AppContext.Provider></ServicesContext.Provider>,
    );
  }

  it('offers Open Settings on the balance-read message', async () => {
    const setView = vi.fn();
    mountSweep({ setView });
    fireEvent.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
    const notice = (await screen.findByText(/No RPC is configured for this chain in Settings/)).closest('.notice');
    expect(notice).not.toBeNull();
    fireEvent.click(within(notice as HTMLElement).getByRole('button', SETTINGS_BUTTON));
    expect(setView).toHaveBeenCalledWith('settings');
  });

  it('offers a single Open Settings action while the balance message is shown', async () => {
    mountSweep({ setView: vi.fn() });
    expect(screen.queryByRole('button', SETTINGS_BUTTON)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
    await waitFor(() => { expect(screen.getAllByRole('button', SETTINGS_BUTTON)).toHaveLength(1); });
  });

  it('offers Open Settings when the RPC is gone by the time the contracts are checked for a quote', async () => {
    const chain = mockRpc(CHAIN, (method) => {
      if (method === 'eth_call') return `0x${(5_000_000n).toString(16).padStart(64, '0')}`;
      throw new Error(`unexpected ${method}`);
    });
    const getRpc = vi.fn<AppState['getRpc']>().mockResolvedValueOnce(chain).mockResolvedValue(undefined);
    const setView = vi.fn();
    mountSweep({ setView, erc20: true, getRpc });
    // The loader can resolve before React commits the new quote scope. This control
    // only renders with the loaded manifest. Wait for both the commit and the balance.
    expect(await screen.findByRole('heading', { name: 'Import destination QR' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
    expect(await screen.findByText('5 USDC')).toBeTruthy();
    expect(getRpc).toHaveBeenCalledTimes(1);
    expect(getRpc).toHaveBeenNthCalledWith(1, CHAIN);
    await waitFor(() => { expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Get relayer quote' }).disabled).toBe(false); });
    fireEvent.click(screen.getByRole('button', { name: 'Get relayer quote' }));
    // Authorization reads the vault before this second lookup. Check that the
    // quote actually reached it rather than resolving against a stale context.
    await waitFor(() => { expect(getRpc).toHaveBeenCalledTimes(2); });
    expect(getRpc).toHaveBeenNthCalledWith(2, CHAIN);
    const notice = (await screen.findByText(/RPC for this chain is needed to verify the contracts/)).closest('.notice');
    expect(notice).not.toBeNull();
    fireEvent.click(within(notice as HTMLElement).getByRole('button', SETTINGS_BUTTON));
    expect(setView).toHaveBeenCalledWith('settings');
  });
});

describe('PolicyView, PolicyReceive and WalletAttempts without an RPC', () => {
  function appState(overrides: Partial<AppState> = {}): AppState {
    return {
      view: 'policy', setView: vi.fn(), settings: DEFAULT_SETTINGS, updateSettings: () => true, session: undefined,
      fragment: undefined, setFragment: () => undefined, matches: [], setMatches: () => undefined,
      sweepTarget: undefined, selectForSweep: () => undefined,
      getRpc: () => Promise.resolve(undefined), getSecondaryRpc: () => Promise.resolve(undefined), announce: () => undefined,
      ...overrides,
    };
  }

  it('PolicyView offers Open Settings when verifying on-chain with no RPC', async () => {
    vi.stubEnv(POLICY_FLAG, '1');
    try {
      const setView = vi.fn();
      render(
        <ServicesContext.Provider value={makeServices()}>
          <AppContext.Provider value={appState({ setView })}><PolicyView /></AppContext.Provider>
        </ServicesContext.Provider>,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Verify on-chain' }));
      const notice = (await screen.findByText(en.messages['policy.error.noRpc'])).closest('.notice');
      expect(notice).not.toBeNull();
      fireEvent.click(within(notice as HTMLElement).getByRole('button', SETTINGS_BUTTON));
      expect(setView).toHaveBeenCalledWith('settings');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('PolicyReceive offers Open Settings when scanning with no RPC', async () => {
    const setView = vi.fn();
    const session = generateSession();
    const chain = findChain(84532)!;
    const deployment = {
      factory: `0x${'1'.repeat(40)}`, implementation: `0x${'2'.repeat(40)}`, router: `0x${'3'.repeat(40)}`,
      feeRecipient: `0x${'4'.repeat(40)}`, announcer: `0x${'5'.repeat(40)}`,
    } as unknown as PolicyChainDeployment;
    const record = { metaAddress: 'st:eth:0x', policyHash: `0x${'6'.repeat(64)}` } as unknown as PolicyRecord;
    render(
      <ServicesContext.Provider value={makeServices()}>
        <AppContext.Provider value={appState({ setView, session })}>
          <PolicyReceive ctx={{ chain, deployment, wallet: undefined, records: [record], addRecord: () => false, assertDeploymentCurrent: () => undefined }} />
        </AppContext.Provider>
      </ServicesContext.Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Scan for policy payments' }));
    const notice = (await screen.findByText(en.messages['policy.error.noRpc'])).closest('.notice');
    expect(notice).not.toBeNull();
    fireEvent.click(within(notice as HTMLElement).getByRole('button', SETTINGS_BUTTON));
    expect(setView).toHaveBeenCalledWith('settings');
  });

  it('WalletAttempts offers Open Settings when checking an attempt with no RPC configured', async () => {
    const setView = vi.fn();
    const from: Hex = `0x${'1'.repeat(40)}`;
    const to = `0x${'2'.repeat(40)}`;
    const hash = `0x${'b'.repeat(64)}`;
    const attempt = beginAttempt({ key: hash, chainId: 84532, account: from, kind: 'payment', txDigest: attemptTxDigest(84532, from, to, '0x', 1n) }, window.localStorage);
    finishAttempt(attempt, hash, window.localStorage);
    const wallet = { account: from, chainId: 84532, wallet: { id: 'fixture', name: 'Fixture', kind: 'injected' as const, provider: new MockWallet({ account: from, chainId: 84532 }) } };
    render(
      <AppContext.Provider value={appState({ setView })}>
        <WalletAttempts wallet={wallet} getRpc={() => Promise.resolve(undefined)} />
      </AppContext.Provider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Check status on my RPC' }));
    const notice = (await screen.findByText(en.messages['walletAttempts.rpcRequired'])).closest('.notice');
    expect(notice).not.toBeNull();
    fireEvent.click(within(notice as HTMLElement).getByRole('button', SETTINGS_BUTTON));
    expect(setView).toHaveBeenCalledWith('settings');
  });
});
