// @vitest-environment jsdom
import { invoiceDigest } from '@ghostpay/invoice-schema';
import { bytesToHex } from '@noble/hashes/utils.js';
import { checkoutBlock, checkoutReceipt } from '../test/checkoutReceipt';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { clearAllApprovalGenerations } from '../lib/approvalGeneration';
import { beginAttempt, readAttempts, withAttemptJournal } from '../lib/duplicateAttemptJournal';
import { clearSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import type { Services } from '../lib/services';
import { paymentAttemptKey, type WalletInfo } from '../lib/wallet';
import { FAKE_ROUTER } from '../test/fakeManifest';
import { makeParsed } from '../test/invoiceFixtures';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { mockRpc } from '../test/mockRpc';
import { MockWallet } from '../test/mockWallet';
import { makeServices, renderApp, setHash } from '../test/render';
import { approveWalletDisclosure, useAutoApprovedWalletDisclosures } from '../test/walletDisclosure';

beforeEach(() => {
  clearAllApprovalGenerations();
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  setHash('');
});

const APPROVE = 'Approve exactly, then send payment in my wallet';
const SEND = 'Send payment in my wallet';
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const GROSS_AMOUNT = 100_000_000n;
const loaded = (id: number): Services['loadManifest'] => () => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) });
const walletInfo = (w: MockWallet): WalletInfo => ({ id: 'mock', name: 'Mock Wallet', kind: 'eip6963', provider: w });

function word(v: bigint): string {
  return `0x${v.toString(16).padStart(64, '0')}`;
}

async function openPreparedErc20(opts: {
  wallet: MockWallet;
  rpcHandler: Parameters<typeof mockRpc>[1];
  manualDisclosure?: boolean;
}) {
  const { parsed, fragment } = await makeParsed();
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
  const rpc = mockRpc(84532, (method, params) => method === 'eth_chainId' ? '0x14a34' : opts.rpcHandler(method, params));
  setHash(fragment);
  renderApp(makeServices({
    loadManifest: loaded(84532),
    createRpc: () => Promise.resolve(withManifestChain(rpc)),
    discoverWallets: () => Promise.resolve([walletInfo(opts.wallet)]),
  }));
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Continue' }, { timeout: 5000 }));
  await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }, { timeout: 5000 }));
  if (opts.manualDisclosure) await approveWalletDisclosure(user, 'eth_requestAccounts');
  await user.click(await screen.findByRole('button', { name: 'Prepare payment' }, { timeout: 5000 }));
  return { user, parsed };
}

it('keeps payment refusal guidance on repeated attempts before an approval', async () => {
  const wallet = new MockWallet();
  const { user, parsed } = await openPreparedErc20({
    wallet,
    manualDisclosure: true,
    rpcHandler: (method) => {
      if (method === 'eth_call') return word(0n);
      if (method === 'eth_gasPrice') return '0x3b9aca00';
      if (method === 'eth_estimateGas') return '0xfde8';
      throw new Error(`unexpected ${method}`);
    },
  });
  const approve = await screen.findByRole<HTMLButtonElement>('button', { name: APPROVE });
  await withAttemptJournal(store => beginAttempt({
    key: paymentAttemptKey(84532, bytesToHex(invoiceDigest(parsed.invoice))),
    chainId: 84532, kind: 'payment', account: wallet.account,
  }, store));
  const recorded = readAttempts();
  expect(recorded).toMatchObject([{ kind: 'payment', status: 'unknown' }]);
  for (let i = 0; i < 2; i++) {
    await user.click(approve);
    await screen.findByText(/previous wallet attempt for this action already exists/i);
    await waitFor(() => expect(approve.disabled).toBe(false));
    expect(document.body.textContent).toMatch(/unknown outcome and may already have been submitted/i);
    expect(screen.getByText(/ask the seller for a new invoice/i)).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(wallet.calls.filter(call => call.method === 'eth_sendTransaction')).toHaveLength(0);
    expect(readAttempts()).toEqual(recorded);
  }
});

