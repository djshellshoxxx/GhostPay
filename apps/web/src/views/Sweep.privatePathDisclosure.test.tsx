// @vitest-environment jsdom
// A relayer sweep does not use the private scan path: "Get relayer quote" reads the deployment back from the Settings
// RPC directly, signing reads that RPC again (one-time address, token), and the quote request and the signed sweep go
// straight to the relayer. When the user required the private path, Sweep says so before the quote action. It only
// discloses: the quote button is itself the explicit click, as the balance read is; the direct sweep path is unchanged.
import type { RpcClient } from '@ghostpay/chain-adapters';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import en from '../../locales/en.json';
import es from '../../locales/es.json';
import ja from '../../locales/ja.json';
import ar from '../../locales/ar.json';
import { SOURCE_CATALOG } from '../i18n/catalog';
import { SECURITY_KEYS } from '../i18n/securityKeys';
import { DEFAULT_SCAN_PRIVACY, SCAN_PRIVACY_KEY, type ScanPrivacySettings } from '../lib/scanPrivacy';
import type { ScanMatch } from '../lib/scanClient';
import { clearSession, generateSession } from '../lib/session';
import { ServicesContext, type Services } from '../lib/services';
import { DEFAULT_SETTINGS } from '../lib/settings';
import { AppContext, resetSweepAttemptsForTests, type AppState } from '../state';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { makeServices } from '../test/render';
import { Sweep } from './Sweep';

const CHAIN = 84532;
const OWNER = '0x1111111111111111111111111111111111111111';
const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const DESTINATION = '0x6666666666666666666666666666666666666666';
const READ = 'Read balance from the Settings RPC';
const QUOTE = 'Get relayer quote';
const KEY = 'sweep.relayer.privatePathWarning';
const PRIVATE: Partial<ScanPrivacySettings> = { transport: 'local-proxy', endpoints: { [String(CHAIN)]: 'http://127.0.0.1:1/' }, requireProxy: true };
const WARNING = /Your scan settings require the private path, but a relayer sweep does not use it/;

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  resetSweepAttemptsForTests();
});
afterEach(() => { cleanup(); clearSession(); });

function store(patch: Partial<ScanPrivacySettings> | undefined): void {
  if (patch !== undefined) window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ ...DEFAULT_SCAN_PRIVACY, ...patch }));
}

function mount(options: { readonly relayerUrl?: string; readonly native?: boolean } = {}) {
  let rpcCalls = 0;
  const rpcMethods: string[] = [];
  const fetches: { url: string; init: RequestInit | undefined }[] = [];
  const fetchFn: Services['fetchFn'] = (url, init) => {
    fetches.push({ url, init });
    return new Promise<Response>(() => undefined);
  };
  const inner: RpcClient = {
    chainId: CHAIN,
    request: (method) => {
      rpcMethods.push(method);
      return Promise.resolve(`0x${(5_000_000n).toString(16).padStart(64, '0')}`);
    },
    blockNumber: () => Promise.resolve(0n), getBlock: () => Promise.resolve(null), getLogs: () => Promise.resolve([]),
  };
  const rpc = withManifestChain(inner);
  const metadata = options.native === true ? { kind: 'native' } : { kind: 'erc20', token: TOKEN };
  const match = { chainId: CHAIN, stealthAddress: OWNER, metadata, announcement: {} } as unknown as ScanMatch;
  const app: AppState = {
    view: 'sweep', setView: () => undefined,
    settings: { ...DEFAULT_SETTINGS, relayerUrl: options.relayerUrl ?? 'https://relay.test', rpcUrls: { [String(CHAIN)]: 'https://rpc.test/' } },
    updateSettings: () => true, session: generateSession(), fragment: undefined, setFragment: () => undefined,
    matches: [match], setMatches: () => undefined, sweepTarget: { match, chainId: CHAIN }, selectForSweep: () => undefined,
    getRpc: () => { rpcCalls += 1; return Promise.resolve(rpc); }, getSecondaryRpc: () => Promise.resolve(undefined), announce: () => undefined,
  };
  const services = makeServices({ fetchFn, loadManifest: (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) }) });
  render(<ServicesContext.Provider value={services}><AppContext.Provider value={app}><Sweep /></AppContext.Provider></ServicesContext.Provider>);
  return { fetches, rpcCalls: () => rpcCalls, rpcMethods };
}

const settle = async (): Promise<void> => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const warning = (): HTMLElement | null => screen.queryByText(WARNING)?.closest('[role="note"]') ?? null;

