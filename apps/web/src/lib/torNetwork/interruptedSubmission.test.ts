// @vitest-environment jsdom
// W4 / B4.2: the payer's duplicate-submission guard under the interruptions a slow, rate-limited or restarting Tor
// Browser produces: the RPC check after a broadcast times out or is rate limited, a double click while that check is
// slow, a reload mid-verification, a reload while the wallet prompt is open, and a session that expires mid-flight.
// These run the REAL RPC client (cancel, Retry-After and no-resend policy included) and the real attempt journal; only
// the wallet and the transport are fakes. Nothing here edits the journal or the wallet code: it tests them as shipped.
//
// jsdom and Node: NOT Tor Browser evidence. The last test records a gap the guard cannot close from inside the page.
import { ChainAdapterError, RpcHttpError, createClient, findChain, type RpcClient, type RpcTransport } from '@ghostpay/chain-adapters';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockWallet } from '../../test/mockWallet';
import { createTestLocks, installTestLocks, type TestLockManager } from '../../test/locks';
import { ATTEMPT_JOURNAL_LOCK, readAttempts, type AttemptStorage } from '../duplicateAttemptJournal';
import { userMessage } from '../errors';
import { PostBroadcastError, submitTx, type Runtime } from '../payExec';
import { connectWallet, type TxRequest, type WalletAttemptOptions, type WalletInfo, type WalletSession } from '../wallet';

const chain = findChain(84532);
if (chain === undefined) throw new Error('Base Sepolia is a known chain');
const CHAIN_HEX = '0x14a34';
const HASH = `0x${'9'.repeat(64)}`; // what MockWallet returns
const tx: TxRequest = { to: `0x${'1'.repeat(40)}`, data: '0xABCD', value: 5n };
const URL = 'https://rpc.example.test/v1/PROJECTKEY';
const scope = `0x${'a'.repeat(64)}`;
const attemptFor = (storage: AttemptStorage, lockManager: TestLockManager, s = scope): WalletAttemptOptions => ({ kind: 'payment', scope: s, storage, lockManager });

type Fault = 'timeout' | 'network drop' | 'rate limit, long Retry-After' | 'HTTP 503' | 'proxy error page';
const FAULTS: readonly Fault[] = ['timeout', 'network drop', 'rate limit, long Retry-After', 'HTTP 503', 'proxy error page'];
const WHY: Readonly<Record<Fault, RegExp>> = {
  timeout: /could not be verified: the RPC did not answer in time\./,
  'network drop': /could not be verified: the RPC could not be reached\./,
  'rate limit, long Retry-After': /could not be verified: the RPC is limiting requests\./,
  'HTTP 503': /could not be verified: the RPC answered with an error\./,
  'proxy error page': /could not be verified: the RPC did not answer with a usable response\./,
};

/** A node that answers the connect check, then fails every later request the way `fault` says. */
function node(): { transport: RpcTransport; break: (f: Fault | 'hang') => void; requests: () => string[] } {
  const seen: string[] = [];
  let fault: Fault | 'hang' | undefined;
  return {
    requests: () => seen,
    break: (f) => { fault = f; },
    transport: {
      send: (_u, body) => {
        const m = (JSON.parse(body) as { method: string; id: number }).method;
        seen.push(m);
        if (fault === undefined) return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: (JSON.parse(body) as { id: number }).id, result: CHAIN_HEX }));
        switch (fault) {
          case 'timeout': return Promise.reject(new ChainAdapterError('RPC_FAILURE', 'transport error or timeout', { failure: { kind: 'timeout', attempts: 1, outcomeUnknown: false } }));
          case 'network drop': return Promise.reject(new TypeError('Failed to fetch'));
          case 'rate limit, long Retry-After': return Promise.reject(new RpcHttpError(429, 600_000));
          case 'HTTP 503': return Promise.reject(new RpcHttpError(503));
          case 'proxy error page': return Promise.resolve('<html>proxy error</html>');
          case 'hang': return new Promise(() => undefined);
        }
      },
    },
  };
}

const runtime = (rpc: RpcClient): Runtime => ({ rpc, nowSeconds: () => 1_800_000_000, sleep: () => Promise.resolve() });
const info = (provider: WalletInfo['provider']): WalletInfo => ({ id: 'mock', name: 'Mock', kind: 'injected', provider });
const noStatus = (): void => undefined;
const sendsOf = (w: MockWallet): number => w.calls.filter((c) => c.method === 'eth_sendTransaction').length;