it.each([
  ['cancelled disclosure and external revocation', false, true],
  ['lost payment response and external revocation', true, true],
  ['lost payment response and unchanged allowance', true, false],
] as const)('keeps the confirmed hash and blocks repeat approval after %s', async (_scenario, lost, revoked) => {
  const wallet = new MockWallet();
  const request = wallet.request.bind(wallet);
  const sends = () => wallet.calls.filter(call => call.method === 'eth_sendTransaction').length;
  wallet.request = async args => {
    const result = await request(args);
    if (lost && args.method === 'eth_sendTransaction' && sends() === 2) throw new Error('Lost payment response');
    return result;
  };
  let allowance = 0n;
  const { user } = await openPreparedErc20({
    wallet,
    manualDisclosure: true,
    rpcHandler: (method, params) => {
      const sent = wallet.sent;
      if (method === 'eth_call') return word(allowance);
      if (method === 'eth_getTransactionByHash' && sent !== undefined) {
        if (String(sent['to']).toLowerCase() === USDC) allowance = BigInt(`0x${String(sent['data']).slice(-64)}`);
        return { hash: params[0], from: sent['from'], to: sent['to'], input: sent['data'], value: sent['value'], chainId: '0x14a34' };
      }
      if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
      if (method === 'eth_getTransactionReceipt') return checkoutReceipt(params[0], sent);
      if (method === 'eth_gasPrice') return '0x3b9aca00';
      if (method === 'eth_estimateGas') return '0xfde8';
      throw new Error(`unexpected ${method}`);
    },
  });
  await user.click(await screen.findByRole('button', { name: APPROVE }));
  await approveWalletDisclosure(user, 'eth_sendTransaction');
  if (lost) {
    await approveWalletDisclosure(user, 'eth_sendTransaction');
    await screen.findByText(/unknown outcome and may already have been submitted/i);
  } else {
    await user.click(await screen.findByRole('button', { name: 'Cancel wallet request' }));
  }
  const send = await screen.findByRole<HTMLButtonElement>('button', { name: SEND });
  await waitFor(() => expect(send.disabled).toBe(false));
  expect(allowance).toBe(GROSS_AMOUNT);
  const hash = `0x${'9'.repeat(64)}`;
  const recorded = readAttempts();
  expect(recorded).toMatchObject([
    { kind: 'approval', status: 'submitted', hash },
    ...(lost ? [{ kind: 'payment', status: 'unknown' }] : []),
  ]);

  if (!revoked) {
    await user.click(send);
    await screen.findByText(/approval was confirmed, but the payment was not confirmed/i);
    expect(screen.getByText(/ask the seller for a new invoice/i)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/no payment was sent/i);
    expect(document.body.textContent).toContain(hash);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(sends()).toBe(2);
    expect(readAttempts()).toEqual(recorded);
    return;
  }

  allowance = 0n;
  await user.click(send);
  const retry = await screen.findByRole<HTMLButtonElement>('button', { name: APPROVE });
  if (lost) {
    await screen.findByText(/unknown outcome and may already have been submitted/i);
    expect(document.body.textContent).not.toMatch(/no payment was sent|ask the seller for a new invoice/i);
  } else {
    await screen.findByText(/can no longer be paid as reviewed/i);
    expect(screen.getByText(/ask the seller for a new invoice/i)).toBeTruthy();
  }
  expect(retry.disabled).toBe(true);
  expect(retry.closest('.panel')?.textContent).toContain(hash);
  expect(retry.closest('.panel')?.textContent).toMatch(/already broadcast this approval.*do not repeat it/i);
  expect(screen.queryByRole('button', { name: 'Revoke approval' })).toBeNull();
  await user.click(retry);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(sends()).toBe(lost ? 2 : 1);
  expect(readAttempts()).toEqual(recorded);
}, 30_000);

