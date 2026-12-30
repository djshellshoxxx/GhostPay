// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { encodeMetaAddress, generateKeySet, parseMetadata } from '@ghostpay/core-crypto';
import { createClient, ghostPayRouterAbi, grossForNet, validateRpcUrl, type Address, type Hex, type RpcLog } from '@ghostpay/chain-adapters';
import userEvent from '@testing-library/user-event';
import { decodeAbiParameters, encodeFunctionData } from 'viem/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSession, generateSession } from '../lib/session';
import { SOURCE_TRANSLATOR } from '../i18n/context';
import { SETTINGS_KEY, clearRpcSessionOnly, setRpcSessionOnly } from '../lib/settings';
import { SCAN_PRIVACY_KEY } from '../lib/scanPrivacy';
import { SCAN_LANES_KEY } from '../lib/scanSpam';
import type { Services } from '../lib/services';
import { makeLog, TOKEN_84532 } from '../test/announcements';
import { FAKE_ANNOUNCER, FAKE_ROUTER } from '../test/fakeManifest';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { chainWithLogs } from '../test/mockChain';
import { makeServices, renderApp } from '../test/render';

const loaded: Services['loadManifest'] = (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id), trust: 'unsigned-dev', warning: 'UNSIGNED DEV MANIFEST: test.' });

async function openScan(services: Services): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup();
  renderApp(services);
  await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Scan and receive' }));
  await user.selectOptions(screen.getByLabelText('Chain'), screen.getByRole('option', { name: 'Base Sepolia' }));
  return user;
}