/** One profile: a backing Map that survives "reloads"; each call makes fresh facades and a fresh lock manager. */
function profile(): { page: () => { storage: AttemptStorage; locks: TestLockManager }; raw: () => string | undefined } {
  const backing = new Map<string, string>();
  return {
    page: () => ({ storage: { getItem: (k) => backing.get(k) ?? null, setItem: (k, v) => { backing.set(k, v); } }, locks: createTestLocks() }),
    raw: () => backing.get('ghostpay.wallet-attempts.v1'),
  };
}

beforeEach(() => { window.localStorage.clear(); window.sessionStorage.clear(); installTestLocks(); });
afterEach(() => { vi.restoreAllMocks(); });

async function connected(wallet: MockWallet): Promise<WalletSession> {
  return connectWallet(info(wallet), 84532);
}
async function client(n: ReturnType<typeof node>): Promise<RpcClient> {
  return createClient(chain as NonNullable<typeof chain>, URL, { transport: n.transport, sleep: () => Promise.resolve(), random: () => 0, chainRecheckMs: 0 });
}

describe('the RPC check after a broadcast fails: the hash is kept and the payment is never offered again', () => {
  it.each(FAULTS)('after %s', async (fault) => {
    const p = profile();
    const wallet = new MockWallet();
    const session = await connected(wallet);
    const n = node();
    const rpc = await client(n);
    n.break(fault);

    const first = p.page();
    const err: unknown = await submitTx(session, tx, runtime(rpc), noStatus, undefined, undefined, attemptFor(first.storage, first.locks)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PostBroadcastError);
    expect((err as PostBroadcastError).hash).toBe(HASH);
    expect(sendsOf(wallet)).toBe(1);
    expect(readAttempts(first.storage).map((r) => [r.status, r.hash])).toEqual([['submitted', HASH]]);
    // The words tell the person not to repeat the payment and never echo the endpoint.
    const text = userMessage(err);
    expect(text).toMatch(/do not send again/i);
    expect(text).not.toMatch(/PROJECTKEY|rpc\.example\.test/);
    // ... and say why the check failed, in words that match what happened, instead of one generic line.
    expect(text).toMatch(WHY[fault]);
    expect(text).not.toMatch(/the RPC check failed/);

    // Tor Browser reload: new page, new lock manager, same profile storage. The guard still refuses.
    const reloaded = p.page();
    const again: unknown = await submitTx(session, tx, runtime(rpc), noStatus, undefined, undefined, attemptFor(reloaded.storage, reloaded.locks)).catch((e: unknown) => e);
    expect(again).toBeInstanceOf(Error);
    expect(userMessage(again)).toMatch(/previous wallet attempt/i);
    expect(sendsOf(wallet)).toBe(1);
  });
});

describe('a double click while verification is slow', () => {
  it('reaches the wallet once; the second click is refused before any wallet request', async () => {
    const p = profile();
    const wallet = new MockWallet();
    const session = await connected(wallet);
    const n = node();
    const rpc = await client(n);
    n.break('hang'); // the check after the broadcast never answers, as on a stalled circuit
    const page = p.page();
    const first = submitTx(session, tx, runtime(rpc), noStatus, undefined, undefined, attemptFor(page.storage, page.locks));
    first.catch(() => undefined);
    await vi.waitFor(() => { expect(sendsOf(wallet)).toBe(1); });
    const second: unknown = await submitTx(session, tx, runtime(rpc), noStatus, undefined, undefined, attemptFor(page.storage, page.locks)).catch((e: unknown) => e);
    expect(userMessage(second)).toMatch(/previous wallet attempt/i);
    expect(sendsOf(wallet)).toBe(1);
    // Mid-verification the hash is already durable, so a reload now loses nothing.
    await vi.waitFor(() => { expect(readAttempts(page.storage).map((r) => r.hash)).toEqual([HASH]); });
  });

  it('a reload during that wait still refuses the payment and shows the recorded hash', async () => {
    const p = profile();
    const wallet = new MockWallet();
    const session = await connected(wallet);
    const n = node();
    const rpc = await client(n);
    n.break('hang');
    const before = p.page();
    submitTx(session, tx, runtime(rpc), noStatus, undefined, undefined, attemptFor(before.storage, before.locks)).catch(() => undefined);
    await vi.waitFor(() => { expect(sendsOf(wallet)).toBe(1); });
    // The old page is gone (its pending promise is abandoned); a new page opens the same profile.
    const after = p.page();
    const err: unknown = await submitTx(session, tx, runtime(rpc), noStatus, undefined, undefined, attemptFor(after.storage, after.locks)).catch((e: unknown) => e);
    expect(userMessage(err)).toMatch(/previous wallet attempt/i);
    expect(sendsOf(wallet)).toBe(1);
    expect(readAttempts(after.storage)).toMatchObject([{ status: 'submitted', hash: HASH }]);
  });
});

