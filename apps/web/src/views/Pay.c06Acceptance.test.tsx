// @vitest-environment jsdom
import { eip712DomainSeparator, erc20MetadataAbi, PERMIT_TYPES } from '@ghostpay/chain-adapters';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { privateKeyToAccount } from 'viem/accounts';
import { encodeFunctionResult } from 'viem/utils';
import { beforeEach, describe, expect, it } from 'vitest';
import { readAttempts } from '../lib/duplicateAttemptJournal';
import { buildApproveTx } from '../lib/pay';
import { clearSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import type { Services } from '../lib/services';
import type { WalletInfo } from '../lib/wallet';
import { FAKE_ROUTER } from '../test/fakeManifest';
import { makeParsed, NOW } from '../test/invoiceFixtures';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { mockRpc } from '../test/mockRpc';
import { MockWallet } from '../test/mockWallet';
import { makeServices, renderApp, setHash } from '../test/render';
import { useAutoApprovedWalletDisclosures } from '../test/walletDisclosure';

const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const APPROVE = 'Approve exactly, then send payment in my wallet';
const loaded = (id: number): Services['loadManifest'] => () => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) });
const walletInfo = (w: MockWallet): WalletInfo => ({ id: 'mock', name: 'Mock Wallet', kind: 'eip6963', provider: w });

const disclosures = useAutoApprovedWalletDisclosures();

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  setHash('');
});

