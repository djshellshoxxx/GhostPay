import { displayMessage } from '../../lib/errors';
import { base58 } from '@scure/base';
import { SolanaStealthError, type SolanaRpc } from '@ghostpay/solana-stealth';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEST, FUNDED_SLOT, SEED_A, SIG, mockChain, walletA } from './fixtures.testutil';
import { DEVNET_GENESIS, MAINNET_GENESIS, TESTNET_GENESIS, solNetwork } from './network';
import { checkNetwork, createRpc, getBalance, sendTransaction, solErrorMessage, SolViewError } from './rpc';
import { MAX_SCAN_PAGES, scanForPayments, wipeFound } from './scan';
import { formatSol, NEW_ACCOUNT_MIN_LAMPORTS, reviewSweep, signSweep, SWEEP_FEE_LAMPORTS } from './sweep';
import { randomSeedHex, walletFromSeedHex, wipeWallet } from './wallet';

function reply(result: unknown): SolanaRpc {
  return { request: () => Promise.resolve(result) };
}

/** Change a single public node response while retaining the real parser and cryptography. */
function changeResponse(chain: ReturnType<typeof mockChain>, method: string, change: (result: unknown) => unknown): SolanaRpc {
  return createRpc('http://127.0.0.1:8899', async (url, init) => {
    const response = await chain.fetchFn(url, init);
    const body = JSON.parse(init.body as string) as { method: string };
    if (body.method !== method) return response;
    const envelope = await response.json() as { result: unknown };
    return new Response(JSON.stringify({ ...envelope, result: change(envelope.result) }));
  });
}

describe('Solana node and key boundaries', () => {
  it.each([DEVNET_GENESIS, TESTNET_GENESIS, MAINNET_GENESIS])('refuses a public cluster posing as localnet (%s)', async (genesis) => {
    await expect(checkNetwork(reply(genesis), solNetwork('localnet'))).rejects.toBeInstanceOf(SolViewError);
  });

  it('pins testnet and devnet independently and refuses malformed genesis responses', async () => {
    await expect(checkNetwork(reply(DEVNET_GENESIS), solNetwork('devnet'))).resolves.toBeUndefined();
    await expect(checkNetwork(reply(TESTNET_GENESIS), solNetwork('testnet'))).resolves.toBeUndefined();
    await expect(checkNetwork(reply(TESTNET_GENESIS), solNetwork('devnet'))).rejects.toThrow(/not on the network/);
    await expect(checkNetwork(reply({ genesis: DEVNET_GENESIS }), solNetwork('devnet'))).rejects.toThrow(/unexpected answer/);
  });

  it.each([null, { value: -1 }, { value: Number.MAX_SAFE_INTEGER + 1 }, { value: 1.5 }, {}])('rejects malformed balances %#', async (value) => {
    await expect(getBalance(reply(value), DEST)).rejects.toThrow();
  });

  it.each(['', null, { signature: 'fake' }])('does not treat malformed send acknowledgements as acceptance %#', async (value) => {
    await expect(sendTransaction(reply(value), 'AA==')).rejects.toThrow(/unexpected answer/);
  });

  it('redacts arbitrary errors while preserving explicit safe and cancellation messages', () => {
    expect(solErrorMessage(new Error(SEED_A))).toBe('Something went wrong. Nothing was sent.');
    expect(solErrorMessage(new SolanaStealthError('ABORTED'))).toBe('Cancelled.');
    expect(solErrorMessage(new SolViewError('Safe message'))).toBe('Safe message');
  });

  it('preserves the library diagnostic when a derived-key failure has no UI-specific translation', () => {
    const error = new SolanaStealthError('DERIVED_KEY_INVALID');
    expect(solErrorMessage(error)).toBe('derived key or tweak is invalid');
    expect(solErrorMessage(error)).not.toContain(SEED_A);
  });

  it('displays whole SOL and the smallest lamport without rounding away value in a review', () => {
    expect(formatSol(1_000_000_000n)).toBe('1 SOL');
    expect(formatSol(1n)).toBe('0.000000001 SOL');
    expect(formatSol(1_000_000_001n)).toBe('1.000000001 SOL');
  });

  it('disallows disabled-network import and wipes wallet secrets on lock', () => {
    expect(() => walletFromSeedHex(SEED_A, solNetwork('mainnet'))).toThrow(/disabled/);
    const wallet = walletFromSeedHex(` ${SEED_A.toUpperCase()} `, solNetwork('testnet'));
    expect(wallet.metaAddress).toBe(walletA('testnet').metaAddress);
    expect(() => JSON.stringify(wallet.keys.spendSecret)).toThrow();
    wipeWallet(wallet);
    expect(wallet.keys.spendSecret.every((byte) => byte === 0)).toBe(true);
    expect(wallet.keys.viewSecret.every((byte) => byte === 0)).toBe(true);
  });

  it('wipes the temporary random seed buffer after encoding the backup', () => {
    const buffers: Uint8Array[] = [];
    const rng = { getRandomValues<T extends ArrayBufferView | null>(array: T): T {
      if (array !== null) {
        const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
        bytes.fill(0xa1);
        buffers.push(bytes);
      }
      return array;
    } };
    expect(randomSeedHex(rng)).toBe(SEED_A);
    expect(buffers[0]?.every((byte) => byte === 0)).toBe(true);
  });
});