describe('a reload while the wallet prompt is open', () => {
  it('leaves an unknown attempt that blocks a second prompt for the same invoice', async () => {
    const p = profile();
    const base = new MockWallet();
    let prompts = 0;
    const provider: WalletInfo['provider'] = { request: (args) => {
      if (args.method !== 'eth_sendTransaction') return base.request(args);
      prompts++;
      return new Promise(() => undefined); // the person has not answered; then the page reloads
    } };
    const session = await connected(base);
    const n = node();
    const rpc = await client(n);
    const old = p.page();
    submitTx({ ...session, wallet: { ...session.wallet, provider } }, tx, runtime(rpc), noStatus, undefined, undefined, attemptFor(old.storage, old.locks)).catch(() => undefined);
    await vi.waitFor(() => { expect(prompts).toBe(1); });
    const fresh = p.page();
    expect(readAttempts(fresh.storage)).toMatchObject([{ status: 'unknown' }]);
    const err: unknown = await submitTx({ ...session, wallet: { ...session.wallet, provider } }, tx, runtime(rpc), noStatus, undefined, undefined, attemptFor(fresh.storage, fresh.locks)).catch((e: unknown) => e);
    expect(userMessage(err)).toMatch(/previous wallet attempt/i);
    expect(prompts).toBe(1);
  });
});

describe('the application session ends while the wallet prompt is open', () => {
  it('still records the hash the wallet returns and refuses a repeat', async () => {
    const p = profile();
    const wallet = new MockWallet();
    const session = await connected(wallet);
    const n = node();
    const rpc = await client(n);
    let current = true;
    const page = p.page();
    const sending = submitTx(session, tx, runtime(rpc), noStatus, () => { if (!current) throw new Error('session ended'); }, undefined, attemptFor(page.storage, page.locks));
    sending.catch(() => undefined);
    await vi.waitFor(() => { expect(sendsOf(wallet)).toBe(1); });
    current = false; // the idle lock fires while the wallet prompt is still open
    await sending.catch(() => undefined);
    expect(readAttempts(page.storage).map((r) => r.hash)).toEqual([HASH]);
    const again: unknown = await submitTx(session, tx, runtime(rpc), noStatus, undefined, undefined, attemptFor(page.storage, page.locks)).catch((e: unknown) => e);
    expect(userMessage(again)).toMatch(/previous wallet attempt/i);
    expect(sendsOf(wallet)).toBe(1);
  });
});

describe('KNOWN GAP (documented, not fixed here): the guard lives in browser storage', () => {
  it('a profile that lost its storage (Tor Browser restart, New Identity, private window closed) cannot refuse the repeat', async () => {
    const wallet = new MockWallet();
    const session = await connected(wallet);
    const n = node();
    const rpc = await client(n);
    const oldProfile = profile().page();
    await submitTx(session, tx, { ...runtime(rpc), rpc: undefined }, noStatus, undefined, undefined, attemptFor(oldProfile.storage, oldProfile.locks)).catch(() => undefined);
    expect(sendsOf(wallet)).toBe(1);
    // Same invoice, empty storage: nothing in the page can know about the first payment.
    const wiped = profile().page();
    await submitTx(session, tx, { ...runtime(rpc), rpc: undefined }, noStatus, undefined, undefined, attemptFor(wiped.storage, wiped.locks)).catch(() => undefined);
    expect(sendsOf(wallet)).toBe(2);
    // The mitigation is outside this module: an encrypted journal backup that is restored before paying (W2), and the
    // wallet's own pending-transaction view. See docs/qualification/tor/NETWORK_RELIABILITY.md, section "Owner decisions".
  });
});

// Keep the lock name referenced so a rename in the journal module breaks this file loudly.
void ATTEMPT_JOURNAL_LOCK;
