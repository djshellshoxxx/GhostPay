// @vitest-environment jsdom
import { eip712DomainSeparator, erc20Abi, erc20MetadataAbi, erc2612PermitAbi, type RpcClient } from '@ghostpay/chain-adapters';
import { deriveStealthPayment } from '@ghostpay/core-crypto';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { encodeAbiParameters, encodeFunctionResult, keccak256 } from 'viem/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryKeyVaultStore, setKeyVaultStoreForTests } from '../lib/keyVault';
import type { ScanMatch } from '../lib/scanClient';
import { clearSession, generateSession } from '../lib/session';
import { ServicesContext, type Services } from '../lib/services';
import { DEFAULT_SETTINGS } from '../lib/settings';
import { OP_STACK_GAS_PRICE_ORACLE } from '../lib/sweep';
import { SWEEP_JOURNAL_KEY, SWEEP_JOURNAL_LOCK } from '../lib/sweepAttemptJournal';
import { AppContext, getSweepAttempt, isSweepJournalBroken, refreshSweepAttemptsForTests, resetSweepAttemptsForTests, type AppState } from '../state';
import { FAKE_FEE_RECIPIENT } from '../test/fakeManifest';
import { installTestLocks, removeTestLocks } from '../test/locks';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { makeServices } from '../test/render';
import { Sweep } from './Sweep';

/*
 * FABLE-P1 view integration tests against the real sweep.ts and state.tsx modules (no mocked sweepLib):
 * - post-admission review change during the awaited lock hook abandons the committed lock, zero sends;
 * - Check status with an unreachable store (no Web Locks) shows sweep.note.checkNotRecorded without claiming
 *   "nothing was sent" and without latching journalBroken or offering discard.
 */

const CHAIN = 84532;
const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as const;
const DEST = '0x6666666666666666666666666666666666666666';
const OTHER_DEST = '0x7777777777777777777777777777777777777777';
const NO_FEE = encodeAbiParameters([{ type: 'uint256' }], [0n]);

beforeEach(async () => {
  installTestLocks();
  await refreshSweepAttemptsForTests(true);
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  resetSweepAttemptsForTests();
  await refreshSweepAttemptsForTests();
  setKeyVaultStoreForTests(new MemoryKeyVaultStore());
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  clearSession();
  setKeyVaultStoreForTests(undefined);
  installTestLocks();
});