describe('Solana server request limits', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('waits and repeats a read after HTTP 429 but sends a transaction only once', async () => {
    vi.useFakeTimers();
    const seen: string[] = [];
    const rpc = createRpc('http://127.0.0.1:8899', (_url, init) => {
      const { id, method } = JSON.parse(init.body as string) as { id: number; method: string };
      seen.push(method);
      return Promise.resolve(seen.length === 2 ? new Response(JSON.stringify({ id, result: { value: 5 } })) : new Response('', { status: 429 }));
    });
    const balance = getBalance(rpc, DEST);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await balance).toBe(5n);
    await expect(sendTransaction(rpc, 'AA==')).rejects.toMatchObject({ code: 'TRANSPORT_FAILURE' });
    expect(seen).toEqual(['getBalance', 'getBalance', 'sendTransaction']);
  });
});

describe('Solana scan of older slots and interrupted scans', () => {
  const FILLER = 1000;
  /** Page 1: filler transactions at slot 550. Page 2: the payment at `FUNDED_SLOT`. `over` replaces single answers. */
  function twoPages(over: Record<string, (params: readonly unknown[], call: number) => unknown> = {}) {
    const wallet = walletA();
    const chain = mockChain('localnet', wallet);
    const inner = createRpc('http://127.0.0.1:8899', chain.fetchFn);
    const calls: { method: string; params: readonly unknown[] }[] = [];
    const rpc: SolanaRpc = {
      request: async (method, params, signal) => {
        calls.push({ method, params });
        const f = over[method];
        if (f !== undefined) return f(params, calls.filter((c) => c.method === method).length);
        if (method === 'getFirstAvailableBlock') return 0;
        if (method === 'getBlocks') return [551];
        if (method === 'getBlock') return { signatures: ['first-of-551'] };
        if (method === 'getSignaturesForAddress' && (params[1] as { before?: string }).before === undefined)
          return Array.from({ length: FILLER }, (_, i) => ({ signature: `filler${i}`, slot: 550, err: null, memo: '[2] hi' }));
        return inner.request(method, params, signal);
      },
    };
    const befores = () => calls.filter((c) => c.method === 'getSignaturesForAddress').map((c) => (c.params[1] as { before?: string }).before);
    return { rpc, wallet, calls, befores, chain };
  }
  const refuse = () => { throw new SolanaStealthError('TRANSPORT_FAILURE'); };

  it('starts at the last slot without paging down from the head', async () => {
    const { rpc, wallet, calls, befores } = twoPages();
    const result = await scanForPayments({ rpc, wallet, fromSlot: 0n, lastSlot: 550n });
    expect(result).toMatchObject({ fromSlot: 0n, toSlot: 550n });
    expect(result.stopped).toBeUndefined();
    expect(result.found.map((f) => f.signature)).toEqual([SIG]);
    expect(befores()).toEqual(['first-of-551']);
    expect(calls.find((c) => c.method === 'getBlocks')?.params.slice(0, 1)).toEqual([551]);
    wipeFound(result.found);
  });

  it('starts at the head when the last slot is not finalized yet and refuses a last slot before the first', async () => {
    const { rpc, wallet, calls, befores } = twoPages();
    const result = await scanForPayments({ rpc, wallet, fromSlot: 0n, lastSlot: 10_000n });
    expect(result.toSlot).toBe(600n);
    expect(befores()).toEqual([undefined, 'filler999']);
    expect(calls.some((c) => c.method === 'getBlocks')).toBe(false);
    wipeFound(result.found);
    await expect(scanForPayments({ rpc, wallet, fromSlot: 10n, lastSlot: 9n })).rejects.toThrow(/last slot must be a number/);
  });

  it('says where an interrupted scan stopped and continues there with one combined result', async () => {
    let down = true;
    const { rpc, wallet, befores } = twoPages({ getBalance: () => { if (down) refuse(); return { value: 2_000_000 }; } });
    const part = await scanForPayments({ rpc, wallet, fromSlot: 0n });
    expect(part.found).toEqual([]);
    expect(part.checked.size).toBe(0); // the balance request failed, so this address is checked again
    expect(part.stopped).toMatchObject({ slot: 550n, error: { code: 'TRANSPORT_FAILURE' } });
    down = false;
    const all = await scanForPayments({ rpc, wallet, fromSlot: 99n, previous: part });
    expect(all).toMatchObject({ fromSlot: 0n, toSlot: 600n });
    expect(all.stopped).toBeUndefined();
    expect(all.found.map((f) => f.signature)).toEqual([SIG]);
    expect(befores()).toEqual([undefined, 'filler999', 'first-of-551']);
    wipeFound(all.found);
  });

  it('keeps found payments and their keys across a stopped continuation and counts no address twice', async () => {
    // Page 2 is full, so a third page is asked for, and that one fails.
    const { rpc, wallet, chain } = twoPages();
    const page2 = [{ signature: SIG, slot: FUNDED_SLOT, err: null, memo: '[9] gpst1:abc' }, ...Array.from({ length: FILLER - 1 }, (_, i) => ({ signature: `old${i}`, slot: 400, err: null, memo: '[2] hi' }))];
    let fail = true;
    const paged: SolanaRpc = {
      request: (method, params, signal) => {
        const before = method === 'getSignaturesForAddress' ? (params[1] as { before?: string }).before : undefined;
        if (before === 'filler999' || before === 'first-of-551') return Promise.resolve(page2);
        if (before === 'old998') return fail ? Promise.reject(new SolanaStealthError('TRANSPORT_FAILURE')) : Promise.resolve([]);
        return rpc.request(method, params, signal);
      },
    };
    const part = await scanForPayments({ rpc: paged, wallet, fromSlot: 0n });
    expect(part.stopped?.slot).toBe(400n);
    expect(part.found).toHaveLength(1);
    const again = await scanForPayments({ rpc: paged, wallet, fromSlot: 0n, previous: part });
    expect(again.stopped?.slot).toBe(400n);
    fail = false;
    const all = await scanForPayments({ rpc: paged, wallet, fromSlot: 0n, previous: again });
    expect(all.stopped).toBeUndefined();
    expect(all.found.map((f) => f.stealthAddress)).toEqual([chain.payment.stealthAddress]);
    expect(all.found[0]?.tweak.some((byte) => byte !== 0)).toBe(true);
    // A continuation that fails before its first page throws and leaves the earlier result alone.
    const dead: SolanaRpc = { request: () => Promise.reject(new SolanaStealthError('TRANSPORT_FAILURE')) };
    await expect(scanForPayments({ rpc: dead, wallet, fromSlot: 0n, previous: again })).rejects.toMatchObject({ code: 'TRANSPORT_FAILURE' });
    expect(again.found[0]?.tweak.some((byte) => byte !== 0)).toBe(true);
    wipeFound(all.found);
  });

  it('keeps what it found when it stops within the first page, and then checks the whole range again', async () => {
    const other = { signature: 'other-announcement', slot: FUNDED_SLOT - 1, err: null, memo: '[9] gpst1:abc' };
    let down = true;
    const { rpc, wallet, chain, befores } = twoPages({
      getSignaturesForAddress: () => [{ signature: SIG, slot: FUNDED_SLOT, err: null, memo: '[9] gpst1:abc' }, other],
    });
    const failing: SolanaRpc = {
      request: (method, params, signal) => {
        if (method === 'getTransaction' && params[0] === other.signature) return down ? Promise.reject(new SolanaStealthError('TRANSPORT_FAILURE')) : Promise.resolve(null);
        return rpc.request(method, params, signal);
      },
    };
    const part = await scanForPayments({ rpc: failing, wallet, fromSlot: 20n });
    expect(part).toMatchObject({ fromSlot: 20n, toSlot: 600n, stopped: { slot: 600n, error: { code: 'TRANSPORT_FAILURE' } } });
    expect(part.found.map((f) => f.stealthAddress)).toEqual([chain.payment.stealthAddress]);
    expect(part.found[0]?.tweak.some((byte) => byte !== 0)).toBe(true);
    down = false;
    const all = await scanForPayments({ rpc: failing, wallet, fromSlot: 20n, previous: part });
    expect(all.stopped).toBeUndefined();
    expect(all.found).toEqual(part.found);
    expect([...all.unread.keys()]).toEqual([other.signature]);
    expect(befores()).toEqual([undefined, undefined]);
    wipeFound(all.found);
  });

  it('does not finish a continued scan on a server whose list does not reach the stopped slot', async () => {
    const { rpc, wallet } = twoPages({ getBalance: refuse });
    const part = await scanForPayments({ rpc, wallet, fromSlot: 0n });
    expect(part.stopped?.slot).toBe(550n);
    for (const list of [[], [{ signature: 'recent', slot: 580, err: null, memo: '[2] hi' }]]) {
      const pruned = twoPages({ getBlocks: () => [], getSignaturesForAddress: () => list });
      await expect(scanForPayments({ rpc: pruned.rpc, wallet, fromSlot: 0n, previous: part })).rejects.toThrow(/lists nothing from slot 550 back/);
    }
    expect(part.stopped?.slot).toBe(550n);
  });

  it('forgets an unread transaction once the continued scan could read it', async () => {
    const { rpc, wallet } = twoPages();
    let phase = 0;
    const flaky: SolanaRpc = {
      request: (method, params, signal) => {
        if (method === 'getTransaction' && phase === 0) return Promise.resolve(null);
        const before = method === 'getSignaturesForAddress' ? (params[1] as { before?: string }).before : undefined;
        // The payment ends the first, full page, so its slot is listed again when the scan continues.
        if (method === 'getSignaturesForAddress' && before !== 'last') return Promise.resolve([
          ...(before === undefined ? Array.from({ length: FILLER - 1 }, (_, i) => ({ signature: `f${i}`, slot: 550, err: null, memo: '[2] hi' })) : []),
          { signature: SIG, slot: FUNDED_SLOT, err: null, memo: '[9] gpst1:abc' },
        ]);
        return rpc.request(method, params, signal);
      },
    };
    const failing: SolanaRpc = { request: (m, p, s) => (m === 'getSignaturesForAddress' && (p[1] as { before?: string }).before === SIG ? Promise.reject(new SolanaStealthError('TRANSPORT_FAILURE')) : flaky.request(m, p, s)) };
    const part = await scanForPayments({ rpc: failing, wallet, fromSlot: 0n });
    expect(part.stopped?.slot).toBe(BigInt(FUNDED_SLOT));
    expect([...part.unread.keys()]).toEqual([SIG]);
    phase = 1;
    const all = await scanForPayments({ rpc: flaky, wallet, fromSlot: 0n, previous: part });
    expect(all.unread.size).toBe(0);
    expect(all.found.map((f) => f.signature)).toEqual([SIG]);
    wipeFound(all.found);
  });

  it('asks another server for a transaction above the stopped slot until its payment is known', async () => {
    const lost = { signature: SIG, slot: FUNDED_SLOT, err: null, memo: '[9] gpst1:abc' };
    let server = 'A';
    let balances = 0;
    const { rpc, wallet, chain } = twoPages({
      // The payment is on the first page, above the slot where the scan stops.
      getSignaturesForAddress: (params) => {
        if (server === 'A' && (params[1] as { before?: string }).before !== undefined) refuse();
        return [lost, ...Array.from({ length: server === 'A' ? FILLER - 1 : 1 }, (_, i) => ({ signature: `old${i}`, slot: 400, err: null, memo: '[2] hi' }))];
      },
      getBalance: () => { if (++balances === 1) refuse(); return { value: 2_000_000 }; },
    });
    const asked: string[] = [];
    const servers: SolanaRpc = {
      request: (method, params, signal) => {
        if (method === 'getTransaction') asked.push(`${server} ${String(params[0])}`);
        return method === 'getTransaction' && server === 'A' ? Promise.resolve(null) : rpc.request(method, params, signal);
      },
    };
    const part = await scanForPayments({ rpc: servers, wallet, fromSlot: 0n });
    expect(part.stopped?.slot).toBe(400n);
    expect([...part.unread]).toEqual([[SIG, BigInt(FUNDED_SLOT)]]);
    server = 'B';
    // The balance request fails, so the payment is not known yet and the earlier result still names it.
    await expect(scanForPayments({ rpc: servers, wallet, fromSlot: 0n, previous: part })).rejects.toMatchObject({ code: 'TRANSPORT_FAILURE' });
    expect(part.unread.size).toBe(1);
    const all = await scanForPayments({ rpc: servers, wallet, fromSlot: 0n, previous: part });
    expect(all.stopped).toBeUndefined();
    expect(all.unread.size).toBe(0);
    expect(all.found.map((f) => f.stealthAddress)).toEqual([chain.payment.stealthAddress]);
    expect(asked.slice(0, 3)).toEqual([`A ${SIG}`, `B ${SIG}`, `B ${SIG}`]);
    wipeFound(all.found);
  });

  describe('a stopped scan with an unread transaction above its slot, continued on another server', () => {
    const lost = { signature: SIG, slot: FUNDED_SLOT, err: null, memo: '[9] gpst1:abc' };
    const old = (n: number, slot = 400) => Array.from({ length: n }, (_, i) => ({ signature: `old${i}`, slot, err: null, memo: '[2] hi' }));
    /** Stops at slot 400 with one unread transaction, then hands over to server B. */
    async function stopped(serverB: Parameters<typeof twoPages>[0] = {}) {
      const a = twoPages({
        getSignaturesForAddress: (params) => ((params[1] as { before?: string }).before === undefined ? [lost, ...old(FILLER - 1)] : refuse()),
        getTransaction: () => null,
      });
      const previous = await scanForPayments({ rpc: a.rpc, wallet: a.wallet, fromSlot: 0n });
      expect([previous.stopped?.slot, previous.unread.size]).toEqual([400n, 1]);
      const b = twoPages(serverB);
      return { ...b, previous, wallet: a.wallet };
    }

    it('says that the server cannot start there, and keeps the payment it did return', async () => {
      const { rpc, wallet, previous, calls } = await stopped({
        getBlocks: () => { throw new SolanaStealthError('RPC_ERROR', { rpcCode: -32601 }); },
        getSignaturesForAddress: () => old(FILLER, 550),
      });
      const part = await scanForPayments({ rpc, wallet, fromSlot: 0n, previous });
      expect(calls.filter((c) => c.method === 'getSignaturesForAddress')).toHaveLength(700);
      expect(part.found.map((f) => f.signature)).toEqual([SIG]);
      expect(part.stopped?.slot).toBe(400n);
      expect(solErrorMessage(part.stopped?.error)).toMatch(/could not start at slot 400/);
      wipeFound(part.found);
    });

    it.each(['RPC_ERROR', 'INVALID_RESPONSE'] as const)('checks the slots that are left although asking for it ends in %s', async (code) => {
      const { rpc, wallet, previous } = await stopped({
        getTransaction: () => { throw new SolanaStealthError(code); },
        getSignaturesForAddress: () => old(1),
      });
      const all = await scanForPayments({ rpc, wallet, fromSlot: 0n, previous });
      expect(all.stopped).toBeUndefined();
      expect([...all.unread.keys()]).toEqual([SIG]);
    });

    it('stops when the connection fails while asking for it', async () => {
      const { rpc, wallet, previous, calls } = await stopped({ getTransaction: refuse });
      await expect(scanForPayments({ rpc, wallet, fromSlot: 0n, previous })).rejects.toMatchObject({ code: 'TRANSPORT_FAILURE' });
      expect(calls.some((c) => c.method === 'getSignaturesForAddress')).toBe(false);
      expect(previous.unread.size).toBe(1);
    });
  });

  it('says that the server is behind instead of finishing without the newest payments', async () => {
    vi.useFakeTimers();
    try {
      const { rpc, wallet, calls } = twoPages({ getSignaturesForAddress: () => { throw new SolanaStealthError('RPC_ERROR', { rpcCode: -32016 }); } });
      const failure = scanForPayments({ rpc, wallet, fromSlot: 0n }).catch((e: unknown) => solErrorMessage(e));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await failure).toMatch(/has not reached slot 600 yet/);
      expect(calls.find((c) => c.method === 'getSignaturesForAddress')?.params[1]).toMatchObject({ minContextSlot: 600 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports progress only for slots it checked, not for those it passes on the way to the last slot', async () => {
    const { rpc, wallet } = twoPages({ getBlocks: () => [] });
    const seen: bigint[] = [];
    const result = await scanForPayments({ rpc, wallet, fromSlot: 0n, lastSlot: BigInt(FUNDED_SLOT), onProgress: (slot) => seen.push(slot) });
    expect(result.found).toHaveLength(1);
    expect(seen).toEqual([BigInt(FUNDED_SLOT)]);
    wipeFound(result.found);
  });

  it('does not count slots as checked that a server behind the stopped scan cannot list', async () => {
    const { rpc, wallet } = twoPages({ getBalance: refuse });
    const part = await scanForPayments({ rpc, wallet, fromSlot: 0n });
    expect(part.stopped?.slot).toBe(550n);
    for (const head of [549, 0]) {
      const behind = twoPages({ getSlot: () => head });
      await expect(scanForPayments({ rpc: behind.rpc, wallet, fromSlot: 0n, previous: part })).rejects.toThrow(`only reached slot ${head}, but slots up to 550`);
      expect(behind.befores()).toEqual([]);
    }
  });

  it('says so when the server cannot start at the last slot and the pages from the head end before it', async () => {
    let page = 0;
    const { rpc, wallet } = twoPages({
      getBlocks: () => { throw new SolanaStealthError('RPC_ERROR'); },
      getSignaturesForAddress: () => { page++; return Array.from({ length: FILLER }, (_, i) => ({ signature: `p${page}-${i}`, slot: 590, err: null, memo: '[2] hi' })); },
    });
    await expect(scanForPayments({ rpc, wallet, fromSlot: 0n, lastSlot: 100n })).rejects.toThrow(/could not start at slot 100/);
    expect(page).toBe(MAX_SCAN_PAGES);
    // A lookup that fails in transit is reported at once instead of paging from the head.
    const down = twoPages({ getBlock: refuse });
    await expect(scanForPayments({ rpc: down.rpc, wallet, fromSlot: 0n, lastSlot: 550n })).rejects.toMatchObject({ code: 'TRANSPORT_FAILURE' });
    expect(down.befores()).toEqual([]);
  });

  it('reports a server that no longer keeps the first slots, and only then', async () => {
    const pruned = twoPages({ getFirstAvailableBlock: () => 450 });
    const result = await scanForPayments({ rpc: pruned.rpc, wallet: pruned.wallet, fromSlot: 449n });
    expect(result.historyFrom).toBe(450n);
    const enough = await scanForPayments({ rpc: pruned.rpc, wallet: pruned.wallet, fromSlot: 450n });
    expect(enough.historyFrom).toBeUndefined();
    const silent = twoPages({ getFirstAvailableBlock: refuse });
    const unknown = await scanForPayments({ rpc: silent.rpc, wallet: silent.wallet, fromSlot: 0n });
    expect(unknown.historyFrom).toBeUndefined();
    expect(unknown.found).toHaveLength(1);
    // The list ended at the payment and nobody knows whether something older is missing.
    expect(unknown.listEnd).toBe(BigInt(FUNDED_SLOT));
    const reached = await scanForPayments({ rpc: silent.rpc, wallet: silent.wallet, fromSlot: BigInt(FUNDED_SLOT) });
    expect(reached.listEnd).toBeUndefined();
    wipeFound(reached.found);
    for (const r of [result, enough, unknown]) wipeFound(r.found);
  });
});

describe('Solana scan and signing hardening', () => {
  it('returns an empty bounded result when the finalized head precedes the requested slot', async () => {
    const chain = mockChain('localnet', walletA());
    const result = await scanForPayments({ rpc: createRpc('http://127.0.0.1:8899', chain.fetchFn), wallet: walletA(), fromSlot: 601n });
    expect(result).toEqual({ fromSlot: 601n, toSlot: 600n, found: [], emptiedCount: 0, tokenCount: 0, checked: new Set(), unread: new Map() });
    expect(chain.calls).toEqual(['getSlot']);
  });

  it('rejects negative scan bounds before any node call', async () => {
    const chain = mockChain('localnet', walletA());
    await expect(scanForPayments({ rpc: createRpc('http://127.0.0.1:8899', chain.fetchFn), wallet: walletA(), fromSlot: -1n })).rejects.toThrow(/first slot/);
    expect(chain.calls).toEqual([]);
  });

  it('counts emptied addresses and does not offer them for signing', async () => {
    const chain = mockChain('localnet', walletA());
    chain.balance = 0n;
    const result = await scanForPayments({ rpc: createRpc('http://127.0.0.1:8899', chain.fetchFn), wallet: walletA(), fromSlot: 0n });
    expect(result.emptiedCount).toBe(1);
    expect(result.found).toEqual([]);
  });

  it.each([
    ['only SPL tokens', 'tokenOnly'],
    ['SOL and tokens whose SOL was already swept', 'tokenWithSol'],
  ] as const)('counts a payment of %s with no SOL left as a token payment, never as already swept', async (_name, flag) => {
    const chain = mockChain('localnet', walletA());
    chain[flag] = true;
    chain.balance = 0n;
    const result = await scanForPayments({ rpc: createRpc('http://127.0.0.1:8899', chain.fetchFn), wallet: walletA(), fromSlot: 0n });
    expect(result.tokenCount).toBe(1);
    expect(result.emptiedCount).toBe(0);
    expect(result.found).toEqual([]);
  });

  it('keeps a SOL-and-token payment that still holds SOL in the list, not in either count', async () => {
    const chain = mockChain('localnet', walletA());
    chain.tokenWithSol = true;
    const result = await scanForPayments({ rpc: createRpc('http://127.0.0.1:8899', chain.fetchFn), wallet: walletA(), fromSlot: 0n });
    expect(result.found.map((f) => f.tokenReceiptCount)).toEqual([1]);
    expect(result.tokenCount).toBe(0);
    expect(result.emptiedCount).toBe(0);
  });

  it('treats a disappeared finalized transaction as absent and rejects a slot mismatch', async () => {
    const chain = mockChain('localnet', walletA());
    const missing = changeResponse(chain, 'getTransaction', () => null);
    const without = await scanForPayments({ rpc: missing, wallet: walletA(), fromSlot: 0n });
    expect(without.found).toEqual([]);
    expect([...without.unread]).toEqual([[SIG, BigInt(FUNDED_SLOT)]]); // absent, but named
    const moved = changeResponse(chain, 'getTransaction', (result) => ({ ...(result as object), slot: 499 }));
    await expect(scanForPayments({ rpc: moved, wallet: walletA(), fromSlot: 0n })).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('downloads only the transaction whose listed memo is a GhostPay announcement and reports how far it came', async () => {
    const chain = mockChain('localnet', walletA());
    const requested: unknown[] = [];
    const listing = changeResponse(chain, 'getSignaturesForAddress', () => [
      { signature: 'OtherMemo', slot: FUNDED_SLOT + 2, err: null, memo: '[5] hello' },
      { signature: 'NoMemo', slot: FUNDED_SLOT + 1, err: null, memo: null },
      { signature: SIG, slot: FUNDED_SLOT, err: null, memo: '[50] gpst1:abc' },
    ]);
    const rpc: SolanaRpc = {
      request: (method, params, signal) => {
        if (method === 'getTransaction') requested.push(params[0]);
        return listing.request(method, params, signal);
      },
    };
    const reached: bigint[] = [];
    const result = await scanForPayments({ rpc, wallet: walletA(), fromSlot: 0n, onProgress: (slot) => reached.push(slot) });
    expect(result.found.map((f) => f.signature)).toEqual([SIG]);
    expect(requested).toEqual([SIG]);
    expect(reached).toEqual([BigInt(FUNDED_SLOT)]);
    wipeFound(result.found);
  });

  it('fails closed on cancellation before scanning transaction history', async () => {
    const chain = mockChain('localnet', walletA());
    const controller = new AbortController();
    controller.abort();
    await expect(scanForPayments({ rpc: createRpc('http://127.0.0.1:8899', chain.fetchFn), wallet: walletA(), fromSlot: 0n, signal: controller.signal })).rejects.toMatchObject({ code: 'ABORTED' });
    expect(chain.calls).not.toContain('getTransaction');
  });

  it('warns about rent and tokens, refuses fee-only balances, and wipes discarded scan results', async () => {
    const wallet = walletA();
    const chain = mockChain('localnet', wallet);
    const result = await scanForPayments({ rpc: createRpc('http://127.0.0.1:8899', chain.fetchFn), wallet, fromSlot: 0n });
    const found = result.found[0];
    expect(found).toBeDefined();
    if (found === undefined) throw new Error('fixture must yield a payment');
    const small = { ...found, balanceLamports: NEW_ACCOUNT_MIN_LAMPORTS, tokenReceiptCount: 1 };
    expect(reviewSweep(wallet, small, DEST).warnings.map((w) => displayMessage(w)).join(' ')).toMatch(/does not exist.*tokens stay/s);
    expect(() => reviewSweep(wallet, { ...found, balanceLamports: SWEEP_FEE_LAMPORTS }, DEST)).toThrow(/network fee/);
    wipeFound(result.found);
    expect(found.tweak.every((byte) => byte === 0)).toBe(true);
  });

  it('refuses signing with another wallet and never broadcasts during a signing attempt', async () => {
    const wallet = walletA();
    const chain = mockChain('localnet', wallet);
    const rpc = createRpc('http://127.0.0.1:8899', chain.fetchFn);
    const result = await scanForPayments({ rpc, wallet, fromSlot: 0n });
    const found = result.found[0];
    if (found === undefined) throw new Error('fixture must yield a payment');
    const stranger = walletFromSeedHex('b2'.repeat(32), solNetwork('localnet'));
    await expect(signSweep({ rpc, wallet: stranger, found, review: reviewSweep(wallet, found, DEST) })).rejects.toMatchObject({ code: 'DERIVED_KEY_INVALID' });
    expect(chain.broadcasts).toEqual([]);
    expect(chain.calls).not.toContain('sendTransaction');
    wipeFound(result.found);
    wipeWallet(stranger);
  });

  it('checks finalized balance and lifetime while building a signed transfer without submitting it', async () => {
    const wallet = walletA();
    const chain = mockChain('localnet', wallet);
    const requests: { method: string; params: unknown[] }[] = [];
    const rpc = createRpc('http://127.0.0.1:8899', async (url, init) => {
      requests.push(JSON.parse(init.body as string) as { method: string; params: unknown[] });
      return chain.fetchFn(url, init);
    });
    const result = await scanForPayments({ rpc, wallet, fromSlot: 0n });
    const found = result.found[0];
    if (found === undefined) throw new Error('fixture must yield a payment');
    const signed = await signSweep({ rpc, wallet, found, review: reviewSweep(wallet, found, DEST) });
    expect(base58.decode(signed.signature)).toHaveLength(64);
    expect(requests.filter((r) => r.method === 'getBalance').every((r) => JSON.stringify(r.params).includes('finalized'))).toBe(true);
    expect(requests.find((r) => r.method === 'getLatestBlockhash')?.params).toEqual([{ commitment: 'finalized' }]);
    expect(chain.broadcasts).toEqual([]);
    wipeFound(result.found);
  });
  it('refuses to derive and sign after cancellation even when an RPC ignores AbortSignal', async () => {
    const wallet = walletA();
    const chain = mockChain('localnet', wallet);
    const rpc = createRpc('http://127.0.0.1:8899', chain.fetchFn);
    const result = await scanForPayments({ rpc, wallet, fromSlot: 0n });
    const found = result.found[0];
    if (found === undefined) throw new Error('fixture must yield a payment');
    const controller = new AbortController();
    controller.abort();
    await expect(signSweep({
      rpc: { request: (method, params) => rpc.request(method, params) },
      wallet, found, review: reviewSweep(wallet, found, DEST), signal: controller.signal,
    })).rejects.toThrow('Cancelled.');
    expect(chain.broadcasts).toEqual([]);
    wipeFound(result.found);
  });

});
