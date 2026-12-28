// @vitest-environment jsdom
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';
import { checkpointKeyId } from '../lib/scanClient';
import * as scanClient from '../lib/scanClient';
import { clearSession, generateSession, importSession, withSessionSecrets } from '../lib/session';
import * as sessionModule from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import { SOURCE_TRANSLATOR } from '../i18n/context';
import { FAKE_ANNOUNCER, FAKE_ROUTER } from '../test/fakeManifest';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { InlineWorker } from '../test/inlineWorker';
import { makeLog } from '../test/announcements';
import { chainWithLogs, MOCK_HEAD } from '../test/mockChain';
import { makeServices, memoryCheckpoints, renderApp } from '../test/render';
import type { Services } from '../lib/services';
import { verifyReceipt } from '../lib/receipts';
import { RECONCILIATION_LEDGER_DATA_KEY } from '../lib/reconciliationLedger';
import type { ReconciliationVaultStore } from '../lib/reconciliationVault';
import { captureSessionGuard, revealViewingKey } from '../lib/session';
import { ghostPayRouterAbi, grossForNet, validateAnnouncementLog, type Address, type Hex } from '@ghostpay/chain-adapters';
import { recordFromVerifiedMatch } from '../lib/reconciliationLedger';
import { parseMetadata } from '@ghostpay/core-crypto';
import { decodeAbiParameters, encodeFunctionData } from 'viem/utils';

let vaultData = new Map<string, string>();
let vaultCreationGate: Promise<void> | undefined;
let vaultCreationWaiting = false;
let vaultWriteGate: Promise<void> | undefined;
let vaultWriteWaiting = false;
vi.mock('../lib/reconciliationVault', async (original) => {
  const actual = await original<typeof import('../lib/reconciliationVault')>();
  return { ...actual, createCurrentReconciliationVault: async (chainId: number, sellerKeyId: string) => {
    const store: ReconciliationVaultStore = { read: (key) => Promise.resolve(vaultData.get(key) ?? null), compareAndSwap: async (key, expected, next, guard) => {
      if (vaultWriteGate !== undefined) { vaultWriteWaiting = true; await vaultWriteGate; }
      guard(); if ((vaultData.get(key) ?? null) !== expected) return false; vaultData.set(key, next); return true;
    } };
    const vault = new actual.ReconciliationVault(store, { chainId, sellerKeyId }, captureSessionGuard());
    await vault.unlock(revealViewingKey());
    if (vaultCreationGate !== undefined) { vaultCreationWaiting = true; await vaultCreationGate; }
    return vault;
  } };
});

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const topicAddress = (address: string): string => `0x${address.slice(2).toLowerCase().padStart(64, '0')}`;

beforeEach(() => {
  clearSession();
  vaultData = new Map();
  vaultCreationGate = undefined;
  vaultCreationWaiting = false;
  vaultWriteGate = undefined;
  vaultWriteWaiting = false;
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

const loaded: Services['loadManifest'] = (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id), trust: 'unsigned-dev', warning: 'UNSIGNED DEV MANIFEST: test.' });

async function openScan(services: Services, pickBaseSepolia = true): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup();
  renderApp(services);
  await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Scan and receive' }));
  if (pickBaseSepolia) await user.selectOptions(screen.getByLabelText('Chain'), screen.getByRole('option', { name: 'Base Sepolia' }));
  return user;
}

function verifiedRouterPayment(metaAddress: string) {
  const mine = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress, block: 120, index: 1, caller: FAKE_ROUTER, amount: 2_500_000n });
  const txHash = `0x${'a'.repeat(64)}`;
  const announcement = { ...mine.log, transactionHash: txHash };
  const payer = '0x2222222222222222222222222222222222222222' as Address;
  const [ephemeral, metadata] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], announcement.data as Hex);
  const parsed = parseMetadata(metadata);
  if (parsed.kind !== 'erc20') throw new Error('ERC20 fixture required');
  const transfer = {
    address: '0x036cbd53842c5426634e7929541ec2318f3dcf7e',
    topics: [TRANSFER_TOPIC, topicAddress(payer), announcement.topics?.[2] ?? '0x'],
    data: `0x${2_500_000n.toString(16).padStart(64, '0')}`,
    blockNumber: announcement.blockNumber,
    blockHash: announcement.blockHash,
    transactionHash: txHash,
    logIndex: '0x0',
  };
  const rpc = chainWithLogs(84532, MOCK_HEAD, [announcement], (method, params) => {
    if (method === 'eth_getLogs' && (params[0] as { address?: string }).address?.toLowerCase() === transfer.address) return [transfer];
    const common = { to: FAKE_ROUTER, from: payer, blockHash: announcement.blockHash, blockNumber: announcement.blockNumber };
    if (method === 'eth_getTransactionReceipt') return { ...common, status: '0x1', transactionHash: txHash, logs: [transfer, announcement] };
    if (method === 'eth_getTransactionByHash') return { ...common, hash: txHash, value: '0x0', input: encodeFunctionData({ abi: ghostPayRouterAbi, functionName: 'payERC20', args: [parsed.token, mine.stealthAddress as Address, grossForNet(parsed.netAmount), parsed.netAmount, 9999999999n, ephemeral, metadata] }) };
    return undefined;
  });
  return { rpc, mine, txHash };
}

