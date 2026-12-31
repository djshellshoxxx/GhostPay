// @vitest-environment jsdom
import { encodeFragment, signInvoice, type EncodeOptions } from '@ghostpay/invoice-schema';
import { RailgunRequestError, matchRequestToInvoice } from '@ghostpay/settlement-railgun';
import { act, cleanup, renderHook } from '@testing-library/react';
import { StrictMode, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Services } from '../../../lib/services';
import { ServicesContext } from '../../../lib/services';
import { clearSession, getSessionPublic, withSigningKey } from '../../../lib/session';
import { AppContext, type AppState } from '../../../state';
import { installTestLocks } from '../../../test/locks';
import { NOW, makeParsed } from '../../../test/invoiceFixtures';
import { makeServices } from '../../../test/render';
import type { RailgunController, RailgunControllerDeps } from '../contract';
import { createRailgunDeps, type AppSide } from './deps';
import { useRailgun } from './useRailgun';

/** Public test values of the local capture. */
const PAYEE_0ZK = '0zk1qy9x3mc5mxqppacvt6pkns4w3yeew4f4497987834lua0w2nhj29mrv7j6fe3z53luczkw74t5elquhgxgyl5q95th9qxf9fhsnkkjg0kdyhf5dvlh3pxhhpsjk';
const TOKEN = '0x9a9f2ccfde556a7e9ff0848998aa4a0cfd8863ae';

const made: RailgunControllerDeps[] = [];
const log: string[] = [];
let slowDispose: Promise<void> = Promise.resolve();
vi.mock('./session', () => ({
  createRailgunController: (deps: RailgunControllerDeps) => {
    const id = made.push(deps);
    log.push(`make ${String(id)}`);
    return { id, dispose: async () => { log.push(`end ${String(id)}`); await slowDispose; log.push(`ended ${String(id)}`); } } as unknown as RailgunController;
  },
}));

const side = (app: Partial<AppState> = {}, services: Partial<Services> = {}): AppSide & { app: AppState; readonly services: Services } => ({
  app: { fragment: undefined, settings: { pinnedSigners: [] }, getRpc: () => Promise.resolve(undefined), ...app } as unknown as AppState,
  services: makeServices(services), disclosure: () => Promise.reject(new Error('nobody looked')),
});
const depsOf = (s: AppSide): RailgunControllerDeps => createRailgunDeps(() => s);

/** A real signed invoice on the local chain. The form of the app has no such chain, so the invoice of another chain is signed again. */
async function link(options: EncodeOptions = {}): Promise<string> {
  const { parsed } = await makeParsed();
  const signed = withSigningKey((key) => signInvoice({ ...parsed.invoice, chainId: 31337, token: TOKEN }, key));
  return encodeFragment(signed, options);
}