const contacts = () => within(screen.getByRole('list', { name: 'RPC privacy' }));
const disclosure = () => within(document.querySelector('section[aria-labelledby="scan-h"] details') as HTMLElement);
const expectNoContacts = (): void => {
  expect(screen.queryByRole('list', { name: 'RPC privacy' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Start scan' }).hasAttribute('aria-describedby')).toBe(false);
};

const bothRpcs = (): void => { window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' }, rpcUrlsSecondary: { '84532': 'https://rpc2.test' } })); };

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

describe('Scan privacy (spec 10)', () => {
  it.each(['missing manifest', 'missing primary', 'unreadable lanes'] as const)('names no destinations for a %s', async (reason) => {
    generateSession();
    if (reason !== 'missing primary') bothRpcs();
    if (reason === 'unreadable lanes') window.localStorage.setItem(SCAN_LANES_KEY, '{broken');
    const createRpc = vi.fn<Services['createRpc']>();
    const fetchFn = vi.fn<Services['fetchFn']>();
    await openScan(makeServices({ ...(reason === 'missing manifest' ? {} : { loadManifest: loaded }), createRpc, fetchFn }));
    fireEvent.change(screen.getByLabelText('Start block'), { target: { value: '0' } });
    expectNoContacts();
    expect(createRpc).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('withdraws the destinations while the start block is invalid, without opening either RPC', async () => {
    generateSession();
    bothRpcs();
    const createRpc = vi.fn<Services['createRpc']>();
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc }));
    const input = screen.getByLabelText('Start block');
    // Empty is valid: the scan asks these providers for the router deployment block.
    expect(contacts().getAllByRole('listitem')).toHaveLength(2);
    for (const value of ['0', ' 123456789012345 ', '  ']) {
      fireEvent.change(input, { target: { value } });
      expect(contacts().getAllByRole('listitem')).toHaveLength(2);
    }
    for (const value of ['1234567890123456', 'not-a-block']) {
      fireEvent.change(input, { target: { value } });
      expectNoContacts();
    }
    await user.clear(input);
    expect(contacts().getAllByRole('listitem')).toHaveLength(2);
    expect(createRpc).not.toHaveBeenCalled();
  });

  it('ignores the typed start only when resuming a checkpoint', async () => {
    generateSession();
    bothRpcs();
    const createRpc = vi.fn<Services['createRpc']>();
    const services = makeServices({ loadManifest: loaded, createRpc });
    vi.spyOn(services.checkpoints, 'load').mockReturnValue({ nextBlock: 100n });
    const user = await openScan(services);
    fireEvent.change(screen.getByLabelText('Start block'), { target: { value: 'not-a-block' } });
    expect(contacts().getAllByRole('listitem')).toHaveLength(2);
    const resume = screen.getByLabelText('Resume from checkpoint');
    await user.click(resume);
    expectNoContacts();
    await user.click(resume);
    expect(contacts().getAllByRole('listitem')).toHaveLength(2);
    expect(createRpc).not.toHaveBeenCalled();
  });

  it.each([
    [SCAN_PRIVACY_KEY, { requireProxyy: true }],
    [SCAN_LANES_KEY, { matchCoverr: true }],
    [SCAN_PRIVACY_KEY, { source: 'indexer', indexerUrls: { '84532': 'https://index.I2P./' } }],
  ] as const)('refuses unreadable %s before any contact (%o)', async (key, value) => {
    generateSession();
    bothRpcs();
    window.localStorage.setItem(key, JSON.stringify(value));
    const createRpc = vi.fn<Services['createRpc']>();
    const fetchFn = vi.fn<Services['fetchFn']>();
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc, fetchFn }));
    await user.type(screen.getByLabelText('Start block'), '0');
    expectNoContacts();
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/could not be read exactly as saved/);
    expect(createRpc).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('opens neither provider when saved transport choices disagree', async () => {
    generateSession();
    bothRpcs();
    window.localStorage.setItem(SCAN_PRIVACY_KEY, '{"transport":"local-proxy","transport":"direct"}');
    const createRpc = vi.fn<Services['createRpc']>();
    const fetchFn = vi.fn<Services['fetchFn']>();
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc, fetchFn }));
    await user.type(screen.getByLabelText('Start block'), '100');
    expectNoContacts();
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Scan blocked: .*could not be read exactly as saved/);
    expect(createRpc).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('does not switch to a newly saved custom endpoint before the disclosure updates', async () => {
    generateSession();
    bothRpcs();
    const createRpc = vi.fn<Services['createRpc']>();
    const fetchFn = vi.fn<Services['fetchFn']>();
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc, fetchFn }));
    await user.type(screen.getByLabelText('Start block'), '100');
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ transport: 'tor-browser', endpoints: { '84532': 'https://new.test' } }));
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect(await screen.findByText(/Scan stopped: the scan privacy settings or an RPC this scan uses changed/)).toBeTruthy();
    expect(createRpc).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each(['primary', 'secondary'] as const)('opens no RPC when the disclosed %s was removed before the storage event', async (role) => {
    generateSession();
    bothRpcs();
    const createRpc = vi.fn<Services['createRpc']>(() => Promise.resolve(withManifestChain(chainWithLogs(84532, 500, []))));
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc }));
    await user.type(screen.getByLabelText('Start block'), '100');
    expect(contacts().getAllByRole('listitem')).toHaveLength(2);
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      rpcUrls: role === 'primary' ? {} : { '84532': 'https://rpc.test' },
      rpcUrlsSecondary: role === 'secondary' ? {} : { '84532': 'https://rpc2.test' },
    }));
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect(createRpc).not.toHaveBeenCalled();
    expect(await screen.findByText(/Scan stopped: the scan privacy settings or an RPC this scan uses changed/)).toBeTruthy();
    expectNoContacts();
  });

  it('rechecks both endpoints after the primary opens and before the second handshake', async () => {
    generateSession();
    bothRpcs();
    const opened: string[] = [];
    const primary = chainWithLogs(84532, 500, []);
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: (_chain, url) => {
      opened.push(new URL(url).host);
      window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
      return Promise.resolve(withManifestChain(primary));
    } }));
    await user.type(screen.getByLabelText('Start block'), '100');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect(opened).toEqual(['rpc.test']);
    expect(primary.calls).toHaveLength(0);
    expect(await screen.findByText(/Scan stopped: the scan privacy settings or an RPC this scan uses changed/)).toBeTruthy();
  });

  it('uses a tab-only provider after a refused save, until another tab changes the stored route', async () => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://old.test/' } }));
    const opened: string[] = [];
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: (_chain, url) => {
      opened.push(url);
      return Promise.resolve(withManifestChain(chainWithLogs(84532, 500, [])));
    } }));
    const nav = within(screen.getByRole('navigation', { name: 'Main' }));
    await user.click(nav.getByRole('button', { name: 'Settings' }));
    fireEvent.change(screen.getByLabelText('Base Sepolia RPC URL'), { target: { value: 'https://session.test/' } });
    const refusal = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('Storage is full', 'QuotaExceededError');
    });
    try {
      await user.click(screen.getByRole('button', { name: 'Save settings' }));
      expect(refusal.mock.calls[0]?.[0]).toBe(SETTINGS_KEY);
      expect(screen.getByText(/apply to this tab only/)).toBeTruthy();
    } finally { refusal.mockRestore(); }
    await user.click(nav.getByRole('button', { name: 'Scan and receive' }));
    await user.selectOptions(screen.getByLabelText('Chain'), screen.getByRole('option', { name: 'Base Sepolia' }));
    await user.type(screen.getByLabelText('Start block'), '100');
    expect(contacts().getByText('https://session.test')).toBeTruthy();
    expect(contacts().queryByText('https://old.test')).toBeNull();
    expect(opened).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect(await screen.findByText(/Finished\./)).toBeTruthy();
    expect(opened).toEqual(['https://session.test/']);
    window.localStorage.removeItem(SETTINGS_KEY);
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect(await screen.findByText(/Scan stopped: the scan privacy settings or an RPC this scan uses changed/)).toBeTruthy();
    expect(opened).toEqual(['https://session.test/']);
    expectNoContacts();
  });

  it('checks the Settings route again before a handshake retry', async () => {
    generateSession();
    bothRpcs();
    const sent = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 503 }));
    try {
      const user = await openScan(makeServices({ loadManifest: loaded, createRpc: (chain, url, options) =>
        createClient(chain, url, { ...options, sleep: () => { window.localStorage.removeItem(SETTINGS_KEY); return Promise.resolve(); } }) }));
      await user.type(screen.getByLabelText('Start block'), '100');
      await user.click(screen.getByRole('button', { name: 'Start scan' }));
      expect(await screen.findByText(/Scan stopped: the scan privacy settings or an RPC this scan uses changed/)).toBeTruthy();
      expect(sent.mock.calls.map(([url]) => url)).toEqual(['https://rpc.test/']);
    } finally { sent.mockRestore(); }
  });

  it('does not mention cover lookups while the opt-in is off', async () => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const rpc = chainWithLogs(84532, 2500, []);
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)) }));
    await user.type(screen.getByLabelText('Start block'), '0');
    expect(disclosure().getByText(/Scan RPC/)).toBeTruthy();
    expect(contacts().getByText('https://rpc.test')).toBeTruthy();
    expect(rpc.calls).toHaveLength(0);
    expect(screen.queryByText(/about half of the other router payments each scan reads are looked up/)).toBeNull();
  });

  it('discloses cover lookups when the opt-in is on, and still scans', async () => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    window.localStorage.setItem(SCAN_LANES_KEY, JSON.stringify({ floodPerBlock: 32, spamScoring: true, privacySetTransfers: false, matchCover: true }));
    const rpc = chainWithLogs(84532, 2500, []);
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)) }));
    expect(screen.getByText(/about half of the other router payments each scan reads are looked up/)).toBeTruthy();
    await user.type(screen.getByLabelText('Start block'), '0');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await waitFor(() => { expect(screen.getByText(/Finished\./)).toBeTruthy(); });
  });

  it('blocks the scan, sending nothing, when the saved cover choice cannot be read', async () => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    window.localStorage.setItem(SCAN_LANES_KEY, '{"matchCover":tru');
    const created: string[] = [];
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: (_c, url) => { created.push(url); return Promise.resolve(withManifestChain(chainWithLogs(84532, 500, []))); } }));
    await user.type(screen.getByLabelText('Start block'), '100');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Scan blocked: .*could not be read exactly as saved/);
    expect(created).toEqual([]);
  });

  it.each([
    ['turned on', false, JSON.stringify({ matchCover: true })],
    ['turned off', true, JSON.stringify({ matchCover: false })],
    ['made unreadable', true, '{broken'],
  ])('stops a running scan, sending nothing more, when cover lookups are %s in another tab', async (_name, atStart, changed) => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    window.localStorage.setItem(SCAN_LANES_KEY, JSON.stringify({ matchCover: atStart }));
    const base = withManifestChain(chainWithLogs(84532, 2500, []));
    let pages = 0;
    const client: typeof base = { ...base, getLogs: async (filter) => { pages += 1; const logs = await base.getLogs(filter); window.localStorage.setItem(SCAN_LANES_KEY, changed); return logs; } };
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(client) }));
    await user.type(screen.getByLabelText('Start block'), '0');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect(await screen.findByText(/Scan stopped: the scan privacy settings or an RPC this scan uses changed/)).toBeTruthy();
    expect(pages).toBe(1);
    expect(screen.queryByText(/Finished\./)).toBeNull();
  });

  it.each(['keep', 'revoke'] as const)('honours the transfer-estimate choice during a scan (%s)', async (choice) => {
    const seller = generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    window.localStorage.setItem(SCAN_LANES_KEY, JSON.stringify({ privacySetTransfers: true }));
    const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
    const payer = '0x2222222222222222222222222222222222222222' as Address;
    const payment = makeLog({ announcer: FAKE_ANNOUNCER, caller: FAKE_ROUTER, metaAddress: seller.metaAddress, block: 120, index: 100 });
    const [ephemeral, metadata] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], payment.log.data as Hex);
    const parsed = parseMetadata(metadata);
    if (parsed.kind !== 'erc20') throw new Error('expected ERC-20 fixture');
    const transfer: RpcLog = {
      address: parsed.token.toLowerCase(),
      blockNumber: payment.log.blockNumber,
      blockHash: payment.log.blockHash,
      ...(payment.log.transactionHash === undefined ? {} : { transactionHash: payment.log.transactionHash }),
      logIndex: '0x63',
      topics: [TRANSFER_TOPIC, `0x${payer.slice(2).padStart(64, '0')}`, payment.log.topics[2]!],
      data: `0x${parsed.netAmount.toString(16).padStart(64, '0')}`,
    };
    const txHash = payment.log.transactionHash?.toLowerCase();
    const base = withManifestChain(chainWithLogs(84532, 500, [payment.log], (method, params) => {
      if (method !== 'eth_getTransactionReceipt' && method !== 'eth_getTransactionByHash') return undefined;
      if (txHash === undefined || String(params[0]).toLowerCase() !== txHash) return undefined;
      const common = { to: FAKE_ROUTER, from: payer, blockHash: payment.log.blockHash, blockNumber: payment.log.blockNumber };
      if (method === 'eth_getTransactionReceipt') {
        return { ...common, status: '0x1', transactionHash: payment.log.transactionHash, logs: [transfer, payment.log] };
      }
      if (method === 'eth_getTransactionByHash') {
        return {
          ...common,
          hash: payment.log.transactionHash,
          value: '0x0',
          input: encodeFunctionData({
            abi: ghostPayRouterAbi,
            functionName: 'payERC20',
            args: [parsed.token, payment.stealthAddress as Address, grossForNet(parsed.netAmount), parsed.netAmount, 9999999999n, ephemeral, metadata],
          }),
        };
      }
      return undefined;
    }));
    let tokenReads = 0;
    const client: typeof base = { ...base, getLogs: async (filter) => {
      if (filter.address.toLowerCase() === TOKEN_84532.toLowerCase() && filter.topics.length === 1) {
        tokenReads++;
        return [];
      }
      const logs = await base.getLogs(filter);
      if (choice === 'revoke' && filter.address.toLowerCase() === FAKE_ANNOUNCER.toLowerCase()) {
        window.localStorage.setItem(SCAN_LANES_KEY, JSON.stringify({ privacySetTransfers: false }));
      }
      return logs;
    } };
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(client) }));
    await user.type(screen.getByLabelText('Start block'), '100');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    if (choice === 'revoke') {
      expect(await screen.findByText(/Scan stopped: the scan privacy settings or an RPC this scan uses changed/)).toBeTruthy();
      expect(tokenReads).toBe(0);
    } else {
      await waitFor(() => { expect(screen.getByText(/Finished\./)).toBeTruthy(); });
      expect(tokenReads).toBeGreaterThan(0);
    }
  });

  it.each([[true, true], [false, false]])('looks up other router payments only when cover lookups are on (%s)', async (matchCover, expected) => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    window.localStorage.setItem(SCAN_LANES_KEY, JSON.stringify({ matchCover }));
    // Router payments to other sellers: nothing matches. With 24 of them the keyed half is empty once in 2^24 runs.
    const strangers = Array.from({ length: 24 }, (_, i) => makeLog({ announcer: FAKE_ANNOUNCER, caller: FAKE_ROUTER, metaAddress: encodeMetaAddress(generateKeySet()), block: 100 + i, index: i }).log);
    const rpc = chainWithLogs(84532, 500, strangers);
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)) }));
    await user.type(screen.getByLabelText('Start block'), '0');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await waitFor(() => { expect(screen.getByText(/Finished\./)).toBeTruthy(); }, { timeout: 10_000 });
    expect(rpc.calls.some((c) => c.method === 'eth_getTransactionReceipt')).toBe(expected);
  });

  it('queries announcements only in whole aligned windows by default and shows what each party learns', async () => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const rpc = chainWithLogs(84532, 2500, []);
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)) }));
    await user.type(screen.getByLabelText('Start block'), '1234');
    expect(disclosure().getByText(/Scan RPC/)).toBeTruthy();
    expect(contacts().getByText('https://rpc.test')).toBeTruthy();
    expect(rpc.calls).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await waitFor(() => { expect(screen.getByText(/Finished\./)).toBeTruthy(); });
    const scans = rpc.calls.filter((c) => c.method === 'eth_getLogs' && (c.params[0] as { address?: string }).address?.toLowerCase() === FAKE_ANNOUNCER.toLowerCase());
    expect(scans.length).toBeGreaterThan(0);
    for (const c of scans) expect((c.params[0] as { fromBlock: bigint }).fromBlock % 1000n).toBe(0n);
  });

  it('describes both roles on the same endpoint and leaves both client opens to Start', async () => {
    generateSession();
    const url = 'https://rpc.test:8443/private-path?token=fixture';
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      rpcUrls: { '84532': url }, rpcUrlsSecondary: { '84532': url },
    }));
    const createRpc = vi.fn<Services['createRpc']>(() => Promise.resolve(withManifestChain(chainWithLogs(84532, 500, []))));
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc }));
    await user.type(screen.getByLabelText('Start block'), '100');
    const start = screen.getByRole('button', { name: 'Start scan' });
    const named = ['Scan RPC: https://rpc.test:8443', 'Second RPC: https://rpc.test:8443'];
    expect(contacts().getAllByRole('listitem').map((item) => item.textContent)).toEqual(named);
    expect(screen.getByRole('button', { name: 'Start scan', description: 'RPC privacy ' + named.join(' ') })).toBe(start);
    expect(disclosure().getByText('Second RPC:')).toBeTruthy();
    expect(document.body.innerHTML).not.toMatch(/private-path|token=fixture/);
    expect(createRpc).not.toHaveBeenCalled();
    await user.click(start);
    expect(await screen.findByText(/Finished\./)).toBeTruthy();
    expect(createRpc.mock.calls.map(([, endpoint]) => endpoint)).toEqual([url, url]);
  });

  it.each(['tor-browser', 'local-proxy'] as const)('ignores duplicate URLs outside the selected %s path', async (transport) => {
    generateSession();
    // Tor uses an independent scan endpoint. A required proxy uses neither Settings RPC.
    const requireProxy = transport === 'local-proxy';
    const url = 'https://localhost/';
    const scanUrl = requireProxy ? url : 'https://scan.test/';
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': url }, rpcUrlsSecondary: { '84532': url } }));
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ transport, requireProxy, endpoints: { '84532': scanUrl } }));
    // This endpoint goes through the ordinary client handshake before reading the synthetic chain.
    const primary = withManifestChain(chainWithLogs(84532, 500, [], (method) => method === 'eth_chainId' ? '0x14a34' : undefined));
    const secondary = chainWithLogs(84532, 500, []);
    const createRpc = vi.fn<Services['createRpc']>().mockResolvedValue(withManifestChain(secondary));
    const user = await openScan(makeServices({
      loadManifest: loaded, createRpc,
      fetchFn: async (endpoint, init) => {
        expect(endpoint).toBe(scanUrl);
        if (typeof init.body !== 'string') throw new Error('Expected an RPC request');
        const { id, method, params } = JSON.parse(init.body) as { id: number; method: string; params: unknown[] };
        const result = await primary.request(method, params);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }));
      },
    }));
    await user.type(screen.getByLabelText('Start block'), '100');
    expect(contacts().getAllByRole('listitem').map((li) => li.textContent)).toEqual(requireProxy
      ? ['Your local proxy: https://localhost'] : ['Scan RPC: https://scan.test', 'Second RPC: https://localhost']);
    expect(createRpc).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect(await screen.findByText(/Finished\./)).toBeTruthy();
    expect(createRpc.mock.calls.map(([, endpoint]) => endpoint)).toEqual(requireProxy ? [] : [url]);
    expect(secondary.calls.some((call) => call.method === 'eth_getLogs')).toBe(!requireProxy);
  });

  it('queries the second RPC in the same aligned windows, never from the exact checkpoint (L3-F5)', async () => {
    generateSession();
    bothRpcs();
    const primary = chainWithLogs(84532, 2500, []);
    const secondary = chainWithLogs(84532, 2500, []);
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: (_c, url) => Promise.resolve(withManifestChain(new URL(url).host === 'rpc2.test' ? secondary : primary)) }));
    await user.type(screen.getByLabelText('Start block'), '1234');
    expect(disclosure().getByText(/Second RPC/)).toBeTruthy();
    expect(contacts().getByText('https://rpc2.test')).toBeTruthy();
    expect(secondary.calls).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await waitFor(() => { expect(screen.getByText(/Finished\./)).toBeTruthy(); });
    const scans = secondary.calls.filter((c) => c.method === 'eth_getLogs' && (c.params[0] as { address?: string }).address?.toLowerCase() === FAKE_ANNOUNCER.toLowerCase());
    expect(scans.length).toBeGreaterThan(0);
    for (const c of scans) expect((c.params[0] as { fromBlock: bigint }).fromBlock % 1000n).toBe(0n);
  });

  it.each(['different fee recipient', 'different runtime', 'unavailable'] as const)('checks the manifest on both authorized scan providers before querying logs (%s)', async (problem) => {
    generateSession();
    bothRpcs();
    const primary = chainWithLogs(84532, 2500, []);
    const secondary = chainWithLogs(84532, 2500, []);
    const other = withManifestChain(secondary, problem === 'different runtime'
      ? { code: {} }
      : { feeRecipient: '0x00000000000000000000000000000000deadbeef' });
    const request = vi.fn(other.request.bind(other));
    if (problem === 'unavailable') request.mockRejectedValue(new Error('private RPC response'));
    const services = makeServices({
      loadManifest: loaded,
      createRpc: (_c, url) => Promise.resolve(new URL(url).host === 'rpc2.test' ? { ...other, request } : withManifestChain(primary)),
    });
    const worker = vi.spyOn(services, 'createScanWorker');
    const user = await openScan(services);
    expect(request).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText('Start block'), '1234');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    // The refusal names the cause (L2-I4): disagreement between the providers, or the second RPC failing.
    expect(await screen.findByText(SOURCE_TRANSLATOR.t(problem === 'unavailable' ? 'scan.error.secondRpc' : 'scan.error.manifestDisagree'))).toBeTruthy();
    expect(request).toHaveBeenCalled();
    expect(worker).not.toHaveBeenCalled();
    expect([...primary.calls, ...secondary.calls].some((c) => c.method === 'eth_getLogs')).toBe(false);
    expect(document.body.textContent).not.toContain('private RPC response');
    expect(screen.queryByText(/Finished\./)).toBeNull();
  });

  it('stops both manifest readers before a retry when a provider was removed', async () => {
    generateSession();
    bothRpcs();
    const primary = withManifestChain(chainWithLogs(84532, 2500, []));
    const secondary = withManifestChain(chainWithLogs(84532, 2500, []), { feeRecipient: '0x00000000000000000000000000000000deadbeef' });
    const first = vi.fn(primary.request.bind(primary));
    const second = vi.fn(secondary.request.bind(secondary));
    const user = await openScan(makeServices({
      loadManifest: loaded,
      createRpc: (_c, url) => Promise.resolve(new URL(url).host === 'rpc2.test' ? { ...secondary, request: second } : { ...primary, request: first }),
      sleep: () => { window.localStorage.removeItem(SETTINGS_KEY); return Promise.resolve(); },
    }));
    await user.type(screen.getByLabelText('Start block'), '1234');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect(await screen.findByText(/Scan stopped: the scan privacy settings or an RPC this scan uses changed/)).toBeTruthy();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('refuses a single-provider scan before a new secondary RPC storage event arrives', async () => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const opened: string[] = [];
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: (chain, url) => {
      opened.push(url);
      return Promise.resolve(withManifestChain(chainWithLogs(chain.chainId, 2500, [])));
    } }));
    await user.type(screen.getByLabelText('Start block'), '0');
    bothRpcs();
    // Before the storage event arrives a form edit can re-render the stale selection.
    await user.type(screen.getByLabelText('Start block'), '1');
    expectNoContacts();
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Scan stopped: the scan privacy settings or an RPC/);
    expect(opened).toEqual([]);
    expectNoContacts();
  });

  it('blocks, scanning nothing, when a stored second RPC is a WebSocket URL an earlier version accepted (bug hunt #3)', async () => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' }, rpcUrlsSecondary: { '84532': 'wss://rpc2.test/ws' } }));
    const primary = chainWithLogs(84532, 2500, []);
    // Like the real services: an RPC URL the validator refuses cannot be opened.
    const createRpc: Services['createRpc'] = (_c, url) => Promise.resolve().then(() => {
      validateRpcUrl(url);
      return withManifestChain(primary);
    });
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc }));
    await user.type(screen.getByLabelText('Start block'), '0');
    expect(contacts().getByText('https://rpc.test')).toBeTruthy();
    expect(contacts().getAllByRole('listitem')).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Scan blocked: the second RPC configured for this chain could not be used/);
    expect(screen.queryByText(/Finished\./)).toBeNull();
    expect(primary.calls.filter((c) => c.method === 'eth_getLogs')).toHaveLength(0);
  });

  it('discloses only the primary handshake if a retained blocker prevents reaching the indexer', async () => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      rpcUrls: { '84532': 'https://rpc.test' }, rpcUrlsSecondary: { '84532': 'wss://user:fixture@blocked.test' },
    }));
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({
      source: 'indexer', indexerUrls: { '84532': 'https://indexer.test' },
    }));
    const opened: string[] = [];
    const fetchFn = vi.fn<Services['fetchFn']>();
    const user = await openScan(makeServices({ loadManifest: loaded, fetchFn, createRpc: (_chain, url) => {
      opened.push(validateRpcUrl(url));
      return Promise.resolve(withManifestChain(chainWithLogs(84532, 500, [])));
    } }));
    await user.type(screen.getByLabelText('Start block'), '0');
    expect(contacts().getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Scan RPC: https://rpc.test']);
    expect(disclosure().queryByText('Second RPC:')).toBeNull();
    expect(disclosure().queryByText('Indexer operator:')).toBeNull();
    expect(document.body.innerHTML).not.toMatch(/user:fixture|blocked\.test|indexer\.test|rejected-websocket/);
    expect(opened).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Scan blocked: the second RPC configured for this chain could not be used/);
    expect(opened).toEqual(['https://rpc.test/']);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('blocks instead of scanning directly when the private path is required but the transport is Direct', async () => {
    generateSession();
    bothRpcs();
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ transport: 'direct', requireProxy: true }));
    const created: string[] = [];
    const user = await openScan(makeServices({ loadManifest: loaded, createRpc: (_c, url) => { created.push(url); return Promise.resolve(withManifestChain(chainWithLogs(84532, 500, []))); } }));
    await user.type(screen.getByLabelText('Start block'), '100');
    expectNoContacts();
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect(await screen.findByText(/Require the private path/)).toBeTruthy();
    expect(created).toEqual([]);
  });

  it('never falls back to the Settings RPCs when the local proxy endpoint is down', async () => {
    generateSession();
    bothRpcs();
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ transport: 'local-proxy', requireProxy: true, endpoints: { '84532': 'http://127.0.0.1:8545' } }));
    const created: string[] = [];
    const fetched: string[] = [];
    const user = await openScan(makeServices({
      loadManifest: loaded,
      createRpc: (_c, url) => { created.push(url); return Promise.resolve(withManifestChain(chainWithLogs(84532, 500, []))); },
      fetchFn: (url) => { fetched.push(url); return Promise.reject(new Error('connection refused')); },
    }));
    await user.type(screen.getByLabelText('Start block'), '100');
    expect(contacts().getByText('http://127.0.0.1:8545')).toBeTruthy();
    expect(contacts().getAllByRole('listitem')).toHaveLength(1);
    expect(fetched).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    expect(await screen.findByText(/did not fall back/)).toBeTruthy();
    expect(created).toEqual([]);
    expect(fetched.length).toBeGreaterThan(0);
    expect(fetched.every((u) => u.startsWith('http://127.0.0.1:8545'))).toBe(true);
  });
});