describe('Scan and receive', () => {
  it('needs keys first', async () => {
    const user = await openScan(makeServices(), false);
    expect(screen.getByText('Load or generate seller keys first.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Go to Seller keys' }));
    expect(screen.getByRole('heading', { level: 2, name: 'Seller keys' })).toBeTruthy();
  });

  it('refuses to scan without an RPC or a manifest, with plain explanations', async () => {
    const pub = generateSession();
    void pub;
    const user = await openScan(makeServices({ loadManifest: loaded }));
    await user.type(screen.getByLabelText('Start block'), '0');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Configure an RPC/);
  });

  it('says payments are disabled when no manifest is loaded', async () => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const user = await openScan(makeServices());
    expect(await screen.findByText(/Payments disabled on this chain/)).toBeTruthy();
    await user.type(screen.getByLabelText('Start block'), '0');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Payments are disabled on this chain/);
  });

  it('PRIV-06 F1: a checkpoint another tab writes during scan setup is kept; the resumed run still lists its payments', async () => {
    const pub = generateSession();
    const keyId = checkpointKeyId(pub.spendingPublicKey, pub.viewingPublicKey);
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const mine = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 120, index: 0, caller: FAKE_ROUTER, amount: 2_500_000n });
    const rpc = chainWithLogs(84532, MOCK_HEAD, [mine.log]);
    const checkpoints = memoryCheckpoints();
    checkpoints.save(84532, keyId, { nextBlock: 100n });
    // Another tab advances the shared checkpoint after this view rendered it, while this tab awaits its scan setup.
    const foreign = { nextBlock: 450n };
    let armed = false;
    const user = await openScan(makeServices({ loadManifest: loaded, checkpoints, createScanWorker: () => new InlineWorker(), createRpc: () => {
      if (armed) { armed = false; checkpoints.save(84532, keyId, foreign); }
      return Promise.resolve(withManifestChain(rpc));
    } }));
    const resume = screen.getByLabelText<HTMLInputElement>('Resume from checkpoint');
    if (!resume.checked) await user.click(resume);
    armed = true;
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect(await screen.findByText('Payments found')).toBeTruthy();
    expect(screen.getByText(mine.stealthAddress)).toBeTruthy();
    await waitFor(() => { expect(screen.getByText(/Finished\./)).toBeTruthy(); });
    expect(armed).toBe(false);
    expect(checkpoints.load(84532, keyId)).toEqual(foreign);
  });

  it('requires a numeric start block when one is entered', async () => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const rpc = chainWithLogs(84532, 10, []);
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)) }));
    await user.type(screen.getByLabelText('Start block'), 'abc');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Enter the block number/);
  });

  it.each([
    ['the router deploy receipt', FAKE_ROUTER, '0x1000', 4096n, /starts at block 4096, the deployment block of the GhostPay router/],
    ['another contract address', FAKE_ANNOUNCER, '0x1000', 0n, /could not be confirmed/],
    ['a block past the head', FAKE_ROUTER, '0x2000', 0n, /could not be confirmed/],
  ])('an empty start block with %s picks the start, shows it, and asks nothing before Start scan', async (_case, contractAddress, blockNumber, expected, note) => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const rpc = chainWithLogs(84532, 5000, [], (method) => method === 'eth_getTransactionReceipt' ? { status: '0x1', contractAddress, blockNumber } : undefined);
    const createRpc = vi.fn(() => Promise.resolve(withManifestChain(rpc)));
    const runner = vi.spyOn(scanClient, 'runScan');
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc }));
    expect(createRpc).not.toHaveBeenCalled();
    expect(screen.getByText(/Enter an earlier block to include older payments sent through the shared announcer/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect(await screen.findByText(note)).toBeTruthy();
    if (expected > 0n) expect(screen.getByText(/Payments announced before it are not included/).textContent).toContain('0 scans everything');
    await waitFor(() => { expect(runner).toHaveBeenCalled(); });
    expect(runner.mock.calls[0]?.[0].cursor).toEqual({ nextBlock: expected });
    runner.mockRestore();
  });

  it.each([
    ['agreement', { blockNumber: '0x80' }, 128n],
    ['disagreement', { blockNumber: '0x81' }, 0n],
    ['a malformed quantity', { blockNumber: '0x080' }, 0n],
    ['a failed deployment', { status: '0x0' }, 0n],
    ['a different transaction', { transactionHash: `0x${'b'.repeat(64)}` }, 0n],
  ] as const)('checks the deployment with both scan providers on %s', async (_scenario, change, expected) => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' }, rpcUrlsSecondary: { '84532': 'https://rpc2.test' } }));
    const transactionHash = backedManifest(84532).deployTx.router;
    const receipt = { status: '0x1', contractAddress: FAKE_ROUTER, blockNumber: '0x80', transactionHash };
    const provider = (extra: object) => chainWithLogs(84532, 500, [], (method) => method === 'eth_getTransactionReceipt' ? { ...receipt, ...extra } : undefined);
    const primary = provider({});
    const secondary = provider(change);
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: (_chain, url) =>
      Promise.resolve(withManifestChain(url === 'https://rpc2.test/' ? secondary : primary)) }));
    const runner = vi.spyOn(scanClient, 'runScan');
    try {
      await user.click(screen.getByRole('button', { name: 'Start scan' }));
      await screen.findByText(/Finished\./);
      for (const client of [primary, secondary]) {
        expect(client.calls.filter((c) => c.method === 'eth_getTransactionReceipt')).toEqual([{ method: 'eth_getTransactionReceipt', params: [transactionHash] }]);
        expect(client.calls.some((c) => c.method === 'eth_getLogs')).toBe(true);
      }
      expect(runner.mock.calls[0]?.[0].cursor.nextBlock).toBe(expected);
      expect(screen.getByText(expected === 0n ? /could not be confirmed/ : /starts at block 128/)).toBeTruthy();
    } finally { runner.mockRestore(); }
  });

  it.each(['cancellation', 'a route change'])('discards a late deployment receipt after %s without starting a scan', async (change) => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const rpc = chainWithLogs(84532, 500, [], (method) => method === 'eth_getTransactionReceipt'
      ? pending.then(() => ({ status: '0x1', contractAddress: FAKE_ROUTER, blockNumber: '0x80' })) : undefined);
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)) }));
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await waitFor(() => { expect(rpc.calls.some((call) => call.method === 'eth_getTransactionReceipt')).toBe(true); });
    const before = rpc.calls.length;
    if (change === 'cancellation') {
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      await screen.findByText(/Cancelled\. The scan stopped before completing\./);
    } else {
      window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://other.test' } }));
    }
    await act(async () => { release(); await pending; });
    if (change !== 'cancellation') expect((await screen.findByRole('alert')).textContent).toMatch(/Scan stopped/);
    expect(rpc.calls).toHaveLength(before);
    expect(screen.queryByText(/could not be confirmed|starts at block 128|Finished\./)).toBeNull();
  });

  it('scans in a worker, lists my payments, supports encrypted tags and lets me pick one to sweep', async () => {
    const pub = generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const mine = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 120, index: 0, caller: FAKE_ROUTER, amount: 2_500_000n });
    const { encodeMetaAddress, generateKeySet } = await import('@ghostpay/core-crypto');
    const other = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: encodeMetaAddress(generateKeySet()), block: 121, index: 1, caller: FAKE_ROUTER });
    const rpc = chainWithLogs(84532, MOCK_HEAD, [mine.log, other.log]);
    const checkpoints = memoryCheckpoints();
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)), checkpoints, createScanWorker: () => new InlineWorker() }));
    await user.type(screen.getByLabelText('Start block'), '100');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect(await screen.findByText('Payments found')).toBeTruthy();
    expect(screen.getByText(/2\.5 USDC/)).toBeTruthy();
    expect(screen.getByText(mine.stealthAddress)).toBeTruthy();
    expect(screen.getByText(/could not be verified as a payment/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Sign receipt\b/ })).toBeNull();
    expect(screen.queryByText(other.stealthAddress)).toBeNull();
    await waitFor(() => { expect(screen.getByText(/Finished\. 2 announcements checked, 1 payments found\./)).toBeTruthy(); });
    expect(checkpoints.load(84532, checkpointKeyId(pub.spendingPublicKey, pub.viewingPublicKey))?.nextBlock).toBe(120n); // the router claim at 120 could not be verified on this (only) page: resume re-scans and re-verifies it (0b213bd)
    expect(screen.getByText(/Resume from checkpoint/)).toBeTruthy();

    // Tags: locked by default, unlock, tag, lock hides, delete everything.
    expect(screen.queryByLabelText(/Client tag/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Unlock tags' }));
    const input = await screen.findByLabelText(/Client tag/);
    await user.type(input, 'Acme Corp');
    await user.click(screen.getByRole('button', { name: /^Save tag\b/ }));
    expect(await screen.findByText('Acme Corp', { selector: 'strong' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Lock tags' }));
    await waitFor(() => { expect(screen.queryByText('Acme Corp', { selector: 'strong' })).toBeNull(); });
    await user.click(screen.getByRole('button', { name: 'Unlock tags' }));
    expect(await screen.findByText('Acme Corp', { selector: 'strong' })).toBeTruthy();
    vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    await user.click(screen.getByRole('button', { name: 'Delete all tags' }));
    expect(screen.getByText('Acme Corp', { selector: 'strong' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Delete all tags' }));
    await waitFor(() => { expect(screen.queryByLabelText(/Client tag/)).toBeNull(); });

    await user.click(screen.getByRole('button', { name: 'Clear checkpoint' }));
    expect(checkpoints.load(84532, checkpointKeyId(pub.spendingPublicKey, pub.viewingPublicKey))).toBeUndefined();

    await user.click(screen.getByRole('button', { name: /^Sweep this payment\b/ }));
    expect(screen.getByRole('heading', { level: 2, name: 'Sweep' })).toBeTruthy();
    expect(screen.getByText(mine.stealthAddress)).toBeTruthy();
  });

  it('opts into deep scan for wrong view tags and labels the diagnostic', async () => {
    const pub = generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const wrongTag = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 120, index: 0, caller: FAKE_ROUTER, wrongTag: true });
    const rpc = chainWithLogs(84532, MOCK_HEAD, [wrongTag.log]);
    const worker = new InlineWorker();
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)), createScanWorker: () => worker }));
    await user.type(screen.getByLabelText('Start block'), '100');
    await user.click(screen.getByLabelText('Deep scan (also check wrong view tags)'));
    expect(screen.getByText(/substantially more CPU/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect(await screen.findByText(/found by deep scan: announced view tag did not match/)).toBeTruthy();
    const batch = worker.received.find((m) => m.type === 'batch');
    expect(batch?.type === 'batch' && batch.logs[0]?.skipTag).toBe(true);
    expect(screen.getByText(/Claimed, not confirmed/)).toBeTruthy();
  });

  it('clears actionable matches when the selected chain changes after a scan', async () => {
    const pub = generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const mine = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 120, index: 0, caller: FAKE_ROUTER });
    const rpc = chainWithLogs(84532, MOCK_HEAD, [mine.log]);
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)), createScanWorker: () => new InlineWorker() }));
    await user.type(screen.getByLabelText('Start block'), '100');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect(await screen.findByRole('button', { name: /^Sweep this payment\b/ })).toBeTruthy();
    expect(screen.getByText(mine.stealthAddress)).toBeTruthy();
    await user.selectOptions(screen.getByLabelText('Chain'), '11155111');
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /^Sweep this payment\b/ })).toBeNull();
      expect(screen.queryByText(mine.stealthAddress)).toBeNull();
    });
  });

  it('clears actionable matches when the seller session changes after a scan', async () => {
    const pub = generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const mine = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 120, index: 0, caller: FAKE_ROUTER });
    const rpc = chainWithLogs(84532, MOCK_HEAD, [mine.log]);
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)), createScanWorker: () => new InlineWorker() }));
    await user.type(screen.getByLabelText('Start block'), '100');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect(await screen.findByRole('button', { name: /^Sweep this payment\b/ })).toBeTruthy();
    expect(screen.getByText(mine.stealthAddress)).toBeTruthy();
    act(() => { clearSession(); generateSession(); });
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /^Sweep this payment\b/ })).toBeNull();
      expect(screen.queryByText(mine.stealthAddress)).toBeNull();
    });
  });

  it('retains earlier payments across navigation and resume without transferring provider or receipt authority', async () => {
    const seller = generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const { rpc, mine, txHash } = verifiedRouterPayment(seller.metaAddress);
    const createRpc = vi.fn<Services['createRpc']>(() => Promise.resolve(withManifestChain(rpc)));
    const checkpoints = scanClient.localCheckpointStore(window.localStorage);
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc, checkpoints, createScanWorker: () => new InlineWorker() }));
    const scan = async (): Promise<void> => {
      await user.click(screen.getByRole('button', { name: 'Start scan' }));
      await screen.findByText(/Finished\./);
    };
    await user.type(screen.getByLabelText('Start block'), '100');
    await scan();
    expect(screen.getByText('Seller-signed receipt')).toBeTruthy();
    const keyId = checkpointKeyId(seller.spendingPublicKey, seller.viewingPublicKey);
    expect(checkpoints.load(84532, keyId)?.nextBlock).toBeGreaterThan(120n);
    const nav = within(screen.getByRole('navigation', { name: 'Main' }));
    await user.click(nav.getByRole('button', { name: 'Settings' }));
    createRpc.mockClear();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://next.test/' } }));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: SETTINGS_KEY })); });
    await user.click(nav.getByRole('button', { name: 'Scan and receive' }));
    expect(screen.getByLabelText<HTMLSelectElement>('Chain').value).toBe('84532');
    expect(screen.getByText(mine.stealthAddress)).toBeTruthy();
    expect(screen.getByText(/Earlier result/)).toBeTruthy();
    expect(screen.queryByText('Seller-signed receipt')).toBeNull();
    expect(screen.queryByTestId('payment-details')).toBeNull();
    expect(createRpc).not.toHaveBeenCalled();

    await scan();
    expect(createRpc.mock.calls.map(([, url]) => url)).toEqual(['https://next.test/']);
    expect(screen.getAllByRole('button', { name: /^Sweep this payment/ })).toHaveLength(1);
    expect(screen.queryByText('Seller-signed receipt')).toBeNull();
    expect(screen.queryByTestId('payment-details')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Unlock encrypted reconciliation vault' }));
    await screen.findByRole('button', { name: /Lock reconciliation vault/ });
    expect(screen.queryByRole('button', { name: 'Add verified payment to ledger' })).toBeNull();

    createRpc.mockClear();
    await user.click(screen.getByRole('button', { name: 'Find earlier payments' }));
    const start = screen.getByLabelText<HTMLInputElement>('Start block');
    expect(start.value).toBe('100');
    expect(document.activeElement).toBe(start);
    expect(screen.getByLabelText<HTMLInputElement>('Resume from checkpoint').checked).toBe(false);
    expect(createRpc).not.toHaveBeenCalled();
    await scan();
    expect(screen.getByText('Seller-signed receipt')).toBeTruthy();
    expect(screen.getByTestId('payment-details')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^Sweep this payment/ })).toHaveLength(1);
    expect(screen.queryByText(/Earlier result/)).toBeNull();
    const storage = JSON.stringify(window.localStorage);
    expect(storage).not.toContain(mine.stealthAddress);
    expect(storage).not.toContain(txHash);
    expect(storage).not.toContain('recoveryStart');
  });

  it('signs and exports a receipt from immutable finalized match data only', async () => {
    const pub = generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const { rpc, mine, txHash } = verifiedRouterPayment(pub.metaAddress);
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)), createScanWorker: () => new InlineWorker() }));
    await user.type(screen.getByLabelText('Start block'), '100');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect(await screen.findByText('Seller-signed receipt')).toBeTruthy();
    expect(screen.getByText(/2\.5 USDC/, { selector: 'dd' })).toBeTruthy();
    const invoiceDigest = `0x${'b'.repeat(64)}`;
    await user.type(screen.getByLabelText('Invoice digest (entered manually)'), invoiceDigest);
    await user.click(screen.getByRole('button', { name: /^Sign receipt\b/ }));
    const json = await screen.findByLabelText<HTMLTextAreaElement>('Signed receipt JSON');
    const decoded: unknown = JSON.parse(json.value);
    expect(verifyReceipt(decoded)).toBe(true);
    expect(decoded).toMatchObject({
      invoiceDigest,
      chainId: 84532,
      txHash,
      stealthAddress: mine.stealthAddress.toLowerCase(),
      asset: '0x036cbd53842c5426634e7929541ec2318f3dcf7e',
      amountMinorUnits: '2500000',
      signerPublicKey: pub.signerPublicKey,
    });
    expect(screen.getByText(/does not establish seller identity/)).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Unlock encrypted reconciliation vault' }));
    await user.type(await screen.findByLabelText('Invoice digest (optional, manual link)'), invoiceDigest);
    await user.click(screen.getByRole('button', { name: 'Add verified payment to ledger' }));
    await screen.findByText(/Manual invoice link/);
    const { createCurrentReconciliationVault } = await import('../lib/reconciliationVault');
    const reconciliation = await createCurrentReconciliationVault(84532, checkpointKeyId(pub.spendingPublicKey, pub.viewingPublicKey));
    expect((await reconciliation.read())[0]).toMatchObject({
      sellerKeyId: checkpointKeyId(pub.spendingPublicKey, pub.viewingPublicKey),
      chainId: 84532,
      transactionHash: txHash,
      invoiceDigest,
      evidenceStatus: 'verified-at-scan',
      evidenceSource: 'verified-router-scan',
    });
    expect(window.localStorage.getItem(RECONCILIATION_LEDGER_DATA_KEY)).toBeNull();
    expect([...vaultData.values()][0]).not.toContain(txHash);
  });

  it('refuses a late-payment recheck after the saved RPC changes, without contacting the old route', async () => {
    const pub = generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const mine = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 120, index: 1, caller: FAKE_ROUTER, amount: 2_500_000n });
    const txHash = `0x${'a'.repeat(64)}`;
    const announcement = { ...mine.log, transactionHash: txHash };
    const payer = '0x2222222222222222222222222222222222222222' as Address;
    const [ephemeral, metadata] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], announcement.data as Hex);
    const parsed = parseMetadata(metadata);
    if (parsed.kind !== 'erc20') throw new Error('ERC20 fixture required');
    const token = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
    const transfer = {
      address: token, topics: [TRANSFER_TOPIC, topicAddress(payer), announcement.topics?.[2] ?? '0x'],
      data: `0x${2_500_000n.toString(16).padStart(64, '0')}`, blockNumber: announcement.blockNumber,
      blockHash: announcement.blockHash, transactionHash: txHash, logIndex: '0x0',
    };
    const blockTime = Math.floor(Date.now() / 1000) - 3600;
    const chain = chainWithLogs(84532, MOCK_HEAD, [announcement], (method, params) => {
      if (method === 'eth_getLogs' && (params[0] as { address?: string }).address?.toLowerCase() === token) return [transfer];
      const common = { to: FAKE_ROUTER, from: payer, blockHash: announcement.blockHash, blockNumber: announcement.blockNumber };
      if (method === 'eth_getTransactionReceipt') return { ...common, status: '0x1', transactionHash: txHash, logs: [transfer, announcement] };
      if (method === 'eth_getTransactionByHash') return { ...common, hash: txHash, value: '0x0', input: encodeFunctionData({ abi: ghostPayRouterAbi, functionName: 'payERC20', args: [parsed.token, mine.stealthAddress as Address, grossForNet(parsed.netAmount), parsed.netAmount, 9999999999n, ephemeral, metadata] }) };
      return undefined;
    });
    // Canonical headers carry block time, so the late payment is decided by chain time rather than scan time.
    const rpc: typeof chain = { ...chain, getBlock: async (n) => {
      const block = await chain.getBlock(n);
      return block === null ? null : { ...block, timestamp: BigInt(blockTime) + (n - 120n) * 2n };
    } };
    const { createCurrentReconciliationVault } = await import('../lib/reconciliationVault');
    const keyId = checkpointKeyId(pub.spendingPublicKey, pub.viewingPublicKey);
    await (await createCurrentReconciliationVault(84532, keyId)).registerInvoice({
      version: 1, invoiceDigest: `0x${'b'.repeat(64)}`, nonce: 'c'.repeat(32), chainId: 84532, asset: token,
      expectedNetMinorUnits: parsed.netAmount.toString(), createdAt: blockTime - 600, expiresAt: blockTime - 1, registeredAt: Date.now(),
    });
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)), createScanWorker: () => new InlineWorker() }));
    await user.type(screen.getByLabelText('Start block'), '100');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect(await screen.findByText('Seller-signed receipt')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Unlock encrypted reconciliation vault' }));
    const accept = await screen.findByRole('button', { name: 'Accept late payment for this invoice' });

    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://replacement.test' } }));
    const before = rpc.calls.length;
    await user.click(accept);
    expect(await screen.findByText(/The RPC could not reverify this payment/)).toBeTruthy();
    expect(rpc.calls.slice(before).map((call) => call.method)).not.toContain('eth_getTransactionReceipt');
    const saved = await (await createCurrentReconciliationVault(84532, keyId)).read();
    expect(saved.some((record) => record.lateAcceptedAt !== undefined || record.invoiceDigest !== undefined)).toBe(false);
  });

  it('does not offer another key set\'s checkpoint (WEB-APP-04)', async () => {
    const pub = generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const rpc = chainWithLogs(84532, MOCK_HEAD, []);
    const checkpoints = memoryCheckpoints();
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)), checkpoints }));
    await user.type(screen.getByLabelText('Start block'), '100');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await waitFor(() => { expect(screen.getByText(/Finished\./)).toBeTruthy(); });
    expect(screen.getByLabelText('Resume from checkpoint')).toBeTruthy();
    expect(checkpoints.load(84532, checkpointKeyId(pub.spendingPublicKey, pub.viewingPublicKey))).toBeDefined();
    act(() => { clearSession(); generateSession(); });
    await waitFor(() => { expect(screen.queryByLabelText('Resume from checkpoint')).toBeNull(); });
    expect(screen.queryByText(/A checkpoint exists/)).toBeNull();
  });

  it('cross-checks with the second RPC configured in Settings (WEB-APP-04)', async () => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' }, rpcUrlsSecondary: { '84532': 'https://rpc2.test' } }));
    const primary = chainWithLogs(84532, MOCK_HEAD, []);
    const secondary = chainWithLogs(84532, MOCK_HEAD, []);
    const created: string[] = [];
    const createRpc: Services['createRpc'] = (_c, url) => {
      created.push(url);
      return Promise.resolve(withManifestChain(new URL(url).host === 'rpc2.test' ? secondary : primary));
    };
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc }));
    await user.type(screen.getByLabelText('Start block'), '100');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await waitFor(() => { expect(screen.getByText(/Finished\./)).toBeTruthy(); });
    expect(created.some((u) => new URL(u).host === 'rpc2.test')).toBe(true);
    expect(secondary.calls.some((c) => c.method === 'eth_getLogs')).toBe(true);
    expect(screen.queryByText(/Only one RPC was used/)).toBeNull();
  });

  it('fails closed when the configured second RPC cannot be opened instead of scanning with one provider', async () => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' }, rpcUrlsSecondary: { '84532': 'https://rpc2.test' } }));
    const primary = chainWithLogs(84532, MOCK_HEAD, []);
    const createRpc: Services['createRpc'] = (_c, url) =>
      new URL(url).host === 'rpc2.test' ? Promise.reject(new Error('CHAIN_MISMATCH: wrong chain')) : Promise.resolve(withManifestChain(primary));
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc }));
    await user.type(screen.getByLabelText('Start block'), '100');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await waitFor(() => { expect(screen.getByText(/second RPC configured for this chain could not be used/)).toBeTruthy(); });
    expect(primary.calls.some((c) => c.method === 'eth_getLogs')).toBe(false);
    expect(screen.queryByText(/Finished\./)).toBeNull();
  });

  it('quarantines actionable cards before confirmation and retains unsaved observations for confirmed tombstones', async () => {
    const pub = generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const mine = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 120, index: 1, caller: FAKE_ROUTER });
    const announcement = validateAnnouncementLog(mine.log, FAKE_ANNOUNCER, 1n, 0n, 500n)!;
    const match: scanClient.ScanMatch = { chainId: 84532, announcement, stealthAddress: mine.stealthAddress as Address, metadata: parseMetadata(announcement.metadata), viaRouter: true, tagMatches: true, receipt: 'verified' };
    let params!: scanClient.ScanParams; let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const runner = vi.spyOn(scanClient, 'runScan').mockImplementation(async (p) => {
      params = p; p.onMatch?.(match); await gate; p.viewingKey.fill(0);
      return { matches: [], cursor: { nextBlock: 0n }, scanned: 1, discrepancies: [], limitReached: false };
    });
    try {
      const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(chainWithLogs(84532, MOCK_HEAD, []))) }));
      await user.type(screen.getByLabelText('Start block'), '0'); await user.click(screen.getByRole('button', { name: 'Start scan' }));
      expect(await screen.findByRole('button', { name: /^Sweep this payment\b/ })).toBeTruthy();
      act(() => { params.onQuarantine?.(0n); });
      expect(screen.queryByRole('button', { name: /^Sweep this payment\b/ })).toBeNull();
      expect(screen.queryByRole('button', { name: /^Sign receipt\b/ })).toBeNull();
      expect(vaultData.size).toBe(0);
      // Both providers report another block at height 120: the unsaved observation is tombstoned.
      const heights: bigint[] = [];
      const replacedBlock: Hex = `0x${'9'.repeat(64)}`;
      await act(async () => { await params.onReorg?.(0n, (height) => { heights.push(height); return Promise.resolve(replacedBlock); }); });
      expect(heights).toEqual([120n]);
      const { createCurrentReconciliationVault } = await import('../lib/reconciliationVault');
      const keyId = checkpointKeyId(pub.spendingPublicKey, pub.viewingPublicKey);
      const vault = await createCurrentReconciliationVault(84532, keyId);
      expect(await vault.read()).toEqual([]);
      await expect(vault.save(recordFromVerifiedMatch(match, keyId))).rejects.toThrow(/invalidated/);
      vault.lock();
      release(); await waitFor(() => expect(screen.getByText(/Finished\./)).toBeTruthy());
    } finally { release(); runner.mockRestore(); }
  });

  it('lists two router payments to one address and ephemeral key as two cards; a router record replaces a public replay', async () => {
    const pub = generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const mine = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 120, index: 1, caller: FAKE_ROUTER });
    const announcement = validateAnnouncementLog(mine.log, FAKE_ANNOUNCER, 1n, 0n, 500n)!;
    const first: scanClient.ScanMatch = { chainId: 84532, announcement, stealthAddress: mine.stealthAddress as Address, metadata: parseMetadata(announcement.metadata), viaRouter: true, tagMatches: true, receipt: 'verified' };
    const secondHash: Hex = `0x${'7'.repeat(64)}`;
    // Same one-time address and ephemeral key, another router transaction: a second transfer, not a replay.
    const second: scanClient.ScanMatch = { ...first, announcement: { ...announcement, blockNumber: 121n, blockHash: secondHash, logIndex: 5, transactionHash: `0x${'8'.repeat(64)}`, id: `${secondHash}:5` } };
    const replayHash: Hex = `0x${'6'.repeat(64)}`;
    const replay: scanClient.ScanMatch = { ...first, viaRouter: false, receipt: 'claimed', announcement: { ...announcement, caller: '0x9999999999999999999999999999999999999999', blockNumber: 119n, blockHash: replayHash, logIndex: 0, id: `${replayHash}:0` } };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const runner = vi.spyOn(scanClient, 'runScan').mockImplementation(async (p) => {
      // The scanner emits a public replay first, then the router record that outranks it, then a second router payment.
      p.onMatch?.(replay); p.onMatch?.(first); p.onMatch?.(second); p.onMatch?.(replay);
      await gate; p.viewingKey.fill(0);
      return { matches: [], cursor: { nextBlock: 0n }, scanned: 1, discrepancies: [], limitReached: false };
    });
    try {
      const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(chainWithLogs(84532, MOCK_HEAD, []))) }));
      await user.type(screen.getByLabelText('Start block'), '0'); await user.click(screen.getByRole('button', { name: 'Start scan' }));
      await waitFor(() => { expect(screen.getAllByRole('button', { name: /^Sweep this payment\b/ })).toHaveLength(2); });
      release(); await waitFor(() => expect(screen.getByText(/Finished\./)).toBeTruthy());
    } finally { release(); runner.mockRestore(); }
  });

  it.each(['unlock', 'write'] as const)('does not invalidate history after cancellation while reconciliation %s is pending', async (stage) => {
    const pub = generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const mine = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 120, index: 1, caller: FAKE_ROUTER });
    const announcement = validateAnnouncementLog(mine.log, FAKE_ANNOUNCER, 1n, 0n, 500n)!;
    const match: scanClient.ScanMatch = { chainId: 84532, announcement, stealthAddress: mine.stealthAddress as Address, metadata: parseMetadata(announcement.metadata), viaRouter: true, tagMatches: true, receipt: 'verified' };
    let params!: scanClient.ScanParams; let finish!: () => void; let unlock!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const vaultGate = new Promise<void>((resolve) => { unlock = resolve; });
    if (stage === 'unlock') vaultCreationGate = vaultGate;
    else vaultWriteGate = vaultGate;
    const runner = vi.spyOn(scanClient, 'runScan').mockImplementation(async (p) => {
      params = p; p.onMatch?.(match); await gate; p.viewingKey.fill(0);
      return { matches: [], cursor: { nextBlock: 0n }, scanned: 1, discrepancies: [], limitReached: false };
    });
    try {
      const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(chainWithLogs(84532, MOCK_HEAD, []))) }));
      await user.type(screen.getByLabelText('Start block'), '0'); await user.click(screen.getByRole('button', { name: 'Start scan' }));
      await screen.findByRole('button', { name: /^Sweep this payment\b/ });
      act(() => { params.onQuarantine?.(0n); });
      const replacedBlock: Hex = `0x${'9'.repeat(64)}`;
      const invalidation = Promise.resolve(params.onReorg?.(0n, () => Promise.resolve(replacedBlock))).catch(() => undefined);
      await waitFor(() => expect(stage === 'unlock' ? vaultCreationWaiting : vaultWriteWaiting).toBe(true));
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      await act(async () => { unlock(); await invalidation; });
      expect(vaultData.size).toBe(0);
      finish(); await waitFor(() => {
        const scanRegion = within(screen.getByRole('region', { name: 'Scan and receive' }));
        expect(scanRegion.getByText(/^Cancelled\. \d+ announcements checked\./)).toBeTruthy();
        expect(screen.getByText('Cancelled. The scan stopped before completing.', {
          selector: '[role="status"][aria-live="polite"][aria-atomic="true"]'
        })).toBeTruthy();
        expect(screen.queryByText('Scan finished.', { selector: '[role="status"]' })).toBeNull();
      });
    } finally { unlock(); finish(); runner.mockRestore(); }
  });

  it('F1: lists every router record of one one-time address separately and warns that they share it', async () => {
    const pub = generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const mine = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 120, index: 1, caller: FAKE_ROUTER });
    const genuine = validateAnnouncementLog(mine.log, FAKE_ANNOUNCER, 1n, 0n, 500n)!;
    const base = { chainId: 84532, stealthAddress: mine.stealthAddress as Address, metadata: parseMetadata(genuine.metadata), tagMatches: true } as const;
    const replay: scanClient.ScanMatch = { ...base, announcement: { ...genuine, blockNumber: 110n, id: `${genuine.blockHash}:replay`, caller: '0x9999999999999999999999999999999999999999' }, viaRouter: false, receipt: 'claimed' };
    const dust: scanClient.ScanMatch = { ...base, announcement: { ...genuine, blockNumber: 119n, id: `${genuine.blockHash}:dust` }, viaRouter: true, receipt: 'verified' };
    const real: scanClient.ScanMatch = { ...base, announcement: genuine, viaRouter: true, receipt: 'verified' };
    const runner = vi.spyOn(scanClient, 'runScan').mockImplementation((p) => {
      // runScan's order: a public replay, the first router record replacing it, then a later router record, then a late replay.
      for (const m of [replay, dust, real, replay, { ...replay, announcement: { ...replay.announcement, id: 'late' } }]) p.onMatch?.(m);
      p.viewingKey.fill(0);
      return Promise.resolve({ matches: [dust, real], cursor: { nextBlock: 0n }, scanned: 3, discrepancies: [], limitReached: false });
    });
    try {
      const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(chainWithLogs(84532, MOCK_HEAD, []))) }));
      await user.type(screen.getByLabelText('Start block'), '0'); await user.click(screen.getByRole('button', { name: 'Start scan' }));
      await waitFor(() => expect(screen.getByText(/Finished\./)).toBeTruthy());
      expect(screen.getAllByRole('button', { name: /^Sweep this payment\b/ })).toHaveLength(2);
      expect(screen.getByText(/name the same one-time address/)).toBeTruthy();
      expect(screen.getAllByText(/shares its one-time address with another router announcement/)).toHaveLength(2);
      expect(screen.queryByText(/paid directly, no GhostPay fee/)).toBeNull();
    } finally { runner.mockRestore(); }
  });

  it('keeps an unsaved observation recordable when the reorg left its block unchanged (L3-F1, L1-03)', async () => {
    const pub = generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const mine = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 120, index: 1, caller: FAKE_ROUTER });
    const announcement = validateAnnouncementLog(mine.log, FAKE_ANNOUNCER, 1n, 0n, 500n)!;
    const match: scanClient.ScanMatch = { chainId: 84532, announcement, stealthAddress: mine.stealthAddress as Address, metadata: parseMetadata(announcement.metadata), viaRouter: true, tagMatches: true, receipt: 'verified' };
    let params!: scanClient.ScanParams; let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const runner = vi.spyOn(scanClient, 'runScan').mockImplementation(async (p) => {
      params = p; p.onMatch?.(match); await gate; p.viewingKey.fill(0);
      return { matches: [], cursor: { nextBlock: 0n }, scanned: 1, discrepancies: [], limitReached: false, routerOnlyBlocks: [] };
    });
    try {
      const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(chainWithLogs(84532, MOCK_HEAD, []))) }));
      await user.type(screen.getByLabelText('Start block'), '0'); await user.click(screen.getByRole('button', { name: 'Start scan' }));
      await screen.findByRole('button', { name: /^Sweep this payment\b/ });
      act(() => { params.onQuarantine?.(0n); });
      await act(async () => { await params.onReorg?.(0n, () => Promise.resolve(announcement.blockHash)); });
      const { createCurrentReconciliationVault } = await import('../lib/reconciliationVault');
      const keyId = checkpointKeyId(pub.spendingPublicKey, pub.viewingPublicKey);
      const vault = await createCurrentReconciliationVault(84532, keyId);
      await expect(vault.save(recordFromVerifiedMatch(match, keyId))).resolves.toBeUndefined();
      vault.lock();
      release(); await waitFor(() => expect(screen.getByText(/Finished\./)).toBeTruthy());
    } finally { release(); runner.mockRestore(); }
  });

  it('warns that a block too large for one RPC response was checked for router payments only (L4-01)', async () => {
    const pub = generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const { ChainAdapterError } = await import('@ghostpay/chain-adapters');
    const { encodeMetaAddress, generateKeySet } = await import('@ghostpay/core-crypto');
    const mine = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 1500, index: 0, caller: FAKE_ROUTER });
    const spam = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: encodeMetaAddress(generateKeySet()), block: 1500, index: 1, caller: '0x9999999999999999999999999999999999999999' });
    const logs = [mine.log, spam.log];
    const rpc = chainWithLogs(84532, 4000, logs, (method, params) => {
      if (method !== 'eth_getLogs') return undefined;
      const f = params[0] as { address: string; topics: readonly (string | null)[]; fromBlock: bigint; toBlock: bigint };
      if (f.address.toLowerCase() !== FAKE_ANNOUNCER.toLowerCase()) return undefined;
      const caller = f.topics[3];
      if (caller == null && f.fromBlock <= 1500n && f.toBlock >= 1500n) throw new ChainAdapterError('RESPONSE_TOO_LARGE', 'response exceeds cap');
      return logs.filter((l) => BigInt(l.blockNumber) >= f.fromBlock && BigInt(l.blockNumber) <= f.toBlock && (caller == null || l.topics[3] === caller));
    });
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)), createScanWorker: () => new InlineWorker() }));
    await user.type(screen.getByLabelText('Start block'), '1000');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await waitFor(() => { expect(screen.getByText(/Finished\./)).toBeTruthy(); });
    expect(screen.getByText(mine.stealthAddress)).toBeTruthy();
    expect(screen.getByText(/Block 1500 held more announcements than one RPC response may carry/)).toBeTruthy();
    expect(screen.getByText(/announcements there that were not posted by the GhostPay router were skipped/)).toBeTruthy();
  });

  it('keeps the router-only warning of committed pages when a later page of the scan fails (L4-01)', async () => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const runner = vi.spyOn(scanClient, 'runScan').mockImplementation((p) => {
      p.onProgress?.({ nextBlock: 1501n, scanned: 1, matches: 0, skipped: 0, caughtUp: false, routerOnlyBlocks: [1500n] });
      p.viewingKey.fill(0);
      return Promise.reject(new Error('page 2 failed'));
    });
    try {
      const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(chainWithLogs(84532, 4000, []))) }));
      await user.type(screen.getByLabelText('Start block'), '1000');
      await user.click(screen.getByRole('button', { name: 'Start scan' }));
      expect(await screen.findByText(/Something went wrong/)).toBeTruthy();
      expect(screen.getByText(/Block 1500 held more announcements than one RPC response may carry/)).toBeTruthy();
    } finally { runner.mockRestore(); }
  });

  it('says when the second RPC is far behind, because each scan stops at its head (L3-F2)', async () => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const runner = vi.spyOn(scanClient, 'runScan').mockImplementation((p) => {
      p.viewingKey.fill(0);
      return Promise.resolve({ matches: [], cursor: { nextBlock: 29_001n }, scanned: 0, discrepancies: [], limitReached: false, routerOnlyBlocks: [], secondaryLag: { secondaryHead: 29_000n, head: 30_000n } });
    });
    try {
      const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(chainWithLogs(84532, 4000, []))) }));
      await user.type(screen.getByLabelText('Start block'), '1000');
      await user.click(screen.getByRole('button', { name: 'Start scan' }));
      await screen.findByText(/The second RPC reports block 29000, 1000 blocks behind the scan RPC \(block 30000\)/);
      expect(screen.queryByText(/Finished\.|Scan finished\./)).toBeNull();
      expect(screen.queryByText(/held more announcements/)).toBeNull();
    } finally { runner.mockRestore(); }
  });

  it('opens only the viewing key for scanning, encrypted reconciliation and tags (L1-07)', async () => {
    const pub = generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const mine = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 120, index: 0, caller: FAKE_ROUTER });
    const opened = vi.spyOn(sessionModule, 'withSessionSecrets');
    const openedAsync = vi.spyOn(sessionModule, 'withSessionSecretsAsync');
    const viewing = vi.spyOn(sessionModule, 'revealViewingKey');
    try {
      const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(chainWithLogs(84532, MOCK_HEAD, [mine.log]))), createScanWorker: () => new InlineWorker() }));
      await user.type(screen.getByLabelText('Start block'), '100');
      await user.click(screen.getByRole('button', { name: 'Start scan' }));
      await waitFor(() => { expect(screen.getByText(/Finished\./)).toBeTruthy(); });
      expect(screen.getByText(mine.stealthAddress)).toBeTruthy();
      await user.click(screen.getByRole('button', { name: 'Unlock tags' }));
      expect(await screen.findByLabelText(/Client tag/)).toBeTruthy();
      expect(opened).not.toHaveBeenCalled();
      expect(openedAsync).not.toHaveBeenCalled();
      // The scan worker, reconciliation vault and tag vault each need a viewing key copy.
      expect(viewing).toHaveBeenCalledTimes(3);
    } finally { opened.mockRestore(); openedAsync.mockRestore(); viewing.mockRestore(); }
  });

  it('locks tags again when the seller keys change while a tag unlock is pending (L1-04)', async () => {
    generateSession();
    const services = makeServices();
    const unlock = services.vault.unlock.bind(services.vault);
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; }); let waiting = false;
    vi.spyOn(services.vault, 'unlock').mockImplementation(async (key) => { waiting = true; await gate; return unlock(key); });
    const user = await openScan(services);
    await user.click(screen.getByRole('button', { name: 'Unlock tags' }));
    await waitFor(() => expect(waiting).toBe(true));
    act(() => { clearSession(); generateSession(); });
    await act(async () => { release(); await gate; });
    expect((await screen.findByRole('alert')).textContent).toMatch(/Seller keys changed/);
    expect(services.vault.unlocked).toBe(false);
    expect(screen.getByRole('button', { name: 'Unlock tags' })).toBeTruthy();
  });

  it('locks tags when the seller keys change while a tag save is pending (L1-04)', async () => {
    const pub = generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const mine = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 120, index: 0, caller: FAKE_ROUTER });
    const services = makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(chainWithLogs(84532, MOCK_HEAD, [mine.log]))), createScanWorker: () => new InlineWorker() });
    const save = services.vault.save.bind(services.vault);
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; }); let waiting = false;
    vi.spyOn(services.vault, 'save').mockImplementation(async (chainId, payload) => { waiting = true; await gate; return save(chainId, payload); });
    const user = await openScan(services);
    await user.type(screen.getByLabelText('Start block'), '100');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await waitFor(() => { expect(screen.getByText(/Finished\./)).toBeTruthy(); });
    await user.click(screen.getByRole('button', { name: 'Unlock tags' }));
    await user.type(await screen.findByLabelText(/Client tag/), 'Acme Corp');
    await user.click(screen.getByRole('button', { name: /^Save tag\b/ }));
    await waitFor(() => expect(waiting).toBe(true));
    act(() => { clearSession(); generateSession(); });
    await act(async () => { release(); await gate; });
    // The save finished under the previous keys: tags lock and no success is announced to the new session.
    await waitFor(() => expect(services.vault.unlocked).toBe(false));
    expect(screen.getAllByRole('status').map((node) => node.textContent ?? '').join(' ')).not.toMatch(/Tag saved/);
  });

  it('says so when only one RPC was used', async () => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const rpc = chainWithLogs(84532, MOCK_HEAD, []);
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)) }));
    await user.type(screen.getByLabelText('Start block'), '100');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect(await screen.findByText(/Only one RPC was used/)).toBeTruthy();
  });

  it('can be cancelled while running', async () => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const rpc = chainWithLogs(84532, 900_000, []);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const worker = new InlineWorker();
    const original = worker.postMessage.bind(worker);
    worker.postMessage = (m): void => {
      if (m.type === 'batch') void gate.then(() => { original(m); });
      else original(m);
    };
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)), createScanWorker: () => worker }));
    await user.type(screen.getByLabelText('Start block'), '0');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    await waitFor(() => { expect((cancel as HTMLButtonElement).disabled).toBe(false); });
    await user.click(cancel);
    release();
    await waitFor(() => {
      const scanRegion = within(screen.getByRole('region', { name: 'Scan and receive' }));
      expect(scanRegion.getByText(/^Cancelled\. \d+ announcements checked\./)).toBeTruthy();
      expect(screen.getByText('Cancelled. The scan stopped before completing.', {
        selector: '[role="status"][aria-live="polite"][aria-atomic="true"]'
      })).toBeTruthy();
      expect(screen.queryByText('Scan finished.', { selector: '[role="status"]' })).toBeNull();
    });
    expect(worker.terminated).toBe(true);
    expect(worker.received.some((m) => m.type === 'cancel')).toBe(true);
  });

  it('reports a worker/keys failure as an error', async () => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const rpc = chainWithLogs(84532, 10, []);
    const bad = new InlineWorker();
    bad.postMessage = (): void => {
      queueMicrotask(() => bad.onerror?.(new Error('x')));
    };
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)), createScanWorker: () => bad }));
    await user.type(screen.getByLabelText('Start block'), '0');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/worker failed/);
  });

  it('keeps tags locked and says so when the vault rejects the viewing key', async () => {
    generateSession();
    const services = makeServices();
    await services.vault.unlock(new Uint8Array(32).fill(1));
    services.vault.lock();
    const user = await openScan(services);
    await user.click(screen.getByRole('button', { name: 'Unlock tags' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/different viewing key/);
  });

  it('blocks the scan when on-chain state contradicts the manifest, and warns about unsigned dev manifests', async () => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const rpc = chainWithLogs(84532, 10, []);
    const evil = withManifestChain(rpc, { feeRecipient: '0x00000000000000000000000000000000deadbeef' });
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(evil), createScanWorker: () => new InlineWorker() }));
    expect(await screen.findByText(/UNSIGNED DEV MANIFEST/)).toBeTruthy();
    await user.type(screen.getByLabelText('Start block'), '0');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect((await screen.findByRole('alert')).textContent).toContain(SOURCE_TRANSLATOR.t('scan.error.manifestMismatch'));
    expect(rpc.calls.some((c) => c.method === 'eth_getLogs')).toBe(false);
  });
  it('aborts pending scan setup when identical seller keys are cleared and reimported', async () => {
    generateSession();
    const keys = withSessionSecrets(({ keys, signingKey }) => ({
      spendingKeyHex: Array.from(keys.spendingSecret, (b) => b.toString(16).padStart(2, '0')).join(''),
      viewingKeyHex: Array.from(keys.viewingSecret, (b) => b.toString(16).padStart(2, '0')).join(''),
      signingKeyHex: Array.from(signingKey, (b) => b.toString(16).padStart(2, '0')).join(''),
    }));
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    let release!: (rpc: ReturnType<typeof withManifestChain>) => void;
    const gate = new Promise<ReturnType<typeof withManifestChain>>((resolve) => { release = resolve; });
    const createWorker = vi.fn(() => new InlineWorker()); const checkpoints = memoryCheckpoints();
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => gate, checkpoints, createScanWorker: createWorker }));
    await user.type(screen.getByLabelText('Start block'), '0');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    act(() => { clearSession(); importSession(keys); });
    release(withManifestChain(chainWithLogs(84532, MOCK_HEAD, [])));
    await waitFor(() => {
      const start = screen.getByRole<HTMLButtonElement>('button', { name: 'Start scan' });
      expect(start.disabled).toBe(false);
      expect(start.getAttribute('aria-disabled')).toBeNull();
    });
    expect(createWorker).not.toHaveBeenCalled();
    expect(screen.queryByText(/Finished\./)).toBeNull();
  });

  it('stops an active worker and prevents checkpoints when the same keys are reimported', async () => {
    const pub = generateSession();
    const keys = withSessionSecrets(({ keys, signingKey }) => ({
      spendingKeyHex: Array.from(keys.spendingSecret, (b) => b.toString(16).padStart(2, '0')).join(''),
      viewingKeyHex: Array.from(keys.viewingSecret, (b) => b.toString(16).padStart(2, '0')).join(''),
      signingKeyHex: Array.from(signingKey, (b) => b.toString(16).padStart(2, '0')).join(''),
    }));
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const mine = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 120, index: 0, caller: FAKE_ROUTER });
    const worker = new InlineWorker(); const original = worker.postMessage.bind(worker);
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; }); let batchPending = false;
    worker.postMessage = (message): void => { if (message.type === 'batch') { batchPending = true; void gate.then(() => original(message)); } else original(message); };
    const checkpoints = memoryCheckpoints();
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(chainWithLogs(84532, MOCK_HEAD, [mine.log]))), checkpoints, createScanWorker: () => worker }));
    await user.type(screen.getByLabelText('Start block'), '0'); await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await waitFor(() => expect(batchPending).toBe(true));
    act(() => { clearSession(); importSession(keys); }); release();
    await waitFor(() => expect(worker.terminated).toBe(true));
    expect(checkpoints.load(84532, checkpointKeyId(pub.spendingPublicKey, pub.viewingPublicKey))).toBeUndefined();
    expect(screen.queryByText(/Finished\./)).toBeNull();
  });

});