describe('Pay: composed #847 + #856 C06 acceptance matrix (M05)', () => {
  it('composes settings invalidation + confirmed revocation generation + partial allowance gate through final payment', async () => {
    const { fragment } = await makeParsed();
    const wallet = new MockWallet();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    let allowance = 25_000_000n; // Pre-existing partial allowance
    const rpc = mockRpc(84532, (method, params) => {
      const s = wallet.sent;
      if (method === 'eth_call') return `0x${allowance.toString(16).padStart(64, '0')}`;
      if (method === 'eth_getTransactionByHash') {
        if (s === undefined) return null;
        if (String(s['to']).toLowerCase() === USDC) allowance = BigInt(`0x${String(s['data']).slice(-64)}`);
        return { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
      }
      if (method === 'eth_getTransactionReceipt') return { transactionHash: params[0], status: '0x1', blockNumber: '0x64', to: s?.['to'] };
      if (method === 'eth_gasPrice') return '0x3b9aca00';
      if (method === 'eth_estimateGas') return '0xfde8';
      throw new Error(`unexpected ${method}`);
    });
    const sends = (): number => wallet.calls.filter((c) => c.method === 'eth_sendTransaction').length;
    setHash(fragment);
    renderApp(makeServices({
      loadManifest: loaded(84532),
      createRpc: () => Promise.resolve(withManifestChain(rpc)),
      discoverWallets: () => Promise.resolve([walletInfo(wallet)]),
    }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' });

    // Partial pre-existing allowance blocks Send/Approve until verified Revoke completes.
    expect(screen.queryByRole('button', { name: APPROVE })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send payment in my wallet' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Revoke approval' }));
    await waitFor(() => { expect(allowance).toBe(0n); });
    expect(sends()).toBe(1);

    // Cross-tab settings change drops the prepared payment while preserving the verified revoke generation.
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc2.test' } }));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: SETTINGS_KEY })); });
    await waitFor(() => { expect(screen.queryByRole('heading', { name: 'Final check before your wallet' })).toBeNull(); });

    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' });
    await user.click(await screen.findByRole('button', { name: APPROVE }));
    await screen.findByRole('heading', { name: 'Submitted' }, { timeout: 5000 });
    expect(sends()).toBe(3); // Revoke + Exact Approve + Payment
    expect(readAttempts().filter((a) => a.status === 'submitted')).toHaveLength(3);
  }, 30_000);

  it('composes canonical ERC-2612 nonce validation with stale deadline recovery and prevents silent permit downgrade', async () => {
    const { fragment } = await makeParsed();
    const payer = privateKeyToAccount(`0x${'cd'.repeat(32)}`);
    const usdcChecksum = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as const;
    const domain = { name: 'USDC', version: '2', chainId: 84532, verifyingContract: usdcChecksum } as const;
    const amount = 100_000_000n;
    let clock = NOW * 1000;
    let currentAllowance = 0n;
    const wallet = new MockWallet({ account: payer.address });
    const signingWallet = {
      id: 'mock',
      name: 'Mock Wallet',
      kind: 'eip6963' as const,
      provider: {
        request: async (args: Parameters<MockWallet['request']>[0]): Promise<unknown> => {
          if (args.method === 'eth_signTypedData_v4') {
            const raw = (args.params as [string, string])[1];
            const td = JSON.parse(raw) as {
              domain: never;
              message: { owner: `0x${string}`; spender: `0x${string}`; value: string; nonce: string; deadline: string };
            };
            return payer.signTypedData({
              domain: td.domain,
              types: PERMIT_TYPES,
              primaryType: 'Permit',
              message: {
                owner: td.message.owner,
                spender: td.message.spender,
                value: BigInt(td.message.value),
                nonce: BigInt(td.message.nonce),
                deadline: BigInt(td.message.deadline),
              },
            });
          }
          return wallet.request(args);
        },
      },
    };
    const rpc = mockRpc(84532, (method, params) => {
      if (method === 'eth_getTransactionByHash') {
        const s = wallet.sent;
        if (s === undefined) return null;
        if (String(s['to']).toLowerCase() === USDC) currentAllowance = BigInt(`0x${String(s['data']).slice(-64)}`);
        return { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
      }
      if (method === 'eth_getTransactionReceipt') return { transactionHash: params[0], status: '0x1', blockNumber: '0x64', to: wallet.sent?.['to'] };
      if (method === 'eth_call') {
        const { data } = params[0] as { data: string };
        if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
        if (data.startsWith('0x3644e515')) return eip712DomainSeparator(domain);
        if (data.startsWith('0x7ecebe00')) return `0x${'0'.repeat(64)}`; // canonical nonce 0
        if (data.startsWith('0xd505accf')) return '0x';
        if (data.startsWith('0xdd62ed3e')) return `0x${currentAllowance.toString(16).padStart(64, '0')}`;
        return `0x${'0'.repeat(64)}`;
      }
      throw new Error(`unexpected ${method}`);
    });
    setHash(fragment);
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    renderApp(makeServices({
      nowMs: () => clock,
      loadManifest: loaded(84532),
      createRpc: () => Promise.resolve(withManifestChain(rpc)),
      discoverWallets: () => Promise.resolve([signingWallet]),
    }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' });
    expect(screen.getByText('payERC20WithPermit')).toBeTruthy();

    // Deadline expires before Send -> drops stale permit without calling eth_sendTransaction.
    clock = (NOW + 20 * 60 + 1) * 1000;
    await user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
    await screen.findByText(/prepared payment has expired/i);
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(0);

    // Re-prepare builds a fresh permit; if allowance is later raised before Send, it blocks without silent downgrade.
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' });
    currentAllowance = amount;
    await user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
    await waitFor(() => { expect(screen.queryByRole('heading', { name: 'Final check before your wallet' })).toBeNull(); });
    expect(screen.getByText(/allowance already covers/i)).toBeTruthy();
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(0);

    // Explicit fallback Prepare uses existing exact allowance after separate disclosure.
    currentAllowance = 0n;
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' });
    expect(screen.getByText('payERC20')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: APPROVE }));
    await screen.findByRole('heading', { name: 'Submitted' }, { timeout: 5000 });
    const sent = wallet.calls.filter((c) => c.method === 'eth_sendTransaction').map((c) => (c.params as [{ to: string; data: string }])[0]);
    expect(sent).toHaveLength(2);
    expect(sent[0]?.data).toBe(buildApproveTx(usdcChecksum, FAKE_ROUTER, amount).data);
    expect(disclosures.methods).toContain('eth_signTypedData_v4');
    expect(disclosures.methods.filter((m) => m === 'eth_sendTransaction')).toHaveLength(2);
  }, 30_000);

  it('keeps ordinary native payment functional alongside post-M04 recovery paths', async () => {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const wallet = new MockWallet();
    const rpc = mockRpc(84532, (method, params) => {
      if (method === 'eth_getTransactionByHash') {
        const s = wallet.sent;
        return s === undefined ? null : { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
      }
      if (method === 'eth_getTransactionReceipt') return { transactionHash: params[0], status: '0x1', blockNumber: '0x64', to: wallet.sent?.['to'] };
      return '0x';
    });
    setHash(fragment);
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    renderApp(makeServices({
      loadManifest: loaded(84532),
      createRpc: () => Promise.resolve(withManifestChain(rpc)),
      discoverWallets: () => Promise.resolve([walletInfo(wallet)]),
    }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' });
    expect(screen.getByText('payNative')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
    await screen.findByRole('heading', { name: 'Submitted' }, { timeout: 5000 });
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);
  });
});