function mountRealSweep(opts: { readonly receiptOk?: () => boolean; readonly receiptReverted?: () => boolean; readonly fetchFn?: Services['fetchFn'] } = {}) {
  const pub = generateSession();
  const derived = deriveStealthPayment(pub.metaAddress);
  const owner = derived.stealthAddress;
  const raws: `0x${string}`[] = [];
  const transactionLookups: unknown[] = [];
  const block = { number: '0x64', hash: `0x${'f1'.repeat(32)}` };
  const inner: RpcClient = {
    chainId: CHAIN,
    request: (method: string, params: readonly unknown[] = []): Promise<unknown> => {
      switch (method) {
        case 'eth_gasPrice': return Promise.resolve('0x3b9aca00');
        case 'eth_getTransactionCount': return Promise.resolve('0x0');
        case 'eth_getBalance': return Promise.resolve(`0x${(10n ** 17n).toString(16)}`);
        case 'eth_estimateGas': return Promise.resolve('0xc350');
        case 'eth_sendRawTransaction': {
          const raw = params[0] as `0x${string}`;
          raws.push(raw);
          return Promise.resolve(keccak256(raw));
        }
        case 'eth_getBlockByNumber': return Promise.resolve(params[0] === block.number ? block : null);
        case 'eth_getTransactionByHash':
          transactionLookups.push(params[0]);
          return Promise.resolve(null);
        case 'eth_getTransactionReceipt': {
          const last = raws.at(-1);
          if (opts.receiptOk?.() === true && last !== undefined && keccak256(last) === params[0]) {
            return Promise.resolve({ transactionHash: params[0], status: opts.receiptReverted?.() === true ? '0x0' : '0x1', blockNumber: block.number, blockHash: block.hash });
          }
          return Promise.resolve(null);
        }
        case 'eth_call': {
          const call = params[0] as { to?: string; data?: string };
          const to = call.to?.toLowerCase();
          const data = call.data ?? '';
          if (to === OP_STACK_GAS_PRICE_ORACLE.toLowerCase()) return Promise.resolve(NO_FEE);
          if (to === TOKEN.toLowerCase()) {
            if (data.startsWith('0x70a08231')) return Promise.resolve(encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 5_000_000n }));
            if (data.startsWith('0xa9059cbb')) return Promise.resolve(encodeFunctionResult({ abi: erc20Abi, functionName: 'transfer', result: true }));
            if (data.startsWith('0x06fdde03')) return Promise.resolve(encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' }));
            if (data.startsWith('0x7ecebe00')) return Promise.resolve(encodeFunctionResult({ abi: erc2612PermitAbi, functionName: 'nonces', result: 0n }));
            return Promise.resolve(eip712DomainSeparator({ name: 'USDC', version: '2', chainId: CHAIN, verifyingContract: TOKEN }));
          }
          return Promise.resolve('0x');
        }
        default: return Promise.reject(new Error(`unexpected RPC ${method}`));
      }
    },
    blockNumber: () => Promise.resolve(0n),
    getBlock: () => Promise.resolve(null),
    getLogs: () => Promise.resolve([]),
  };
  const rpc = withManifestChain(inner);
  const match: ScanMatch = {
    chainId: CHAIN,
    stealthAddress: owner,
    viaRouter: true,
    tagMatches: true,
    receipt: 'verified',
    announcement: {
      id: '1:0',
      schemeId: 1n,
      stealthAddress: owner,
      caller: '0x3333333333333333333333333333333333333333',
      ephemeralPublicKey: `0x${Array.from(derived.ephemeralPublicKey, (b) => b.toString(16).padStart(2, '0')).join('')}`,
      metadata: `0x${Array.from(derived.viewTag, (b) => b.toString(16).padStart(2, '0')).join('')}`,
      blockNumber: 1n,
      blockHash: `0x${'2'.repeat(64)}`,
      transactionHash: `0x${'1'.repeat(64)}`,
      logIndex: 0,
    },
    metadata: { kind: 'erc20', token: TOKEN, netAmount: 5_000_000n, viewTag: derived.viewTag[0]! },
  };
  const app: AppState = {
    view: 'sweep',
    setView: () => undefined,
    settings: { ...DEFAULT_SETTINGS, relayerUrl: 'https://relay.test', rpcUrls: { [String(CHAIN)]: 'https://rpc.test/' } },
    updateSettings: () => true,
    session: pub,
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
    nowMs: () => 1_800_000_000_000,
    ...(opts.fetchFn === undefined ? {} : { fetchFn: opts.fetchFn }),
  });
  render(
    <ServicesContext.Provider value={services}>
      <AppContext.Provider value={app}>
        <Sweep />
      </AppContext.Provider>
    </ServicesContext.Provider>,
  );
  return { owner, raws, transactionLookups };
}

async function holdSweepLock(): Promise<{
  readonly nextWaiter: Promise<void>;
  readonly release: () => void;
  readonly done: Promise<void>;
  readonly grants: () => number;
}> {
  let entered!: () => void;
  const ready = new Promise<void>((r) => { entered = r; });
  let release!: () => void;
  const base = navigator.locks;
  let waiterArrived!: () => void;
  const nextWaiter = new Promise<void>((r) => { waiterArrived = r; });
  let grants = 0;
  let holding = false;
  const done: Promise<void> = base.request(SWEEP_JOURNAL_LOCK, () => new Promise<void>((r) => { holding = true; release = r; entered(); })).then(() => undefined);
  await ready;
  const wrapped = {
    request: (name: string, ...args: unknown[]) => {
      if (name === SWEEP_JOURNAL_LOCK) {
        grants += 1;
        if (holding) waiterArrived();
      }
      return (base.request as (...a: unknown[]) => Promise<unknown>)(name, ...args);
    },
    query: () => base.query(),
  };
  Object.defineProperty(navigator, 'locks', { configurable: true, value: wrapped });
  return {
    nextWaiter,
    release: () => { holding = false; release(); },
    done,
    grants: () => grants,
  };
}