describe('Sweep relayer route behind a required private path', () => {
  it('shows an accessible warning before the quote action, with nothing read or sent yet', async () => {
    store(PRIVATE);
    const m = mount();
    await settle();
    const note = warning();
    expect(note).not.toBeNull();
    expect(note!.getAttribute('role')).toBe('note');
    const quote = screen.getByRole('button', { name: QUOTE });
    // The warning precedes the quote button in reading order.
    expect(note!.compareDocumentPosition(quote) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(note!.textContent).toContain('These app settings do not route these requests through Tor. Any Tor protection depends on your browser or network setup.');
    expect(note!.textContent).toMatch(/directly to the relayer in Settings, not through your private scan path/);
    expect(m.rpcCalls()).toBe(0);
    expect(m.rpcMethods).toEqual([]);
    expect(m.fetches).toEqual([]);
  });

  it('also warns when the path is required but the transport is still direct', async () => {
    window.localStorage.setItem(SCAN_PRIVACY_KEY, JSON.stringify({ ...DEFAULT_SCAN_PRIVACY, transport: 'direct', requireProxy: true }));
    mount();
    await settle();
    expect(warning()).not.toBeNull();
  });

  it('does not show it with the default scan settings or an optional private path', async () => {
    mount();
    await settle();
    expect(screen.getByRole('button', { name: QUOTE })).toBeTruthy();
    expect(warning()).toBeNull();
    cleanup();
    store({ ...PRIVATE, requireProxy: false });
    mount();
    await settle();
    expect(screen.getByRole('button', { name: QUOTE })).toBeTruthy();
    expect(warning()).toBeNull();
  });

  it('does not show it on the direct route, and shows it again when the relayer route is selected', async () => {
    store(PRIVATE);
    mount();
    await settle();
    expect(warning()).not.toBeNull();
    fireEvent.click(screen.getByLabelText(/^Directly/));
    await settle();
    expect(screen.queryByRole('button', { name: QUOTE })).toBeNull();
    expect(warning()).toBeNull();
    fireEvent.click(screen.getByLabelText(/^Through the relayer/));
    await settle();
    expect(warning()).not.toBeNull();
  });

  it('does not show it when no relayer route exists (no relayer URL, or a native balance)', async () => {
    store(PRIVATE);
    mount({ relayerUrl: '' });
    await settle();
    expect(screen.queryByRole('button', { name: QUOTE })).toBeNull();
    expect(warning()).toBeNull();
    cleanup();
    mount({ native: true });
    await settle();
    expect(screen.queryByRole('button', { name: QUOTE })).toBeNull();
    expect(warning()).toBeNull();
  });

  it('keeps showing it while the quote is requested; the click is the only thing that contacts the relayer', async () => {
    store(PRIVATE);
    const m = mount();
    fireEvent.click(screen.getByRole('button', { name: READ }));
    await screen.findByText('5 USDC');
    fireEvent.change(screen.getByLabelText(/^Destination address/), { target: { value: DESTINATION } });
    await waitFor(() => { expect(screen.getByRole<HTMLButtonElement>('button', { name: QUOTE }).disabled).toBe(false); });
    expect(warning()).not.toBeNull();
    expect(m.fetches).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: QUOTE }));
    await waitFor(() => { expect(m.fetches).toHaveLength(1); });
    expect(m.fetches[0]!.url).toBe('https://relay.test/v1/quote');
    expect(warning()).not.toBeNull();
  });
});

describe('sweep.relayer.privatePathWarning catalog entries', () => {
  it('is a source message, registered as a security key, and present in every locale', () => {
    const source = SOURCE_CATALOG.messages as Record<string, string>;
    expect(source[KEY]).toBe(en.messages[KEY as keyof typeof en.messages]);
    expect(SECURITY_KEYS.has(KEY as never)).toBe(true);
    for (const catalog of [es, ja, ar]) {
      const text = (catalog.messages as Record<string, string>)[KEY];
      expect(text, catalog._meta.locale).toBeTruthy();
    }
  });

  it('keeps the facts the relayer path leaks and the Tor limit', () => {
    const text = (en.messages as Record<string, string>)[KEY]!;
    expect(text).toMatch(/does not use it/);
    expect(text).toMatch(/reads the GhostPay deployment back from the RPC in Settings directly/);
    expect(text).toMatch(/this one-time address and the token/);
    expect(text).toMatch(/not through your private scan path/);
    expect(text).toMatch(/connecting IP address, this one-time address, the token, the destination and the amount/);
    expect(text).toMatch(/do not route these requests through Tor\. Any Tor protection depends on your browser or network setup\./);
    expect(text).not.toMatch(/anonym|unlinkable/i);
  });
});