beforeEach(() => {
  installTestLocks();
  made.length = 0;
  log.length = 0;
  slowDispose = Promise.resolve();
});
afterEach(() => {
  cleanup();
  clearSession();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('T10: what the RAILGUN flow learns about an invoice', () => {
  it('says when there is none, or when the text is no invoice', async () => {
    const { open } = depsOf(side()).invoice;
    expect(await open(null, null)).toEqual({ status: 'missing' });
    expect(await open('hello', null)).toEqual({ status: 'invalid' });
    expect(await open('#gpi=v1.AAAA', null)).toEqual({ status: 'invalid' });
  });

  it('reads the invoice of the app or a pasted link, with the current pins', async () => {
    const fragment = await link();
    const signer = getSessionPublic()?.signerPublicKey ?? '';
    const s = { ...side({ fragment }) };
    const { open } = createRailgunDeps(() => s).invoice;
    const own = await open(null, null);
    expect(own).toMatchObject({ status: 'ok', trust: 'valid-not-pinned', facts: { signatureValid: true, signer, chainId: 31337, token: TOKEN, amountPolicy: { mode: 'fixed_token' } } });
    expect(await open(`https://app.test/${fragment}`, null)).toEqual(own);
    s.app = side({ settings: { pinnedSigners: [signer] } as unknown as AppState['settings'] }).app;
    expect(await open(null, null)).toEqual({ status: 'missing' });
    expect(await open(fragment, null)).toMatchObject({ status: 'ok', trust: 'pinned' });
  });

  it('marks an invoice with a bad signature', async () => {
    const { parsed, fragment } = await makeParsed();
    const other = withSigningKey((key) => signInvoice({ ...parsed.invoice, memo: 'other' }, key));
    // The encoder refuses a bad signature, so the text is changed by hand.
    const text = Buffer.from(fragment.slice('#gpi=v1.'.length), 'base64url').toString().replace(parsed.signature, other.signature);
    const bad = `#gpi=v1.${Buffer.from(text).toString('base64url')}`;
    expect(bad).not.toBe(fragment);
    expect(await depsOf(side()).invoice.open(bad, null)).toMatchObject({ status: 'ok', trust: 'invalid', facts: { signatureValid: false } });
  });

  it('asks for the passphrase, and does not mind one that is not needed', async () => {
    const locked = await link({ passphrase: 'correct horse battery', scryptN: 32_768 });
    const { open } = depsOf(side()).invoice;
    expect(await open(locked, null)).toEqual({ status: 'needs-passphrase' });
    expect(await open(locked, 'wrong horse battery')).toEqual({ status: 'wrong-passphrase' });
    // No link can be made with these, so they are wrong and say nothing about the invoice.
    for (const pass of ['hunter2', ' ', 'x'.repeat(1025)]) expect(await open(locked, pass)).toEqual({ status: 'wrong-passphrase' });
    expect(await open(locked, 'correct horse battery')).toMatchObject({ status: 'ok' });
    expect(await open(await link(), 'correct horse battery')).toMatchObject({ status: 'ok' });
  });

  it('MRG-1: does not call an invoice bad when this browser could not finish the check', async () => {
    const locked = await link({ passphrase: 'correct horse battery', scryptN: 32_768 });
    const { open } = depsOf(side()).invoice;
    const decrypt = vi.spyOn(crypto.subtle, 'decrypt').mockRejectedValueOnce(new DOMException('stopped', 'AbortError'));
    expect(await open(locked, 'correct horse battery')).toEqual({ status: 'unavailable' });
    expect(decrypt).toHaveBeenCalledOnce();
    expect(await open(locked, 'correct horse battery')).toMatchObject({ status: 'ok' });
  });

  it('signs a request that matches the own invoice, only while the session is open', async () => {
    const fragment = await link();
    const { invoice, seller } = depsOf(side({ fragment }));
    const x = await invoice.open(null, null);
    if (x.status !== 'ok') throw new Error('no invoice');
    const { facts } = x;
    expect(seller.signer()).toBe(facts.signer);
    const body = { invoiceDigest: facts.digest, chainId: 31337, token: TOKEN, amount: facts.amountPolicy.tokenAmount ?? '', railgunAddress: PAYEE_0ZK, issuedAt: NOW, expiresAt: facts.expiresAt } as const;
    const signed = await seller.sign(body);
    expect(matchRequestToInvoice(signed, facts, NOW)).toMatchObject({ recipient: PAYEE_0ZK, amount: BigInt(body.amount) });
    await expect(seller.sign({ ...body, amount: '-1' })).rejects.toBeInstanceOf(RailgunRequestError);
    clearSession();
    expect(seller.signer()).toBeNull();
    await expect(seller.sign(body)).rejects.toThrow();
    expect(facts.digest).toMatch(/^0x[0-9a-f]{64}$/);
  });
});

describe('T1: what the RAILGUN flow may reach', () => {
  it('reads the two local files without cache, and has no runtime without a pin', async () => {
    const asked: unknown[] = [];
    const d = depsOf(side({}, { fetchFn: (url, init) => { asked.push([url, init]); return Promise.resolve(new Response('{}')); } }));
    const { signal } = new AbortController();
    await d.host.fetch('./railgun-local.json', { signal, redirect: 'error', credentials: 'omit' });
    expect(asked).toEqual([['./railgun-local.json', { signal, redirect: 'error', credentials: 'omit', cache: 'no-store' }]]);
    expect(d.host.hostname).toBe(window.location.hostname);
    expect(d.host.runtimePin).toBeUndefined();
    await expect(d.runtime.start()).rejects.toMatchObject({ code: 'no-runtime' });
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('T1: does not ask the app page for what only the runtime frame may do, and still sees a browser that lacks it', async () => {
    // The policy of the app page forbids to compile WebAssembly and to start a worker from a blob. The frame has its own policy and its own check.
    vi.stubGlobal('Worker', class { public constructor() { throw new Error('blocked by the policy'); } });
    vi.stubGlobal('WebAssembly', { validate: () => true, instantiate: () => Promise.reject(new Error('blocked by the policy')) });
    const { probe } = depsOf(side()).host;
    try {
      expect(await probe()).toMatchObject({ supported: true, missing: [] });
      vi.stubGlobal('WebAssembly', undefined);
      expect(await probe()).toMatchObject({ supported: false, missing: [{ feature: 'webassembly' }] });
      vi.stubGlobal('Worker', undefined);
      expect((await probe()).missing.map((m) => m.feature)).toEqual(['webassembly', 'web-worker']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reads the pin by its own name', () => {
    vi.stubEnv('VITE_GHOSTPAY_RAILGUN_RUNTIME_SHA256', 'ab'.repeat(32));
    expect(depsOf(side()).host.runtimePin).toBe('ab'.repeat(32));
  });

  it('asks the local chain only at the own origin, and refuses another chain', async () => {
    const urls: string[] = [];
    let chain = '0x7a69';
    vi.stubGlobal('fetch', (url: string, init: { readonly body: string }) => {
      urls.push(url);
      const { id, method } = JSON.parse(init.body) as { readonly id: number; readonly method: string };
      return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'eth_chainId' ? chain : '0x10' }), { headers: { 'content-type': 'application/json' } }));
    });
    try {
      expect(await depsOf(side()).runtime.localRpc('/rpc').request('eth_blockNumber', [])).toBe('0x10');
      expect(new Set(urls)).toEqual(new Set([`${window.location.origin}/rpc`]));
      chain = '0x1';
      const other = depsOf(side()).runtime.localRpc('/rpc');
      await expect(other.request('eth_blockNumber', [])).rejects.toMatchObject({ code: 'CHAIN_MISMATCH' });
      // A failed start is not kept.
      chain = '0x7a69';
      expect(await other.request('eth_blockNumber', [])).toBe('0x10');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('T13: uses only the Sepolia RPC of the settings', async () => {
    const asked: number[] = [];
    const rpc = { request: () => Promise.resolve('0x') };
    const d = depsOf(side({ getRpc: ((id: number) => { asked.push(id); return Promise.resolve(rpc); }) as unknown as AppState['getRpc'] }));
    expect(await d.sepoliaRpc()).toBe(rpc);
    expect(asked).toEqual([11155111]);
  });

  it('OD-18: a lost payment record cannot be accepted', () => {
    expect(depsOf(side()).policy).toEqual({ allowAcceptedJournalLoss: false });
  });

  it('asks the disclosure gate and the wallets of the current render', async () => {
    const s = side({}, { discoverWallets: () => Promise.resolve([]) });
    const d = depsOf(s);
    expect(await d.wallet.discover()).toEqual([]);
    await expect(d.wallet.disclosure({} as never)).rejects.toThrow('nobody looked');
  });
});

describe('the clock of the RAILGUN flow', () => {
  it('counts whole seconds, waits also longer than a browser timer can, and hears the page', () => {
    vi.useFakeTimers();
    const { clock } = depsOf(side({}, { nowMs: () => 1_999 }));
    expect(clock.now()).toBe(1);
    expect(clock.visible()).toBe(true);
    const run = vi.fn();
    clock.after(3_000_000_000, run); // a timer of the browser would run this at once
    vi.advanceTimersByTime(2_999_999_999);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);
    const cancel = clock.after(3_000_000_000, run);
    vi.advanceTimersByTime(2_500_000_000);
    cancel();
    vi.advanceTimersByTime(3_000_000_000);
    expect(run).toHaveBeenCalledTimes(1);
    const off = clock.onVisibility(run);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(run).toHaveBeenCalledTimes(2);
    off();
    document.dispatchEvent(new Event('visibilitychange'));
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe('useRailgun', () => {
  const s = side();
  const wrapper = ({ children }: { readonly children: ReactNode }): ReactNode =>
    createElement(AppContext.Provider, { value: s.app }, createElement(ServicesContext.Provider, { value: s.services }, children));

  it('makes one controller for one mount and ends it', async () => {
    const { result, rerender, unmount } = renderHook(useRailgun, { wrapper });
    expect(result.current).toBeNull();
    await act(async () => { await Promise.resolve(); });
    const first = result.current;
    expect(first).toMatchObject({ id: 1 });
    rerender();
    expect(result.current).toBe(first);
    unmount();
    await act(async () => { await Promise.resolve(); });
    expect(log).toEqual(['make 1', 'end 1', 'ended 1']);
  });

  it('waits until the earlier controller has ended, also in StrictMode', async () => {
    let done = (): void => undefined;
    slowDispose = new Promise((r) => { done = r; });
    const one = renderHook(useRailgun, { wrapper });
    await act(async () => { await Promise.resolve(); });
    one.unmount();
    const two = renderHook(useRailgun, { wrapper: ({ children }: { readonly children: ReactNode }) => createElement(StrictMode, null, createElement(wrapper, null, children)) });
    await act(async () => { await Promise.resolve(); });
    expect(two.result.current).toBeNull();
    expect(log).toEqual(['make 1', 'end 1']);
    await act(async () => { done(); await new Promise((r) => { setTimeout(r, 0); }); });
    expect(two.result.current).toMatchObject({ id: 2 });
    expect(log).toEqual(['make 1', 'end 1', 'ended 1', 'make 2']);
  });
});