describe('Sweep view FABLE-P1 integration (real sweep.ts + state.tsx)', () => {
  it('post-admission review change during the awaited lock hook abandons the committed lock with zero broadcasts', async () => {
    const user = userEvent.setup();
    const { owner, raws } = mountRealSweep();
    await user.click(await screen.findByRole('button', { name: 'Read balance from the Settings RPC' }));
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    const destInput = screen.getByLabelText('Destination address (your own wallet)');
    fireEvent.change(destInput, { target: { value: DEST } });

    // Hold the sweep Web Lock so beginSweepAttempt queues after onBeforeHandoff's pre-commit review check; then edit
    // the destination so begin commits and the post-admission assertCurrent() triggers onHandoffAbandoned.
    const lock = await holdSweepLock();
    await user.click(screen.getByRole('button', { name: 'Review direct sweep' }));
    await screen.findByRole('region', { name: 'Review direct sweep' });
    await user.click(screen.getByRole('button', { name: 'Sign and broadcast directly' }));
    await lock.nextWaiter;
    fireEvent.change(destInput, { target: { value: OTHER_DEST } });
    lock.release();
    await lock.done;

    expect((await screen.findByRole('alert')).textContent).toMatch(/changed while signing/i);
    await waitFor(() => { expect(getSweepAttempt(CHAIN, owner)).toBeUndefined(); });
    // At least two lock grants after our hold: one to commit the lock in begin, one to release it in abandon.
    expect(lock.grants()).toBeGreaterThanOrEqual(2);
    expect(raws).toHaveLength(0);
    expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '[]')).toEqual([]);
    expect(isSweepJournalBroken()).toBe(false);
  });

  it('post-admission review change during relayed lock wait abandons the committed lock with zero relayer submits', async () => {
    const user = userEvent.setup();
    const posted: string[] = [];
    const fetchFn: Services['fetchFn'] = (url) => {
      posted.push(url);
      if (url.endsWith('/v1/quote')) {
        return Promise.resolve(new Response(JSON.stringify({ fee: '25000', feeTo: FAKE_FEE_RECIPIENT, expiresAt: 1_800_000_120, quoteToken: 'tok' })));
      }
      return Promise.resolve(new Response(JSON.stringify({ txHash: `0x${'ab'.repeat(32)}` })));
    };
    const { owner } = mountRealSweep({ fetchFn });
    await user.click(await screen.findByRole('button', { name: 'Read balance from the Settings RPC' }));
    await screen.findByText('5 USDC');
    const destInput = screen.getByLabelText('Destination address (your own wallet)');
    fireEvent.change(destInput, { target: { value: DEST } });
    await user.click(screen.getByRole('button', { name: 'Get relayer quote' }));
    await screen.findByText(/Relayer fee:/);

    const lock = await holdSweepLock();
    await user.click(screen.getByRole('button', { name: 'Sign and submit to relayer' }));
    await lock.nextWaiter;
    fireEvent.change(destInput, { target: { value: OTHER_DEST } });
    lock.release();
    await lock.done;

    expect((await screen.findByRole('alert')).textContent).toMatch(/changed while signing/i);
    await waitFor(() => { expect(getSweepAttempt(CHAIN, owner)).toBeUndefined(); });
    expect(lock.grants()).toBeGreaterThanOrEqual(2);
    expect(posted).toEqual(['https://relay.test/v1/quote']);
    expect(isSweepJournalBroken()).toBe(false);
  });

  it.each([
    ['direct', 'Sign and broadcast directly', 'missing'],
    ['direct', 'Sign and broadcast directly', 'reverted'],
    ['relay', 'Sign and submit to relayer', 'included'],
  ] as const)('HD-3: blocks %s signing after an orphaned inclusion cannot be recorded, then retries with fresh evidence (%s, %s)', async (mode, sign, retry) => {
    const user = userEvent.setup();
    let mined = false;
    let reverted = false;
    const receiptOk = vi.fn(() => mined);
    const posted: string[] = [];
    const { owner, raws, transactionLookups } = mountRealSweep({ receiptOk, receiptReverted: () => reverted, fetchFn: (url) => {
      posted.push(url);
      return Promise.resolve(new Response(JSON.stringify({ fee: '25000', feeTo: FAKE_FEE_RECIPIENT, expiresAt: 1_800_000_120, quoteToken: 'tok' })));
    } });
    const button = (name: string): HTMLButtonElement => screen.getByRole('button', { name });
    const warning = /status was checked, but the result could not be recorded/i;
    await user.click(await screen.findByRole('button', { name: 'Read balance from the Settings RPC' }));
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    fireEvent.change(screen.getByLabelText('Destination address (your own wallet)'), { target: { value: DEST } });
    await user.click(button('Review direct sweep'));
    await screen.findByRole('region', { name: 'Review direct sweep' });
    await user.click(button('Sign and broadcast directly'));
    await screen.findByText('Submitted');
    expect(raws).toHaveLength(1);
    const hash = keccak256(raws[0]!);
    mined = true;
    await user.click(button('Check status'));
    await screen.findByText('Included on chain');
    const included = { chainId: CHAIN, owner, nonce: 0, expectedHash: hash, status: 'included' };
    expect(getSweepAttempt(CHAIN, owner)).toEqual(included);

    // Arm a fresh review or quote first so an absent prerequisite cannot explain a disabled button.
    if (mode === 'direct') {
      await user.click(button('Review direct sweep'));
      await screen.findByRole('region', { name: 'Review direct sweep' });
    } else {
      await user.click(screen.getByLabelText(/Through the relayer/));
      await user.click(button('Get relayer quote'));
      await screen.findByText(/Relayer fee:/);
    }
    expect(button(sign).disabled).toBe(false);
    reverted = retry === 'reverted';
    mined = reverted;
    removeTestLocks();
    await user.click(button('Check status'));
    const note = await screen.findByText(warning);
    expect(note.textContent).not.toMatch(/nothing was sent/i);
    expect(transactionLookups).toEqual(reverted ? [] : [hash]);
    expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '[]')).toEqual([included]);
    expect(isSweepJournalBroken()).toBe(false);
    expect(screen.getByText(hash)).toBeTruthy();
    expect.soft(screen.queryByText('Included on chain'), 'orphaned success').toBeNull();
    expect.soft(button(sign).disabled, sign).toBe(true);
    if (mode === 'direct') expect.soft(button('Review direct sweep').disabled, 'fresh direct review').toBe(true);
    expect(screen.queryByRole('button', { name: /Review replacement|Sign a replacement/ })).toBeNull();

    installTestLocks();
    reverted = false;
    mined = retry !== 'missing';
    receiptOk.mockClear();
    await user.click(button('Check status'));
    await waitFor(() => {
      expect(receiptOk).toHaveBeenCalled();
      expect(button('Check status').disabled).toBe(false);
      expect(screen.queryByText(warning)).toBeNull();
    });
    if (retry === 'missing') {
      expect(screen.getByText('Outcome unknown')).toBeTruthy();
      expect(getSweepAttempt(CHAIN, owner)).toEqual({ ...included, status: 'unknown-after-handoff' });
      expect(button('Review direct sweep').disabled).toBe(true);
      expect(button('Review replacement').disabled).toBe(false);
    } else {
      expect(screen.getByText('Included on chain')).toBeTruthy();
      expect(getSweepAttempt(CHAIN, owner)).toEqual(included);
      await user.click(screen.getByLabelText(/Directly/));
      expect(button('Review direct sweep').disabled).toBe(false);
    }
    expect(isSweepJournalBroken()).toBe(false);
    expect(screen.getByText(hash)).toBeTruthy();
    expect(raws).toHaveLength(1);
    expect(posted).toEqual(mode === 'relay' ? ['https://relay.test/v1/quote'] : []);
  });

  it('describes an unsaved recheck of an unchanged inclusion without promising a signing lock', async () => {
    const user = userEvent.setup();
    let mined = false;
    const { owner, raws } = mountRealSweep({ receiptOk: () => mined });
    const button = (name: string): HTMLButtonElement => screen.getByRole('button', { name });
    await user.click(await screen.findByRole('button', { name: 'Read balance from the Settings RPC' }));
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    fireEvent.change(screen.getByLabelText('Destination address (your own wallet)'), { target: { value: DEST } });
    await user.click(button('Review direct sweep'));
    await screen.findByRole('region', { name: 'Review direct sweep' });
    await user.click(button('Sign and broadcast directly'));
    await screen.findByText('Submitted');
    mined = true;
    await user.click(button('Check status'));
    await screen.findByText('Included on chain');
    const included = getSweepAttempt(CHAIN, owner);
    expect(included?.status).toBe('included');

    removeTestLocks();
    await user.click(button('Check status'));
    const note = await screen.findByText(/status was checked, but the result could not be recorded/i);
    expect(button('Review direct sweep').disabled).toBe(false);
    expect(getSweepAttempt(CHAIN, owner)).toEqual(included);
    expect(raws).toHaveLength(1);
    expect(note.textContent).not.toMatch(/nothing was sent|signing stays disarmed/i);
    expect(note.textContent).toMatch(/check the status again before signing/i);
  });

  it('Check status when Web Locks are unavailable shows checkNotRecorded without claiming nothing was sent or latching broken (R2)', async () => {
    const user = userEvent.setup();
    let mined = false;
    mountRealSweep({ receiptOk: () => mined });
    await user.click(await screen.findByRole('button', { name: 'Read balance from the Settings RPC' }));
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    fireEvent.change(screen.getByLabelText('Destination address (your own wallet)'), { target: { value: DEST } });
    await user.click(screen.getByRole('button', { name: 'Review direct sweep' }));
    await screen.findByRole('region', { name: 'Review direct sweep' });
    await user.click(screen.getByRole('button', { name: 'Sign and broadcast directly' }));
    expect((await screen.findAllByText('Submitted')).length).toBeGreaterThan(0);

    mined = true;
    removeTestLocks();
    await user.click(screen.getByRole('button', { name: 'Check status' }));
    const note = await screen.findByText(/status was checked, but the result could not be recorded/i);
    expect(note.textContent).not.toMatch(/nothing was sent/i);
    expect(isSweepJournalBroken()).toBe(false);
    expect(screen.queryByText(/Signing disabled until the sweep record is reviewed/i)).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' }).disabled).toBe(true);
  });
});
