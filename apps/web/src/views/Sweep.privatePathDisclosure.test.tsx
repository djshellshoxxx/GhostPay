// @vitest-environment jsdom
import { eip712DomainSeparator, erc20MetadataAbi, erc2612PermitAbi, ghostPaySweepRelayerAbi } from '@ghostpay/chain-adapters';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { encodeFunctionData, encodeFunctionResult } from 'viem/utils';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../lib/services';
import { clearSession, generateSession } from '../lib/session';
import { SCAN_PRIVACY_KEY } from '../lib/scanPrivacy';
import { SETTINGS_KEY } from '../lib/settings';
import * as appState from '../state';
import { makeLog } from '../test/announcements';
import { FAKE_ANNOUNCER, FAKE_FEE_RECIPIENT, FAKE_ROUTER } from '../test/fakeManifest';
import { FAKE_CODE, backedManifest, withManifestChain } from '../test/manifestChain';
import { chainWithLogs } from '../test/mockChain';
import { makeServices, renderApp } from '../test/render';

/**
 * PP-3/PP-4 (docs/handoffs/PRIVATE_PATH_ENFORCEMENT_20261203.md): with a required private path the relayer sweep still
 * reads the deployment back from the Settings RPC directly and sends the quote and the signed sweep directly to the
 * relayer. Sweep must say so before anything is sent. A per-destination recorder checks that the text matches the
 * requests the view actually makes.
 */
const SETTINGS_RPC = 'https://rpc.test';
const RELAYER = 'https://relay.test';
const PROXY = 'http://127.0.0.1:8545';
const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const DEST = '0x6666666666666666666666666666666666666666';
const WARNING = /a relayer sweep does not use it/;
const NONCE_USED_SELECTOR = encodeFunctionData({ abi: ghostPaySweepRelayerAbi, functionName: 'nonceUsed', args: [DEST, 0n] }).slice(0, 10);
/** ERC-2612 `nonces(address)`: the permit read that carries the one-time address. */
const PERMIT_NONCES = '0x7ecebe00';
const loaded: Services['loadManifest'] = (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) });

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  appState.resetSweepAttemptsForTests();
  window.history.replaceState(null, '', '/');
});

const PRIVACY = {
  required: JSON.stringify({ transport: 'local-proxy', requireProxy: true, endpoints: { '84532': PROXY }, windowBlocks: 1000, jitterMinMs: 0, jitterMaxMs: 0, source: 'rpc', indexerUrls: {}, openLaneBudget: 20_000 }),
  unreadable: '{"transport":"local-proxy","requireProxy":tru',
} as const;

/** Each request the view makes, labelled with the destination it went to. */
interface Recorder { readonly sent: string[]; readonly bodies: string[] }

/** Scans with the default (direct) settings, then saves `privacy` (as another tab would) and opens Sweep. */
async function openSweep(privacy: keyof typeof PRIVACY | undefined): Promise<{ readonly user: ReturnType<typeof userEvent.setup>; readonly rec: Recorder; readonly owner: string }> {
  const pub = generateSession();
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': SETTINGS_RPC }, relayerUrl: RELAYER }));
  const mine = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 50, index: 0, caller: FAKE_ROUTER, amount: 5_000_000n });
  const rec: Recorder = { sent: [], bodies: [] };
  const chain = withManifestChain(chainWithLogs(84532, 100, [mine.log], (method, params) => {
    const data = (params[0] as { data?: string } | undefined)?.data ?? '';
    if (method === 'eth_call' && data.startsWith('0x70a08231')) return `0x${(5_000_000n).toString(16).padStart(64, '0')}`;
    if (method === 'eth_call' && data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
    if (method === 'eth_call' && data.startsWith(NONCE_USED_SELECTOR)) return encodeFunctionResult({ abi: ghostPaySweepRelayerAbi, functionName: 'nonceUsed', result: false });
    if (method === 'eth_call' && data.startsWith(PERMIT_NONCES)) return encodeFunctionResult({ abi: erc2612PermitAbi, functionName: 'nonces', result: 0n });
    if (method === 'eth_call') return eip712DomainSeparator({ name: 'USDC', version: '2', chainId: 84532, verifyingContract: TOKEN });
    return undefined;
  }), { code: FAKE_CODE });
  const createRpc: Services['createRpc'] = (_c, url) => Promise.resolve({
    ...chain,
    request: (method: string, params: readonly unknown[]) => {
      const data = (params[0] as { data?: unknown } | undefined)?.data;
      rec.sent.push(`rpc ${url} ${method}${typeof data === 'string' ? ` ${data}` : ''}`);
      return chain.request(method, params);
    },
  });
  const fetchFn: Services['fetchFn'] = (url, init) => {
    rec.sent.push(`fetch ${url}`);
    rec.bodies.push(typeof init.body === 'string' ? init.body : '');
    if (url.endsWith('/v1/sweep')) return Promise.resolve(new Response(JSON.stringify({ txHash: `0x${'34'.repeat(32)}` })));
    return Promise.resolve(new Response(JSON.stringify({ fee: '25000', feeTo: FAKE_FEE_RECIPIENT, expiresAt: 1_800_000_100, quoteToken: 'tok' })));
  };
  const user = userEvent.setup();
  renderApp(makeServices({ loadManifest: loaded, createRpc, fetchFn }));
  await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Scan and receive' }));
  await user.selectOptions(screen.getByLabelText('Chain'), screen.getByRole('option', { name: 'Base Sepolia' }));
  await user.type(screen.getByLabelText('Start block'), '0');
  await user.click(screen.getByRole('button', { name: 'Start scan' }));
  const sweep = (await screen.findAllByRole('button', { name: 'Sweep this payment' }))[0]!;
  if (privacy !== undefined) window.localStorage.setItem(SCAN_PRIVACY_KEY, PRIVACY[privacy]);
  await user.click(sweep);
  return { user, rec, owner: mine.stealthAddress };
}