// Salvage PR #836 lead review: the scan's route check must follow a session-only Settings RPC (never stored). Comparing
// storage alone sees "no RPC" before and after, so a change in this tab went unnoticed.
describe('Scan with a session-only Settings RPC (TM4)', () => {
  it.each([
    ['cleared', undefined],
    ['replaced', 'https://other-session.test'],
  ] as const)('stops a running scan, sending nothing more, when the session-only endpoint is %s', async (_name, next) => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({}));
    setRpcSessionOnly('primary', '84532', 'https://rpc.test');
    const base = withManifestChain(chainWithLogs(84532, 2500, []));
    let pages = 0;
    const client: typeof base = { ...base, getLogs: async (filter) => { pages += 1; const logs = await base.getLogs(filter); setRpcSessionOnly('primary', '84532', next); return logs; } };
    try {
      const user = await openScan(makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(client) }));
      await user.type(screen.getByLabelText('Start block'), '0');
      await user.click(screen.getByRole('button', { name: 'Start scan' }));
      expect(await screen.findByText(/Scan stopped: the scan privacy settings or an RPC this scan uses changed/)).toBeTruthy();
      expect(pages).toBe(1);
      expect(screen.queryByText(/Finished\./)).toBeNull();
    } finally {
      clearRpcSessionOnly();
    }
  });
});