describe('Pay: M02 ERC-20 allowance correctness across all 8 states', () => {
  const disclosures = useAutoApprovedWalletDisclosures();
  it.each(['unchanged', 'reduced', 'revoked'] as const)('1. Zero allowance -> exact approval (never unlimited), then payment with %s allowance at disclosure', async (scenario) => {
    const wallet = new MockWallet();
    let allowance = 0n;
    const { user } = await openPreparedErc20({
      wallet,
      rpcHandler: (method, params) => {
        const s = wallet.sent;
        if (method === 'eth_call') {
          const paymentReview = disclosures.methods.filter((m) => m === 'eth_sendTransaction').length === 2;
          if (scenario === 'revoked' && paymentReview) return word(0n);
          return word(scenario === 'reduced' && paymentReview ? 1n : allowance);
        }
        if (method === 'eth_getTransactionByHash') {
          if (s === undefined) return null;
          if (String(s['to']).toLowerCase() === USDC) allowance = BigInt(`0x${String(s['data']).slice(-64)}`);
          return { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
        }
        if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
        if (method === 'eth_getTransactionReceipt') return checkoutReceipt(params[0], s);
        if (method === 'eth_gasPrice') return '0x3b9aca00';
        if (method === 'eth_estimateGas') return '0xfde8';
        throw new Error(`unexpected ${method}`);
      },
    });
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    await user.click(screen.getByRole('button', { name: APPROVE }));
    if (scenario === 'revoked') {
      await screen.findByText(/approval was confirmed.*but no payment was sent/i, undefined, { timeout: 5000 });
      const panel = screen.getByRole('heading', { name: 'Token approval confirmed' }).closest('.panel');
      const hash = `0x${'9'.repeat(64)}`;
      expect(panel?.textContent).toContain(hash);
      expect(panel?.textContent).toMatch(/Allowance before this payment\s*0 USDC/i);
      expect(screen.getByRole('button', { name: 'Copy hash' })).toBeTruthy();
      for (const name of [APPROVE, SEND, 'Revoke approval', 'Prepare payment']) {
        expect(screen.queryByRole('button', { name })).toBeNull();
      }
      expect(disclosures.methods).toEqual(['eth_requestAccounts', 'eth_sendTransaction', 'eth_sendTransaction']);
      expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(1);
      expect(readAttempts()).toMatchObject([{ kind: 'approval', status: 'submitted', hash }]);
      return;
    }
    if (scenario === 'reduced') {
      await screen.findByText(/approval was confirmed.*but no payment was sent/i);
      const revoke = screen.getByRole('button', { name: 'Revoke approval' });
      expect(revoke.closest('p')?.textContent).toMatch(/remaining allowance is 0\.000001 USDC/i);
      expect(screen.queryByRole('button', { name: SEND })).toBeNull();
      expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(1);
      expect(readAttempts().map(({ kind, status }) => [kind, status])).toEqual([['approval', 'submitted']]);
      return;
    }
    await screen.findByRole('heading', { name: 'Submitted' }, { timeout: 5000 });
    const txs = wallet.calls.filter((c) => c.method === 'eth_sendTransaction').map((c) => (c.params as [{ to: string; data: string }])[0]);
    expect(txs).toHaveLength(2);
    expect(txs[0]?.to.toLowerCase()).toBe(USDC);
    // Exact integer token amount requested, never MaxUint256 (fff...fff).
    const needHex = GROSS_AMOUNT.toString(16).padStart(64, '0');
    expect(txs[0]?.data.endsWith(needHex)).toBe(true);
    expect(txs[0]?.data).not.toContain('ffffffffffffffffffffffffffffffff');
    expect(txs[1]?.to.toLowerCase()).toBe(FAKE_ROUTER.toLowerCase());
  }, 30_000);

  it('2. Pre-existing partial allowance blocks Send/Approve until verified Revoke, then allows exact approval', async () => {
    const wallet = new MockWallet();
    let allowance = 1n; // 0.000001 USDC pre-existing partial allowance
    const { user } = await openPreparedErc20({
      wallet,
      rpcHandler: (method, params) => {
        const s = wallet.sent;
        if (method === 'eth_call') return word(allowance);
        if (method === 'eth_getTransactionByHash') {
          if (s === undefined) return null;
          if (String(s['to']).toLowerCase() === USDC) allowance = BigInt(`0x${String(s['data']).slice(-64)}`);
          return { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
        }
        if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
        if (method === 'eth_getTransactionReceipt') return checkoutReceipt(params[0], s);
        if (method === 'eth_gasPrice') return '0x3b9aca00';
        if (method === 'eth_estimateGas') return '0xfde8';
        throw new Error(`unexpected ${method}`);
      },
    });
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    expect(screen.getByText(/remaining allowance is 0\.000001 USDC/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: APPROVE })).toBeNull();
    expect(screen.queryByRole('button', { name: SEND })).toBeNull();
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Revoke approval' }));
    const approveBtn = await screen.findByRole('button', { name: APPROVE }, { timeout: 5000 });
    expect(allowance).toBe(0n);

    await user.click(approveBtn);
    await screen.findByRole('heading', { name: 'Submitted' }, { timeout: 5000 });
    expect(allowance).toBe(GROSS_AMOUNT);
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(3);
  }, 30_000);

  it.each(['exact', 'increased'] as const)('3. A pre-existing allowance skips approval and requires review if increased (%s)', async (scenario) => {
    const wallet = new MockWallet();
    let allowance = GROSS_AMOUNT;
    const { user } = await openPreparedErc20({
      wallet,
      rpcHandler: (method, params) => {
        const s = wallet.sent;
        if (method === 'eth_call') return word(allowance);
        if (method === 'eth_getTransactionByHash') {
          return s === undefined ? null : { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
        }
        if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
        if (method === 'eth_getTransactionReceipt') return checkoutReceipt(params[0], s);
        if (method === 'eth_gasPrice') return '0x3b9aca00';
        if (method === 'eth_estimateGas') return '0xfde8';
        throw new Error(`unexpected ${method}`);
      },
    });
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    expect(screen.queryByRole('button', { name: APPROVE })).toBeNull();
    if (scenario === 'increased') {
      allowance *= 5n;
      await user.click(screen.getByRole('button', { name: SEND }));
      await screen.findByText(/Allowance now: 500 USDC/i, undefined, { timeout: 5000 });
      await waitFor(() => expect(screen.getByRole('button', { name: 'Revoke approval' }).hasAttribute('disabled')).toBe(false));
      expect(wallet.sent).toBeUndefined();
      expect(readAttempts()).toEqual([]);
    }
    await user.click(screen.getByRole('button', { name: SEND }));
    await screen.findByRole('heading', { name: 'Submitted' }, { timeout: 5000 });
    const txs = wallet.calls.filter((c) => c.method === 'eth_sendTransaction').map((c) => (c.params as [{ to: string }])[0]);
    expect(txs).toHaveLength(1);
    expect(txs[0]?.to.toLowerCase()).toBe(FAKE_ROUTER.toLowerCase());
  }, 30_000);

  it('3b. S3-19: offers Revoke approval on a reopened invoice when allowance equals the amount due', async () => {
    const wallet = new MockWallet();
    let allowance = GROSS_AMOUNT;
    const { user } = await openPreparedErc20({
      wallet,
      rpcHandler: (method, params) => {
        const s = wallet.sent;
        if (method === 'eth_call') return word(allowance);
        if (method === 'eth_getTransactionByHash') {
          return s === undefined ? null : { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
        }
        if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
        if (method === 'eth_getTransactionReceipt') {
          const data = typeof s?.['data'] === 'string' ? s['data'].toLowerCase() : '';
          if (data.startsWith('0x095ea7b3') && data.length === 138 && data.endsWith('0'.repeat(64))) allowance = 0n;
          return checkoutReceipt(params[0], s);
        }
        if (method === 'eth_gasPrice') return '0x3b9aca00';
        if (method === 'eth_estimateGas') return '0xfde8';
        throw new Error(`unexpected ${method}`);
      },
    });
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    expect(screen.queryByRole('button', { name: APPROVE })).toBeNull();
    expect(screen.getByRole('button', { name: SEND })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Revoke approval' }));
    await screen.findByRole('button', { name: APPROVE }, { timeout: 5000 });
    expect(allowance).toBe(0n);
    expect(screen.queryByRole('button', { name: 'Revoke approval' })).toBeNull();
  }, 30_000);

  it('4. An excessive grant pauses before payment and offers Revoke or an explicit Send', async () => {
    const wallet = new MockWallet();
    let allowance = 0n;
    const { user } = await openPreparedErc20({
      wallet,
      rpcHandler: (method, params) => {
        const s = wallet.sent;
        if (method === 'eth_call') {
          const call = params[0] as { to?: string };
          if (call.to?.toLowerCase() === FAKE_ROUTER.toLowerCase()) return '0x';
          return word(allowance);
        }
        if (method === 'eth_getTransactionByHash') {
          if (s === undefined) return null;
          if (String(s['to']).toLowerCase() === USDC) allowance = GROSS_AMOUNT * 5n;
          return { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
        }
        if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
        if (method === 'eth_getTransactionReceipt') return checkoutReceipt(params[0], s);
        if (method === 'eth_gasPrice') return '0x3b9aca00';
        if (method === 'eth_estimateGas') return '0xfde8';
        throw new Error(`unexpected ${method}`);
      },
    });
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    await user.click(screen.getByRole('button', { name: APPROVE }));
    await screen.findByText(/Your wallet approved more than requested/i, undefined, { timeout: 5000 });
    expect(screen.getByRole('button', { name: 'Revoke approval' })).toBeTruthy();
    const send = screen.getByRole('button', { name: SEND });
    await waitFor(() => expect(send.hasAttribute('disabled')).toBe(false));
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);
    await user.click(send);
    await screen.findByRole('heading', { name: 'Submitted' }, { timeout: 5000 });
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(2);
    expect(wallet.sent?.['to']).toBe(FAKE_ROUTER);
  }, 30_000);

  it('5. Unknown or malformed allowance word fails closed at Prepare and never offers Send', async () => {
    const wallet = new MockWallet();
    await openPreparedErc20({
      wallet,
      rpcHandler: (method) => {
        if (method === 'eth_call') return '0x01';
        throw new Error(`unexpected ${method}`);
      },
    });
    await screen.findByText(/unexpected allowance/i, undefined, { timeout: 5000 });
    expect(screen.queryByRole('heading', { name: 'Final check before your wallet' })).toBeNull();
    expect(screen.queryByRole('button', { name: SEND })).toBeNull();
    expect(screen.queryByRole('button', { name: APPROVE })).toBeNull();
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(0);
  }, 30_000);

  it('6. Failed allowance read on Prepare fails closed cleanly', async () => {
    const wallet = new MockWallet();
    await openPreparedErc20({
      wallet,
      rpcHandler: (method) => {
        if (method === 'eth_call') throw new Error('allowance RPC timeout');
        throw new Error(`unexpected ${method}`);
      },
    });
    const alerts = await screen.findAllByRole('alert', undefined, { timeout: 5000 });
    expect(alerts.length).toBeGreaterThan(0);
    expect(screen.queryByRole('heading', { name: 'Final check before your wallet' })).toBeNull();
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(0);
  }, 30_000);

  it.each(['before', 'during'] as const)('7a. A partial allowance appearing %s disclosure requires Revoke without reserving an approval', async (timing) => {
    const wallet = new MockWallet();
    let prepared = false;
    const { user } = await openPreparedErc20({
      wallet,
      rpcHandler: (method) => {
        if (method === 'eth_call') {
          const changed = prepared && (timing === 'before' || disclosures.methods.includes('eth_sendTransaction'));
          return word(changed ? 5n : 0n);
        }
        if (method === 'eth_gasPrice') return '0x3b9aca00';
        if (method === 'eth_estimateGas') return '0xfde8';
        throw new Error(`unexpected ${method}`);
      },
    });
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    prepared = true;
    await user.click(screen.getByRole('button', { name: APPROVE }));
    expect((await screen.findAllByText(/remaining allowance is 0\.000005 USDC/i, undefined, { timeout: 5000 })).length).toBeGreaterThanOrEqual(1);
    expect(disclosures.methods.includes('eth_sendTransaction')).toBe(timing === 'during');
    expect(readAttempts()).toEqual([]);
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Revoke approval' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: SEND })).toBeNull();
  }, 30_000);

  it('7b. Externally modified allowance (0 -> exact) refuses stale Approve and updates preview to Send', async () => {
    const wallet = new MockWallet();
    let allowance = 0n;
    const { user } = await openPreparedErc20({
      wallet,
      rpcHandler: (method) => {
        if (method === 'eth_call') return word(allowance);
        if (method === 'eth_gasPrice') return '0x3b9aca00';
        if (method === 'eth_estimateGas') return '0xfde8';
        throw new Error(`unexpected ${method}`);
      },
    });
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    allowance = GROSS_AMOUNT;
    await user.click(screen.getByRole('button', { name: APPROVE }));
    await screen.findByText(/can no longer be paid as reviewed/i, undefined, { timeout: 5000 });
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(0);
    expect(await screen.findByRole('button', { name: SEND })).toBeTruthy();
  }, 30_000);

  it('7c. Externally revoked allowance (exact -> 0) refuses Send before wallet prompt', async () => {
    const wallet = new MockWallet();
    let allowance = GROSS_AMOUNT;
    const { user } = await openPreparedErc20({
      wallet,
      rpcHandler: (method) => {
        if (method === 'eth_call') return word(allowance);
        if (method === 'eth_gasPrice') return '0x3b9aca00';
        if (method === 'eth_estimateGas') return '0xfde8';
        throw new Error(`unexpected ${method}`);
      },
    });
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    allowance = 0n;
    await user.click(screen.getByRole('button', { name: SEND }));
    await screen.findByText(/can no longer be paid as reviewed/i, undefined, { timeout: 5000 });
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(0);
    expect((await screen.findByRole<HTMLButtonElement>('button', { name: APPROVE })).disabled).toBe(false);
  }, 30_000);

  it('7d. Externally reduced allowance (exact -> partial) refuses Send and requires Revoke', async () => {
    const wallet = new MockWallet();
    let allowance = GROSS_AMOUNT;
    const { user } = await openPreparedErc20({
      wallet,
      rpcHandler: (method) => {
        if (method === 'eth_call') return word(allowance);
        if (method === 'eth_gasPrice') return '0x3b9aca00';
        if (method === 'eth_estimateGas') return '0xfde8';
        throw new Error(`unexpected ${method}`);
      },
    });
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    allowance = 2n;
    await user.click(screen.getByRole('button', { name: SEND }));
    expect((await screen.findAllByText(/remaining allowance is 0\.000002 USDC/i, undefined, { timeout: 5000 })).length).toBeGreaterThanOrEqual(1);
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Revoke approval' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: SEND })).toBeNull();
  }, 30_000);

  it.each([
    [word(0n), /can no longer be paid as reviewed/i, APPROVE],
    [word(2n), /remaining allowance is 0\.000002 USDC/i, 'Revoke approval'],
    [word(GROSS_AMOUNT * 5n), /Allowance now: 500 USDC/i, 'Revoke approval'],
    ['0x01', /unexpected allowance/i, SEND],
  ] as const)('refuses a changed allowance during payment disclosure (%s) before reserving or sending', async (changed, warning, action) => {
    const wallet = new MockWallet();
    const { user } = await openPreparedErc20({
      wallet,
      rpcHandler: (method, params) => {
        if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
        if ((params[0] as { to: string }).to.toLowerCase() === FAKE_ROUTER.toLowerCase()) return '0x';
        return disclosures.methods.includes('eth_sendTransaction') ? changed : word(GROSS_AMOUNT);
      },
    });
    await user.click(await screen.findByRole('button', { name: SEND }));
    await screen.findAllByText(warning);
    expect(disclosures.methods).toEqual(['eth_requestAccounts', 'eth_sendTransaction']);
    expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(0);
    expect(readAttempts()).toEqual([]);
    await waitFor(() => expect(screen.getByRole('button', { name: action }).hasAttribute('disabled')).toBe(false));
    if (changed === word(2n) || changed === word(0n)) expect(screen.queryByRole('button', { name: SEND })).toBeNull();
  }, 30_000);

  it('8a. Reverted approval tx moves to fail-closed recovery and never blindly retries', async () => {
    const wallet = new MockWallet();
    const { user } = await openPreparedErc20({
      wallet,
      rpcHandler: (method, params) => {
        const s = wallet.sent;
        if (method === 'eth_call') return word(0n);
        if (method === 'eth_getTransactionByHash') {
          return s === undefined ? null : { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
        }
        if (method === 'eth_getTransactionReceipt') return checkoutReceipt(params[0], s, '0x0');
        if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
        if (method === 'eth_gasPrice') return '0x3b9aca00';
        if (method === 'eth_estimateGas') return '0xfde8';
        throw new Error(`unexpected ${method}`);
      },
    });
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    await user.click(screen.getByRole('button', { name: APPROVE }));
    await screen.findByRole('heading', { name: 'Approval sent, verifying' }, { timeout: 5000 });
    await screen.findByText(/approval was not confirmed/i, undefined, { timeout: 5000 });
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);
  }, 30_000);

  it('8b. Ambiguous or rejected approval tx records unknown outcome and blocks duplicate repeat', async () => {
    const wallet = new MockWallet({ rejectSend: true });
    const { user } = await openPreparedErc20({
      wallet,
      rpcHandler: (method) => {
        if (method === 'eth_call') return word(0n);
        if (method === 'eth_gasPrice') return '0x3b9aca00';
        if (method === 'eth_estimateGas') return '0xfde8';
        throw new Error(`unexpected ${method}`);
      },
    });
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    await user.click(screen.getByRole('button', { name: APPROVE }));
    await screen.findByText(/rejected the request/i, undefined, { timeout: 5000 });
    expect(readAttempts().map((a) => [a.kind, a.status])).toEqual([['approval', 'unknown']]);

    await user.click(screen.getByRole('button', { name: APPROVE }));
    await screen.findByText(/previous wallet attempt for this action already exists/i, undefined, { timeout: 5000 });
    expect(document.body.textContent).not.toMatch(/ask the seller for a new invoice/i);
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);
  }, 30_000);
});