describe('Sweep: the relayer path is disclosed when the private path is required (PP-3, PP-4)', () => {
  it.each(['required', 'unreadable'] as const)('with %s private-path settings, the warning names every direct destination the quote uses', async (privacy) => {
    const { user, rec, owner } = await openSweep(privacy);
    // Shown before anything is sent to the relayer.
    expect(screen.getByText(WARNING)).toBeTruthy();
    expect(rec.sent.filter((s) => s.startsWith('fetch'))).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
    await screen.findByText('5 USDC');
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    const before = rec.sent.length;
    await user.click(screen.getByRole('button', { name: 'Get relayer quote' }));
    // Settle on the post-quote element before reading the recorder.
    await screen.findByText(/Relayer fee: 0\.025 USDC/);
    const quoteTraffic = rec.sent.slice(before);
    // "first reads the GhostPay deployment back from the RPC in Settings directly"
    expect(quoteTraffic[0]).toMatch(new RegExp(`^rpc ${SETTINGS_RPC}/? eth_`));
    expect(quoteTraffic.some((s) => / eth_getCode/.test(s))).toBe(true);
    // "The quote request … go[es] directly to the relayer in Settings"
    expect(quoteTraffic.at(-1)).toBe(`fetch ${RELAYER}/v1/quote`);
    // "The relayer learns … this one-time address, the token, the destination and the amount."
    const body = rec.bodies.at(-1)!.toLowerCase();
    for (const value of [owner.toLowerCase(), TOKEN.toLowerCase(), DEST, '5000000']) expect(body).toContain(value);
    // "not through your private scan path": nothing went to the proxy.
    expect(rec.sent.some((s) => s.includes('127.0.0.1'))).toBe(false);
    // Sign leg: "Signing the relayed sweep reads from that RPC again, and those reads send it this one-time address and
    // the token (to fetch the token's permit details). … the signed sweep then go[es] directly to the relayer".
    const beforeSign = rec.sent.length;
    await user.click(screen.getByRole('button', { name: 'Sign and submit to relayer' }));
    expect((await screen.findAllByText('Submitted')).length).toBeGreaterThan(0);
    const signTraffic = rec.sent.slice(beforeSign);
    const ownerWord = owner.toLowerCase().slice(2).padStart(64, '0');
    const permitNonce = signTraffic.find((s) => s.includes(` eth_call ${PERMIT_NONCES}`));
    expect(permitNonce).toMatch(new RegExp(`^rpc ${SETTINGS_RPC}/? eth_call `));
    expect(permitNonce?.toLowerCase()).toContain(ownerWord);
    expect(signTraffic.filter((s) => s.startsWith('fetch'))).toEqual([`fetch ${RELAYER}/v1/sweep`]);
    expect(rec.bodies.at(-1)!.toLowerCase()).toContain(owner.toLowerCase());
    expect(rec.sent.some((s) => s.includes('127.0.0.1'))).toBe(false);
    const warning = screen.getByText(WARNING).textContent ?? '';
    for (const phrase of ['RPC in Settings directly', 'this one-time address and the token', 'directly to the relayer', 'IP address', 'one-time address', 'destination', 'amount']) expect(warning).toContain(phrase);
  });

  it('is hidden by default (direct transport, nothing required)', async () => {
    await openSweep(undefined);
    expect(screen.getByRole('button', { name: 'Get relayer quote' })).toBeTruthy();
    expect(screen.queryByText(WARNING)).toBeNull();
  });
});
