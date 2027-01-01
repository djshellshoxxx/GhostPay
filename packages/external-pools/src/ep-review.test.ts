import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';
import type { Address, Hex } from 'viem';
import { MockPoolAdapter, MockPoolLedger } from './adapters/mock/index.js';
import { ExternalPoolError } from './errors.js';
import { TESTNET_MANIFEST } from './manifest-data.js';
import { planRoute } from './planner.js';
import {
  APPROVED_TESTNET_STABLECOINS, canAttemptSubmission, createSettlementState, redactProviderError, redactSensitiveText, reduceSettlementState,
  verifyProviderCapabilities, verifyProviderConsent, type ExplicitProviderConsent, type ProviderQuoteTerms, type SettlementReconciliationState,
} from './provider-boundary.js';
import { recoverNotes, type RecoveryReport } from './recovery.js';
import { AdapterRegistry } from './registry.js';
import { S1, fakeChainReader, makeRequest } from './testkit.js';
import type { ChainReader, ExternalPoolAdapter, NoteState, PoolNote, PreparedTx } from './types.js';
import { MemoryVaultStorage, Vault } from './vault.js';

/** Regressions of the GP-1230-S8 lane EP review. Each test name carries its finding id. */
const KDF = { N: 1 << 14, r: 8, p: 1 };
const NOTE: PoolNote = {
  noteId: 'n1', routeId: 'mock-pool', chainId: 31337, asset: 'native', depositedAmount: 500n, depositor: S1,
  depositTx: `0x${'11'.repeat(32)}`, depositBlock: 5n, state: 'pending', adapterData: new Uint8Array([1]), createdAt: 3600,
};

const adapterYielding = (...notes: PoolNote[]): ExternalPoolAdapter => {
  const a: ExternalPoolAdapter = new MockPoolAdapter(new MockPoolLedger());
  a.recover = async function* () {
    await Promise.resolve();
    yield* notes;
  };
  return a;
};

const codeOf = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return e instanceof ExternalPoolError ? e.code : `RAW:${(e as Error).name}`;
  }
  return 'none';
};
const codeOfAsync = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return codeOf(() => { throw e; });
  }
  return 'none';
};
const usdcAddress = APPROVED_TESTNET_STABLECOINS[0]!.address;

const recoverWith = async (
  a: ExternalPoolAdapter,
  o: { stored?: PoolNote; block?: bigint; chainId?: number; fromBlock?: bigint; toBlock?: bigint; options?: { minConfirmations: number } } = {},
): Promise<{ rep: RecoveryReport; vault: Vault }> => {
  const vault = await Vault.create(new MemoryVaultStorage(), 'correct horse battery', KDF);
  if (o.stored !== undefined) await vault.putNote(o.stored);
  const scan = {
    chainId: o.chainId ?? 31337, chain: fakeChainReader(o.block === undefined ? {} : { block: o.block }), stealthAddresses: [S1], fromBlock: o.fromBlock ?? 0n,
    ...(o.toBlock === undefined ? {} : { toBlock: o.toBlock }),
  };
  return { rep: await recoverNotes([a], makeRequest().rootSeed, scan, vault, ...(o.options === undefined ? [] : [o.options])), vault };
};

describe('recovery (EP-VAULT-2)', () => {
  const rescan = async (stored: NoteState, found: Partial<PoolNote>): Promise<{ state: NoteState | undefined; reported: NoteState | undefined; errors: number }> => {
    const vault = await Vault.create(new MemoryVaultStorage(), 'correct horse battery', KDF);
    await vault.putNote({ ...NOTE, state: stored });
    const rep = await recoverNotes([adapterYielding({ ...NOTE, ...found })], makeRequest().rootSeed, { chainId: 31337, chain: fakeChainReader(), stealthAddresses: [S1], fromBlock: 0n }, vault);
    return { state: (await vault.getNote('n1'))?.state, reported: rep.recovered[0]?.state, errors: rep.errors.length };
  };
  const at = (s: NoteState): Awaited<ReturnType<typeof rescan>> => ({ state: s, reported: s, errors: 0 });

  it('EP-R20: a rescan moves a stored note forward', async () => {
    expect(await rescan('pending', { state: 'confirmed' })).toEqual(at('confirmed'));
    expect(await rescan('pending', { state: 'exited' })).toEqual(at('exited'));
    expect(await rescan('exiting', { state: 'exited' })).toEqual(at('exited'));
    expect(await rescan('confirmed', { state: 'ragequit' })).toEqual(at('ragequit'));
  });

  it('EP-R20: a rescan never moves a note back, out of a final state, or on another amount', async () => {
    expect(await rescan('confirmed', { state: 'pending' })).toEqual(at('confirmed'));
    expect(await rescan('exiting', { state: 'confirmed' })).toEqual(at('exiting'));
    expect(await rescan('exited', { state: 'ragequit' })).toEqual(at('exited'));
    expect(await rescan('confirmed', { state: 'lost-sync' })).toEqual(at('confirmed'));
  });

  it('EP-V13: a scan that contradicts a stored note is reported and keeps deposits blocked', async () => {
    const conflict = { state: 'confirmed', reported: 'confirmed', errors: 1 };
    expect(await rescan('confirmed', { state: 'exited', depositedAmount: 499n })).toEqual(conflict);
    expect(await rescan('confirmed', { state: 'exited', asset: usdcAddress })).toEqual(conflict);
    const { rep, vault } = await recoverWith(adapterYielding({ ...NOTE, state: 'confirmed' }, { ...NOTE, state: 'exited' }));
    expect(rep.errors).toHaveLength(1); // one note id, two answers
    expect(codeOf(() => { vault.assertDepositAllowed('mock-pool:31337'); })).toBe('SCOPE_INCOMPLETE');
  });

  it('EP-V01: an event below the confirmation depth does not finish or confirm a stored note', async () => {
    // Adapter that knows a deposit at block 5 and an exit at `quitAt`, and honours `toBlock`.
    const quitting = (quitAt: bigint, depositBlock = 5n, honour = true): ExternalPoolAdapter => {
      const a = adapterYielding();
      a.recover = async function* (_seed, scan) {
        await Promise.resolve();
        const to = honour ? (scan.toBlock ?? 1n << 60n) : 1n << 60n;
        if (depositBlock <= to) yield { ...NOTE, depositBlock, state: quitAt <= to ? 'ragequit' : 'confirmed' };
      };
      return a;
    };
    const stored: PoolNote = { ...NOTE, state: 'pending' };
    const after = async (a: ExternalPoolAdapter, o: { block?: bigint; chainId?: number; keep?: boolean } = {}): Promise<{ state: NoteState | undefined; purge: string }> => {
      const { vault } = await recoverWith(a, { ...(o.keep === false ? {} : { stored }), ...o });
      return { state: (await vault.getNote('n1'))?.state, purge: await codeOfAsync(vault.purgeSigner(S1)) };
    };
    const live = 'KEY_REQUIRED_FOR_NOTE';
    expect(await after(quitting(100n))).toEqual({ state: 'pending', purge: live }); // exit in the head block
    expect(await after(quitting(99n))).toEqual({ state: 'ragequit', purge: 'none' }); // one block on top, local chain
    expect(await after(quitting(1n << 50n, 100n))).toEqual({ state: 'pending', purge: live }); // deposit in the head block
    expect(await after(quitting(99n), { block: -1n })).toEqual({ state: 'pending', purge: live }); // unknown head

    // Public testnets need 12 blocks, also for a note the vault has not seen.
    const sepolia = 11155111;
    const pub = async (quitAt: bigint, keep: boolean): Promise<NoteState | undefined> => {
      const inner = quitting(quitAt);
      const a = adapterYielding();
      a.recover = async function* (seed, scan) { for await (const n of inner.recover(seed, scan)) yield { ...n, chainId: sepolia }; };
      const { vault } = await recoverWith(a, { ...(keep ? { stored: { ...stored, chainId: sepolia } } : {}), chainId: sepolia });
      return (await vault.getNote('n1'))?.state;
    };
    for (const keep of [true, false]) {
      expect(await pub(89n, keep), `keep ${String(keep)}`).toBe('pending');
      expect(await pub(88n, keep), `keep ${String(keep)}`).toBe('ragequit');
    }
  });

  it('EP-V01: the depth can be raised but not lowered, and a scan that ends deep enough needs no second look', async () => {
    let scans = 0;
    const a = adapterYielding();
    a.recover = async function* () {
      scans += 1;
      yield await Promise.resolve<PoolNote>({ ...NOTE, state: 'exited' });
    };
    const stored: PoolNote = { ...NOTE, state: 'confirmed' };
    for (const minConfirmations of [0, -1, 1.5, Number.NaN, '3' as never]) {
      expect(await codeOfAsync(recoverWith(a, { stored, options: { minConfirmations } })), String(minConfirmations)).toBe('INVALID_INPUT');
    }
    expect((await recoverWith(a, { stored, options: { minConfirmations: 96 } })).rep.recovered[0]?.state).toBe('confirmed'); // deposit at 5, head 100
    scans = 0;
    expect((await recoverWith(a, { stored, toBlock: 50n })).rep.recovered[0]?.state).toBe('exited');
    expect(scans).toBe(1);
    expect((await recoverWith(a, { stored, fromBlock: 100n })).rep.recovered[0]?.state).toBe('confirmed'); // the settled range is empty
  });

  it('EP-V01: the mock adapter honours toBlock', async () => {
    const ledger = new MockPoolLedger();
    const adapter = new MockPoolAdapter(ledger);
    const req = makeRequest();
    ledger.fund(S1, 'native', 2n * req.amount);
    const enter = async (): Promise<PoolNote> => {
      const q = await adapter.quoteEntry(req);
      const rx = ledger.execute((await adapter.prepareEntry(req, q))[0]!);
      ledger.mine(5);
      return adapter.recordEntry(req, q, ledger.receiptFor(rx));
    };
    const first = await enter();
    ledger.execute((await adapter.prepareEmergencyExit(first))[0]!);
    const quitAt = ledger.blockNumber;
    await enter();
    const statesTo = async (toBlock: bigint): Promise<NoteState[]> => {
      const out: NoteState[] = [];
      for await (const n of adapter.recover(req.rootSeed, { chainId: 31337, chain: fakeChainReader(), stealthAddresses: [S1], fromBlock: 0n, toBlock })) out.push(n.state);
      return out;
    };
    expect(await statesTo(first.depositBlock - 1n)).toEqual([]);
    expect(await statesTo(quitAt - 1n)).toEqual(['confirmed']);
    expect(await statesTo(quitAt)).toEqual(['exited']);
    expect(await statesTo(ledger.blockNumber)).toEqual(['exited', 'confirmed']);
  });

  it('EP-V06: on a route that spends by amount, a spent coin finishes the note that is being exited', async () => {
    type Pair = [stored: NoteState | null, found: NoteState];
    const run = async (pairs: Pair[], o: { unseen?: NoteState; amounts?: bigint[]; byAmount?: boolean } = {}): Promise<(NoteState | undefined)[]> => {
      const notes = pairs.map(([, state], i): PoolNote => ({ ...NOTE, noteId: `n${String(i)}`, state, depositedAmount: o.amounts?.[i] ?? 500n }));
      const a = Object.assign(adapterYielding(...notes), { spendsByAmount: o.byAmount ?? true });
      const vault = await Vault.create(new MemoryVaultStorage(), 'correct horse battery', KDF);
      for (const [i, [state]] of pairs.entries()) if (state !== null) await vault.putNote({ ...notes[i]!, state });
      if (o.unseen !== undefined) await vault.putNote({ ...NOTE, noteId: 'unseen', state: o.unseen });
      for (let i = 0; i < 2; i++) { // a second rescan changes nothing
        const rep = await recoverNotes([a], makeRequest().rootSeed, { chainId: 31337, chain: fakeChainReader(), stealthAddresses: [S1], fromBlock: 0n }, vault);
        expect(rep.errors).toEqual([]);
        expect(rep.recovered.map((n) => n.state)).toEqual(await Promise.all(notes.map(async (n) => (await vault.getNote(n.noteId))?.state)));
      }
      return Promise.all(notes.map(async (n) => (await vault.getNote(n.noteId))?.state));
    };
    // The user exits the second note, the wallet spends the coin of the first one.
    expect(await run([['confirmed', 'exited'], ['exiting', 'confirmed']])).toEqual(['confirmed', 'exited']);
    // Then the user exits the first one as well.
    expect(await run([['exiting', 'exited'], ['exited', 'exited']])).toEqual(['exited', 'exited']);
    expect(await run([['confirmed', 'exited'], ['exiting', 'exited']])).toEqual(['exited', 'exited']);
    // Nothing spent: the exit stays open. Nothing being exited: the spent note is the finished one.
    expect(await run([['confirmed', 'confirmed'], ['exiting', 'confirmed']])).toEqual(['confirmed', 'exiting']);
    expect(await run([['confirmed', 'exited'], ['pending', 'confirmed']])).toEqual(['exited', 'confirmed']);
    // A waiting note whose coin was taken stands for the coin that is left.
    expect(await run([['pending', 'exited'], ['exiting', 'confirmed']])).toEqual(['confirmed', 'exited']);
    expect(await run([['pending', 'exited'], ['exiting', 'pending']])).toEqual(['pending', 'exited']);
    // Another amount is another coin.
    expect(await run([['confirmed', 'exited'], ['exiting', 'confirmed']], { amounts: [500n, 501n] })).toEqual(['exited', 'exiting']);
    // EP-W02: a note new to the vault does not use up the coin that the exit spent.
    expect(await run([[null, 'exited'], ['exiting', 'confirmed']])).toEqual(['confirmed', 'exited']);
    expect(await run([[null, 'exited'], ['confirmed', 'confirmed']])).toEqual(['exited', 'confirmed']);
    expect(await run([[null, 'exited'], [null, 'confirmed']])).toEqual(['exited', 'confirmed']);
    // An equal note is being exited but is missing from this scan: undecided.
    expect(await run([['confirmed', 'exited']], { unseen: 'exiting' })).toEqual(['confirmed']);
    expect(await run([[null, 'exited']], { unseen: 'exiting' })).toEqual(['pending']);
    // EP-W01: the same for a finished one, because its coin may be the one that is spent here.
    expect(await run([['confirmed', 'exited']], { unseen: 'exited' })).toEqual(['confirmed']);
    expect(await run([['confirmed', 'exited']], { unseen: 'confirmed' })).toEqual(['exited']);
    // Routes with one secret per note are not paired.
    expect(await run([['confirmed', 'exited'], ['exiting', 'confirmed']], { byAmount: false })).toEqual(['exited', 'exiting']);
  });

  /** Two equal notes of two addresses. The coin of `a` is spent, the coin of `b` is not. */
  const S2 = '0x4444444444444444444444444444444444444444';
  const [a, b] = [NOTE, { ...NOTE, noteId: 'n2', depositor: S2 } as PoolNote];
  const swapped = async (o: { a?: NoteState; b: NoteState; dropAfter?: number; bSpent?: boolean; bSpentAt?: bigint; /** Row that the wallet leaves out without an error. */ omit?: number }) => {
    const live = { ...o };
    const adapter = Object.assign(adapterYielding(), { spendsByAmount: true });
    adapter.recover = async function* (_seed, scan) {
      const rows: PoolNote[] = [{ ...a, state: 'exited' as const }, { ...b, state: live.bSpent === true && (live.bSpentAt ?? 0n) <= (scan.toBlock ?? 100n) ? 'exited' as const : 'confirmed' as const }].filter((_, i) => i !== live.omit);
      for (const [i, row] of rows.filter((n) => scan.stealthAddresses.includes(n.depositor)).entries()) {
        if (i === live.dropAfter) throw await Promise.resolve(new Error('fetch failed'));
        yield row;
      }
    };
    const storage = new MemoryVaultStorage();
    const vault = await Vault.create(storage, 'correct horse battery', KDF);
    if (o.a !== undefined) await vault.putNote({ ...a, state: o.a });
    await vault.putNote({ ...b, state: o.b });
    const report = (over: { stealthAddresses?: Address[]; toBlock?: bigint; chain?: ChainReader } = {}): Promise<RecoveryReport> =>
      recoverNotes([adapter], makeRequest().rootSeed, { chainId: 31337, chain: fakeChainReader(), stealthAddresses: [S1, S2], fromBlock: 0n, ...over }, vault);
    const rescan = async (over: Parameters<typeof report>[0] = {}): Promise<{ states: (NoteState | undefined)[]; errors: string[] }> => {
      const rep = await report(over);
      return { states: [(await vault.getNote('n1'))?.state, (await vault.getNote('n2'))?.state], errors: rep.errors.map((e) => e.message) };
    };
    const deposit = (v = vault): string => codeOf(() => { v.assertDepositAllowed('mock-pool:31337'); });
    return { live, storage, vault, report, rescan, deposit };
  };

  it('EP-W01: an interrupted scan after a swap of equal notes does not finish the note that still has a coin', async () => {
    const t = await swapped({ a: 'confirmed', b: 'exiting' });
    const right = { states: ['confirmed', 'exited'], errors: [] };
    expect(await t.rescan()).toEqual(right);
    t.live.dropAfter = 1; // the connection drops after the first row
    expect(await t.rescan()).toEqual({ ...right, errors: ['scan failed (PROVIDER_NETWORK_ERROR)'] });
    delete t.live.dropAfter;
    expect(await t.rescan()).toEqual(right);
    expect(await codeOfAsync(t.vault.purgeSigner(S1))).toBe('KEY_REQUIRED_FOR_NOTE');
  });

  it('EP-W01: a scan of only one of the addresses after a swap does not finish the note that still has a coin', async () => {
    const t = await swapped({ a: 'confirmed', b: 'exiting' });
    const right = { states: ['confirmed', 'exited'], errors: [] };
    expect(await t.rescan()).toEqual(right);
    expect(await t.rescan({ stealthAddresses: [S1] })).toEqual(right);
    expect(await t.rescan({ stealthAddresses: [S2] })).toEqual(right);
    expect(await t.rescan()).toEqual(right);
  });

  it('EP-W01: a full scan that shows more unspent coins of an amount than open notes is reported and blocks deposits', async () => {
    const t = await swapped({ a: 'exited', b: 'exited' }); // a vault that an earlier version left behind
    const both = ['exited', 'exited'];
    // Nothing can be said while a stored note is missing from the scan or the scan ends before the newest settled block.
    t.live.omit = 0;
    expect(await t.rescan()).toEqual({ states: both, errors: [] });
    delete t.live.omit;
    expect(await t.rescan({ toBlock: 50n })).toEqual({ states: both, errors: [] });
    t.vault.assertDepositAllowed('mock-pool:31337');
    for (const over of [{}, { toBlock: 100n }, { stealthAddresses: [S2] }] as Parameters<typeof t.rescan>[0][]) {
      const { states, errors } = await t.rescan(over);
      expect(states).toEqual(both);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/more unspent coins .* emergency exit/);
      expect(codeOf(() => { t.vault.assertDepositAllowed('mock-pool:31337'); })).toBe('SCOPE_INCOMPLETE');
    }
    t.live.dropAfter = 1;
    expect((await t.rescan()).errors).toEqual(['scan failed (PROVIDER_NETWORK_ERROR)']);
    delete t.live.dropAfter;
    t.live.bSpent = true; // the emergency exit took the coin out
    expect(await t.rescan()).toEqual({ states: both, errors: [] });
    t.vault.assertDepositAllowed('mock-pool:31337');
  });

  it('EP-W07: known limit: an exit that is paid with coins of other amounts leaves its note exiting, and nothing else is lost', async () => {
    const amounts: [bigint, NoteState, NoteState][] = [[400n, 'confirmed', 'exited'], [600n, 'confirmed', 'exited'], [1_000n, 'exiting', 'confirmed']]; // stored, on chain
    const notes = amounts.map(([depositedAmount], i): PoolNote => ({ ...NOTE, noteId: `n${String(i)}`, depositedAmount }));
    const adapter = Object.assign(adapterYielding(...notes.map((n, i) => ({ ...n, state: amounts[i]![2] }))), { spendsByAmount: true });
    const vault = await Vault.create(new MemoryVaultStorage(), 'correct horse battery', KDF);
    for (const [i, n] of notes.entries()) await vault.putNote({ ...n, state: amounts[i]![1] });
    const rep = await recoverNotes([adapter], makeRequest().rootSeed, { chainId: 31337, chain: fakeChainReader(), stealthAddresses: [S1], fromBlock: 0n }, vault);
    expect(rep.errors).toEqual([]);
    expect(rep.recovered.map((n) => n.state)).toEqual(['exited', 'exited', 'exiting']);
  });

  it('EP-W02: an unknown note whose coin was spent does not keep the exiting note open', async () => {
    const t = await swapped({ b: 'exiting' });
    // The scan leaves the exiting note out: the unknown one is stored, but undecided until both are seen.
    t.live.omit = 1;
    expect(await t.rescan()).toEqual({ states: ['pending', 'exiting'], errors: [] });
    delete t.live.omit;
    expect(await t.rescan()).toEqual({ states: ['confirmed', 'exited'], errors: [] });
    expect(await t.rescan()).toEqual({ states: ['confirmed', 'exited'], errors: [] });
  });

  it('EP-W02: a spend without enough confirmations does not finish a note through an unknown one, also on the local chain', async () => {
    const adapter = Object.assign(adapterYielding(), { spendsByAmount: true });
    adapter.recover = async function* (_seed, scan) {
      yield await Promise.resolve<PoolNote>({ ...a, state: (scan.toBlock ?? 100n) >= 100n ? 'exited' : 'confirmed' }); // spent in the head block
      yield { ...NOTE, noteId: 'n2', state: 'confirmed' };
    };
    const { rep, vault } = await recoverWith(adapter, { stored: { ...NOTE, noteId: 'n2', state: 'exiting' } });
    expect(rep.errors).toEqual([]);
    expect((await vault.getNote('n1'))?.state).toBe('pending');
    expect((await vault.getNote('n2'))?.state).toBe('exiting');
  });

  const LEFT = /more unspent coins .* Keep the key .* emergency exit/;

  it('EP-X01: only a scan that can decide the amount again takes back the report of a left coin', async () => {
    const t = await swapped({ a: 'exited', b: 'exited' });
    expect((await t.rescan()).errors).toEqual([expect.stringMatching(LEFT)]);
    const silentHead: ChainReader = { ...fakeChainReader(), getBlockNumber: () => Promise.reject(new Error('offline')) };
    const weak: [name: string, live: { omit?: number; dropAfter?: number }, over: Parameters<typeof t.rescan>[0]][] = [
      ['one address', {}, { stealthAddresses: [S1] }], ['no address', {}, { stealthAddresses: [] }], ['old range', {}, { toBlock: 50n }], ['row left out', { omit: 1 }, {}],
      ['other row left out', { omit: 0 }, {}], ['interrupted', { dropAfter: 1 }, {}], ['row left out after an interrupted scan', { omit: 1 }, {}], ['unknown head', {}, { chain: silentHead }],
    ];
    for (const [name, live, over] of weak) {
      Object.assign(t.live, live);
      expect((await t.rescan(over)).errors, name).toHaveLength(1);
      delete t.live.omit;
      delete t.live.dropAfter;
      expect(t.deposit(), name).toBe('SCOPE_INCOMPLETE');
      expect(await codeOfAsync(t.vault.purgeSigner(S1)), name).toBe('KEY_REQUIRED_FOR_NOTE');
      expect(t.deposit(await Vault.open(t.storage, 'correct horse battery')), name).toBe('SCOPE_INCOMPLETE');
    }
    // A spend in the newest block can still be undone, so it does not take the report back either.
    Object.assign(t.live, { bSpent: true, bSpentAt: 100n });
    expect((await t.rescan()).errors).toEqual([expect.stringMatching(LEFT)]);
    t.live.bSpentAt = 99n;
    expect(await t.rescan()).toEqual({ states: ['exited', 'exited'], errors: [] });
    expect(t.deposit()).toBe('none');
  });

  it('EP-X01: a scan that leaves out an open equal note does not report a left coin', async () => {
    const t = await swapped({ a: 'confirmed', b: 'exited' }); // the exit of b spent the coin of a
    const right = { states: ['confirmed', 'exited'], errors: [] };
    t.live.omit = 0;
    expect(await t.rescan()).toEqual(right);
    delete t.live.omit;
    expect(await t.rescan()).toEqual(right);
    expect(t.vault.heldNotes('mock-pool:31337')).toEqual([]);
    expect(t.deposit()).toBe('none');
  });

  it('EP-X01: each amount is decided for itself', async () => {
    const rows: PoolNote[] = [500n, 700n].map((depositedAmount, i) => ({ ...NOTE, noteId: `n${String(i)}`, depositedAmount, state: 'confirmed' }));
    let shown = rows;
    const adapter = Object.assign(adapterYielding(), { spendsByAmount: true });
    adapter.recover = async function* () { await Promise.resolve(); yield* shown; };
    const vault = await Vault.create(new MemoryVaultStorage(), 'correct horse battery', KDF);
    for (const n of rows) await vault.putNote({ ...n, state: 'exited' });
    const left = async (): Promise<unknown> => {
      const rep = await recoverNotes([adapter], makeRequest().rootSeed, { chainId: 31337, chain: fakeChainReader(), stealthAddresses: [], fromBlock: 0n }, vault);
      return rep.errors.map((e) => e.noteIds);
    };
    expect(await left()).toEqual([['n0', 'n1']]);
    shown = [{ ...rows[0]!, state: 'exited' }]; // the first coin has left; nothing is known about the second one
    expect(await left()).toEqual([['n1']]);
    shown = rows.map((n) => ({ ...n, state: 'exited' }));
    expect(await left()).toEqual([]);
    vault.assertDepositAllowed('mock-pool:31337');
  });

  it('EP-X02: the key of a finished note is kept while its amount still has a coin', async () => {
    const t = await swapped({ a: 'exited', b: 'exited' });
    const D3 = '0x5555555555555555555555555555555555555555';
    await t.vault.putNote({ ...NOTE, noteId: 'n3', depositor: D3, chainId: 11155111, state: 'exited' }); // same amount, other chain
    for (const x of [S1, S2, D3] as const) await t.vault.registerSigner(x, `idx-${x.slice(2, 4)}`);
    const rep = await t.report();
    expect(rep.errors).toEqual([{ routeId: 'mock-pool', message: expect.stringMatching(LEFT) as string, noteIds: ['n1', 'n2'] }]);
    const again = await Vault.open(t.storage, 'correct horse battery');
    const copy = await Vault.importBundle(new MemoryVaultStorage(), await t.vault.exportBundle(), 'correct horse battery');
    for (const v of [t.vault, again, copy]) {
      for (const x of [S1, S2] as const) expect(await codeOfAsync(v.purgeSigner(x))).toBe('KEY_REQUIRED_FOR_NOTE');
      expect(await v.getSignerRef(S2)).toBe('idx-44');
    }
    expect(await codeOfAsync(t.vault.purgeSigner(D3))).toBe('none');
    // An app that marks the scope as complete by hand does not lose the key.
    await t.vault.setScope('mock-pool:31337', 'complete');
    expect(await codeOfAsync(t.vault.purgeSigner(S2))).toBe('KEY_REQUIRED_FOR_NOTE');
    t.live.bSpent = true;
    expect((await t.report()).errors).toEqual([]);
    for (const x of [S1, S2] as const) expect(await codeOfAsync(t.vault.purgeSigner(x))).toBe('none');
    expect(await t.vault.getSignerRef(S2)).toBeUndefined();
  });

  it('EP-X02: the list of held notes is checked when it is written and when it is read', async () => {
    const storage = new MemoryVaultStorage();
    const vault = await Vault.create(storage, 'correct horse battery', KDF);
    for (const bad of [[''], [1], 'n1', null]) expect(await codeOfAsync(vault.setScope('x:1', 'incomplete', '', bad as never)), JSON.stringify(bad)).toBe('INVALID_INPUT');
    expect(vault.heldNotes('x:1')).toEqual([]);
    const ids = ['n1'];
    await vault.setScope('x:1', 'incomplete', 'r', ids);
    ids.push('n2');
    expect(vault.heldNotes('x:1')).toEqual(['n1']);
    await vault.setScope('x:1', 'incomplete', 'other reason');
    expect(vault.heldNotes('x:1')).toEqual(['n1']);
    vault.lock();
    expect(codeOf(() => vault.heldNotes('x:1'))).toBe('VAULT_LOCKED');
  });

  it('EP-X02 EP-X03: records of an earlier version are read, and changed records are refused', async () => {
    const at = async (slotKey: string, logicalKey: string, value: unknown): Promise<string> => {
      const storage = new MemoryVaultStorage();
      const vault = await Vault.create(storage, 'correct horse battery', KDF);
      await (vault as unknown as { putJson(slot: string, key: string, value: unknown): Promise<void> }).putJson(slotKey, logicalKey, value);
      return codeOfAsync(Vault.open(storage, 'correct horse battery').then((v) => v.getNote('n1')));
    };
    const scopes = (entry: object): Promise<string> => at('scopes', 'scopes', { 'x:1': { status: 'complete', reason: '', ...entry } });
    expect(await scopes({})).toBe('none');
    expect(await scopes({ held: ['n1'] })).toBe('none');
    for (const held of ['n1', [''], [1], { 0: 'n1' }]) expect(await scopes({ held }), JSON.stringify(held)).toBe('VAULT_CORRUPT');

    const slotKey = `note:${bytesToHex(sha256(utf8ToBytes('n1'))).slice(0, 40)}`;
    expect(await at(slotKey, 'note:n1', NOTE)).toBe('none');
    expect(await at(slotKey, 'note:n1', { ...NOTE, state: 'exiting', selfSent: true })).toBe('none');
    for (const bad of [{ state: 'exiting', selfSent: false }, { state: 'exiting', selfSent: 1 }, { state: 'confirmed', selfSent: true }, { state: 'exited', selfSent: true }, { state: 'exiting', selfSent: true, more: 1 }]) {
      expect(await at(slotKey, 'note:n1', { ...NOTE, ...bad }), JSON.stringify(bad)).toBe('VAULT_CORRUPT');
    }
  });

  it('EP-X07: a store that cannot list the notes is reported, and nothing is scanned or finished', async () => {
    const t = await swapped({ a: 'exited', b: 'exited' });
    expect((await t.report()).errors[0]?.noteIds).toEqual(['n1', 'n2']);
    const get = t.storage.get.bind(t.storage);
    t.storage.get = (key) => (key === 'idx:notes' ? Promise.reject(new Error('disk key=SECRET')) : get(key));
    expect(await t.report()).toEqual({ recovered: [], errors: [{ routeId: 'mock-pool', message: 'scan failed' }], notices: [] });
    t.storage.get = get;
    expect(t.vault.heldNotes('mock-pool:31337')).toEqual(['n1', 'n2']);
    expect(t.deposit()).toBe('SCOPE_INCOMPLETE');
  });

  it('EP-X07: the addresses of stored notes are scanned even if the caller leaves them out', async () => {
    const t = await swapped({ a: 'exited', b: 'exiting', bSpent: true });
    expect(await t.rescan({ stealthAddresses: [S2] })).toEqual({ states: ['exited', 'exited'], errors: [] });
    const u = await swapped({ a: 'exited', b: 'exiting', bSpent: true });
    expect(await u.rescan({ stealthAddresses: [] })).toEqual({ states: ['exited', 'exited'], errors: [] });
    // Only for routes that settle by amount, and only notes of the same route and chain.
    const seen: string[][] = [];
    const adapter = adapterYielding();
    adapter.recover = async function* (_seed, scan) { await Promise.resolve(); seen.push([...scan.stealthAddresses]); yield* []; };
    const vault = await Vault.create(new MemoryVaultStorage(), 'correct horse battery', KDF);
    await vault.putNote({ ...NOTE, state: 'exited' });
    await vault.putNote({ ...b, chainId: 11155111 });
    await vault.putNote({ ...b, noteId: 'n9', routeId: 'railgun' });
    for (const byAmount of [false, true]) {
      await recoverNotes([Object.assign(adapter, { spendsByAmount: byAmount })], makeRequest().rootSeed, { chainId: 31337, chain: fakeChainReader(), stealthAddresses: [S2], fromBlock: 0n }, vault);
    }
    expect(seen).toEqual([[S2], [S2, S1]]);
  });

  it('EP-X07: an exit that a scan without errors cannot decide is named in a notice, and deposits stay allowed', async () => {
    const t = await swapped({ a: 'exited', b: 'exiting', bSpent: true, omit: 0 }); // the chain no longer returns the finished note
    const notice = { routeId: 'mock-pool', message: expect.stringMatching(/exit stays open/) as string, noteIds: ['n2'] };
    for (let i = 0; i < 2; i++) expect(await t.report()).toMatchObject({ errors: [], notices: [notice] });
    expect(t.deposit()).toBe('none');
    t.live.dropAfter = 0; // a scan with an error says so itself
    expect(await t.report()).toMatchObject({ errors: [{ message: 'scan failed (PROVIDER_NETWORK_ERROR)' }], notices: [] });
    delete t.live.dropAfter;
    delete t.live.omit;
    expect(await t.report()).toMatchObject({ errors: [], notices: [] });
    expect((await t.vault.getNote('n2'))?.state).toBe('exited');

    const none = await swapped({ b: 'exiting', omit: 1 }); // the exiting note itself is missing, next to an unknown note
    expect((await none.report()).notices).toMatchObject([{ noteIds: ['n2'] }]);
    const open = await swapped({ a: 'exited', b: 'exiting' }); // seen and still unspent: not a gap of the scan
    expect((await open.report()).notices).toEqual([]);
    const idle = await swapped({ a: 'exited', b: 'confirmed', omit: 0 }); // no exit waits for an answer
    expect((await idle.report()).notices).toEqual([]);
  });

  it('EP-V08: notes found before a scan error are kept, and the scope stays incomplete', async () => {
    const a = adapterYielding();
    a.recover = async function* () {
      yield { ...NOTE, state: 'confirmed' };
      await Promise.resolve();
      throw new ExternalPoolError('SDK_OUTPUT_REJECTED', 'too many rows');
    };
    const { rep, vault } = await recoverWith(a);
    expect(rep.recovered.map((n) => n.noteId)).toEqual(['n1']);
    expect(rep.errors).toEqual([{ routeId: 'mock-pool', message: 'too many rows' }]);
    expect((await vault.getNote('n1'))?.state).toBe('confirmed');
    expect(codeOf(() => { vault.assertDepositAllowed('mock-pool:31337'); })).toBe('SCOPE_INCOMPLETE');
  });

  it('EP-V09 (EP-R21): foreign error text is replaced by a fixed message', async () => {
    const failing = async (e: Error): Promise<string | undefined> => {
      const a = adapterYielding();
      a.recover = async function* () { yield await Promise.reject<PoolNote>(e); };
      return (await recoverWith(a)).rep.errors[0]?.message;
    };
    expect(await failing(new Error('GET rpc.example.com/v3/SECRETKEY123 failed, words: abandon ability able'))).toBe('scan failed');
    expect(await failing(new Error('fetch failed: rpc.example.com/v3/SECRETKEY123'))).toBe('scan failed (PROVIDER_NETWORK_ERROR)');
    expect(await failing(new ExternalPoolError('STATE_UNAVAILABLE', 'the indexer is offline'))).toBe('the indexer is offline');
  });

  it('EP-R21: secrets and endpoints in a scan error do not reach the report', async () => {
    const vault = await Vault.create(new MemoryVaultStorage(), 'correct horse battery', KDF);
    const a = adapterYielding();
    a.recover = async function* () {
      yield await Promise.reject<PoolNote>(new Error('request to https://rpc.example/v3/SECRETKEY123 failed, privateKey=0xdeadbeef'));
    };
    const rep = await recoverNotes([a], makeRequest().rootSeed, { chainId: 31337, chain: fakeChainReader(), stealthAddresses: [S1], fromBlock: 0n }, vault);
    expect(rep.errors).toHaveLength(1);
    expect(rep.errors[0]?.message).not.toMatch(/SECRETKEY123|deadbeef/);
  });
});

describe('self-sent exit (EP-VAULT-3)', () => {
  const refusals = [{ code: 4001 }, { code: 'ACTION_REJECTED' }, new Error('send failed', { cause: { code: 4001 } }), new Error('a', { cause: new Error('b', { cause: { code: 4001 } }) })];
  const fresh = async (state: NoteState = 'confirmed'): Promise<{ vault: Vault; storage: MemoryVaultStorage; state: () => Promise<NoteState | undefined> }> => {
    const storage = new MemoryVaultStorage();
    const vault = await Vault.create(storage, 'correct horse battery', KDF);
    await vault.putNote({ ...NOTE, state });
    return { vault, storage, state: async () => (await vault.getNote('n1'))?.state };
  };

  it('EP-X03: a self-sent exit that the user refused in the wallet can be taken back, also after a restart and a rescan', async () => {
    for (const refusal of refusals) {
      const t = await fresh();
      expect((await t.vault.startSelfExit('n1')).state).toBe('exiting');
      expect(await codeOfAsync(t.vault.purgeSigner(S1))).toBe('KEY_REQUIRED_FOR_NOTE');
      const adapter = Object.assign(adapterYielding({ ...NOTE, state: 'confirmed' }), { spendsByAmount: true });
      await recoverNotes([adapter], makeRequest().rootSeed, { chainId: 31337, chain: fakeChainReader(), stealthAddresses: [S1], fromBlock: 0n }, t.vault);
      const again = await Vault.open(t.storage, 'correct horse battery');
      expect(await again.cancelSelfExit('n1', refusal)).toEqual({ ...NOTE, state: 'confirmed' });
      expect(await t.state()).toBe('confirmed');
      expect(await codeOfAsync(again.cancelSelfExit('n1', refusal))).toBe('NOTE_STATE'); // once
      expect((await again.startSelfExit('n1')).state).toBe('exiting'); // and it can start again
    }
  });

  it('EP-X03: no other error takes an exit back, because the transaction may have been sent', async () => {
    const t = await fresh();
    await t.vault.startSelfExit('n1');
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const loop: { cause?: unknown } = {};
    loop.cause = loop;
    for (const e of [undefined, null, 4001, '4001', {}, { code: 4900 }, { code: -32000 }, new Error('user rejected the request'), new Error('execution reverted'), new Error('timeout'), { status: 'reverted' }, revoked.proxy, loop]) {
      expect(await codeOfAsync(t.vault.cancelSelfExit('n1', e))).toBe('NOTE_STATE');
      expect(await t.state()).toBe('exiting');
    }
    expect(await codeOfAsync(t.vault.cancelSelfExit('nope', refusals[0]))).toBe('NOTE_NOT_FOUND');
    expect(await codeOfAsync(t.vault.startSelfExit('nope'))).toBe('NOTE_NOT_FOUND');
    expect(await codeOfAsync(t.vault.setState('n1', 'confirmed'))).toBe('NOTE_STATE');
    t.vault.lock();
    expect(await codeOfAsync(t.vault.startSelfExit('n1'))).toBe('VAULT_LOCKED');
    expect(await codeOfAsync(t.vault.cancelSelfExit('n1', refusals[0]))).toBe('VAULT_LOCKED');
  });

  it('EP-X03: an exit that a broadcaster may have, or that is finished, is never taken back', async () => {
    const cancel = (v: Vault): Promise<string> => codeOfAsync(v.cancelSelfExit('n1', refusals[0]));
    for (const state of ['pending', 'exiting', 'exited', 'ragequit', 'lost-sync'] as const) {
      const t = await fresh(state);
      expect(await codeOfAsync(t.vault.startSelfExit('n1')), state).toBe('NOTE_STATE');
      expect(await cancel(t.vault), state).toBe('NOTE_STATE');
      expect(await t.state(), state).toBe(state);
    }
    const t = await fresh();
    expect(await cancel(t.vault)).toBe('NOTE_STATE'); // never started
    await t.vault.startSelfExit('n1');
    await t.vault.cancelSelfExit('n1', refusals[0]);
    await t.vault.setState('n1', 'exiting'); // now through a broadcaster
    expect(await cancel(t.vault)).toBe('NOTE_STATE');
    const u = await fresh();
    await u.vault.startSelfExit('n1');
    await u.vault.setState('n1', 'exited');
    expect(await cancel(u.vault)).toBe('NOTE_STATE');
    expect(await u.state()).toBe('exited');
  });
});

describe('planner', () => {
  const planWith = async (txs: (good: PreparedTx) => PreparedTx[]): Promise<{ code: string; data: string | undefined }> => {
    const ledger = new MockPoolLedger();
    const adapter = new MockPoolAdapter(ledger);
    const build = adapter.prepareEntry.bind(adapter);
    adapter.prepareEntry = async (r, q) => {
      const good = (await build(r, q))[0];
      if (good === undefined) throw new Error('fixture');
      return txs(good);
    };
    const reg = new AdapterRegistry(TESTNET_MANIFEST);
    reg.register(adapter);
    try {
      return { code: 'none', data: (await planRoute(reg, makeRequest(), 'mock-pool')).steps[0]?.tx?.data };
    } catch (e) {
      return { code: e instanceof ExternalPoolError ? e.code : 'RAW', data: undefined };
    }
  };

  it('EP-R22: the plan carries the transaction fields that were checked', async () => {
    for (const after of [2, 1, 3]) {
      let reads = 0;
      let original = '';
      const r = await planWith((good) => {
        original = good.data;
        return [{ ...good, get data() { return ++reads > after ? '0xdeadbeef' : good.data; } }];
      });
      expect(r, `swapped after ${String(after)} reads`).toEqual({ code: 'none', data: original });
    }
  });

  it('EP-V12: the plan carries the quote that was checked, and later changes of the live objects have no effect', async () => {
    const adapter = new MockPoolAdapter(new MockPoolLedger());
    const [quoteEntry, prepareEntry] = [adapter.quoteEntry.bind(adapter), adapter.prepareEntry.bind(adapter)];
    const req = { ...makeRequest() };
    const live: { feeAmount: bigint; creditedAmount: bigint; adapterData: Record<string, string>; fee: { source: string } }[] = [];
    adapter.quoteEntry = async (r) => {
      const q = await quoteEntry(r);
      const own = { ...q, adapterData: { ...q.adapterData }, fee: { ...q.fee } };
      live.push(own);
      return own;
    };
    adapter.prepareEntry = async (r, q) => {
      const txs = await prepareEntry(r, q);
      Object.assign(live[0]!, { feeAmount: 0n, creditedAmount: 12_345n });
      live[0]!.adapterData['x'] = 'changed';
      live[0]!.fee.source = 'changed';
      req.amount = 7n;
      return txs;
    };
    const reg = new AdapterRegistry(TESTNET_MANIFEST);
    reg.register(adapter);
    const plan = await planRoute(reg, req, 'mock-pool');
    expect(plan.quote).toMatchObject({ amount: 1_000_000n, creditedAmount: 1_000_000n, feeAmount: 0n });
    expect(plan.quote?.adapterData).not.toHaveProperty('x');
    expect(plan.quote?.fee.source).not.toBe('changed');
    expect(Object.isFrozen(plan.quote) && Object.isFrozen(plan.quote?.adapterData) && Object.isFrozen(plan.quote?.fee)).toBe(true);
  });

  it('EP-V12: the request is read once, so a change during the health check has no effect', async () => {
    const adapter = new MockPoolAdapter(new MockPoolLedger());
    const req = { ...makeRequest() };
    const health = adapter.health.bind(adapter);
    adapter.health = (...a) => {
      req.amount = 9n;
      return health(...a);
    };
    const reg = new AdapterRegistry(TESTNET_MANIFEST);
    reg.register(adapter);
    expect((await planRoute(reg, req, 'mock-pool')).quote?.amount).toBe(1_000_000n);
  });

  it('EP-V12: a transaction description that is not text is refused', async () => {
    expect((await planWith((good) => [{ ...good, description: { toString: () => 'x' } as never }])).code).toBe('SDK_OUTPUT_REJECTED');
  });

  it('EP-R22: an oversized transaction list is refused', async () => {
    expect((await planWith((good) => Array.from({ length: 17 }, () => ({ ...good, value: 0n })))).code).toBe('SDK_OUTPUT_REJECTED');
  });
});

const revoked = (target: object): never => {
  const p = Proxy.revocable(target, {});
  p.revoke();
  return p.proxy as never;
};

describe('provider capabilities', () => {
  const [usdc] = APPROVED_TESTNET_STABLECOINS;
  const decl = {
    providerId: 'example-provider', chainIds: [11155111], assets: [usdc], custody: 'client-only', qualificationStatus: 'qualified-testnet',
    clientSideSigningOnly: true, supportsIndependentRecovery: true,
  };
  const run = (over: object, approvedAssets: unknown = [usdc]): unknown => {
    const r = verifyProviderCapabilities({ ...decl, ...over } as never, { approvedAssets } as never);
    return r.ok ? 'ok' : r.reasons;
  };

  it('EP-R23: hostile arrays are refused with a reason instead of a throw or an endless loop', () => {
    const endless = (first: unknown): unknown[] =>
      Object.assign([first], {
        *[Symbol.iterator]() {
          for (let i = 0; ; i++) {
            if (i > 1_000) throw new Error('endless');
            yield first;
          }
        },
      });
    expect(run({})).toBe('ok');
    expect(run({ chainIds: revoked([]) })).toEqual(['INVALID_DECLARATION', 'ASSET_INVALID']);
    expect(run({ assets: revoked([]) })).toEqual(['ASSET_INVALID']);
    expect(run({}, revoked([]))).toEqual(['INVALID_DECLARATION']);
    expect(run({ chainIds: endless(11155111) })).toBe('ok'); // indexes are read, not the iterator
    expect(run({ assets: endless(usdc) })).toBe('ok');
    expect(run({ assets: Array.from({ length: 1_000 }, () => usdc) })).toEqual(['ASSET_INVALID']);
    expect(run({ assets: Object.defineProperty([usdc], 0, { get: () => usdc }) })).toEqual(['ASSET_INVALID']);
    expect(run({ chainIds: new Array(1) })).toEqual(['INVALID_DECLARATION', 'ASSET_INVALID']);
  });

  it('EP-V10: anything but an absent or false private-key relay is a custody violation', () => {
    expect(run({ requiresRelayedPrivateKey: false })).toBe('ok');
    for (const v of [true, 'yes', 1, 0, null, {}]) expect(run({ requiresRelayedPrivateKey: v }), JSON.stringify(v)).toEqual(['CUSTODY_VIOLATION']);
  });

  it('EP-R27: an async signature check is refused and leaves no unhandled rejection', async () => {
    const seen: unknown[] = [];
    const onRejection = (e: unknown): void => { seen.push(e); };
    process.on('unhandledRejection', onRejection);
    try {
      const quote: ProviderQuoteTerms = {
        providerId: 'example-provider', chainId: 31337, asset: usdc!.address, grossAmount: 100n, feeAmount: 1n, netAmount: 99n, maxFeeBps: 100, expiresAt: 2_000,
        quoteDigest: `0x${'ab'.repeat(32)}`,
      };
      const consent: ExplicitProviderConsent = { ...quote, acknowledged: true, signature: '0x1234' };
      const verifySignature = (() => Promise.reject(new Error('late'))) as never;
      expect(codeOf(() => verifyProviderConsent(quote, consent, { nowSeconds: 1, maxAllowedFeeBps: 100, verifySignature }))).toBe('ACK_REQUIRED');
      await new Promise((r) => setTimeout(r, 10));
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });
});

describe('settlement state machine', () => {
  const A: Hex = `0x${'aa'.repeat(32)}`;
  const B: Hex = `0x${'bb'.repeat(32)}`;
  const state = (phase: SettlementReconciliationState['phase'], depositTxHash: unknown, withdrawalTxHash: unknown): SettlementReconciliationState => ({
    ...createSettlementState('a1'), phase, depositTxHash: depositTxHash as Hex, withdrawalTxHash: withdrawalTxHash as Hex,
    settled: phase === 'reconciled', requiresReconciliation: phase.endsWith('uncertain'),
  });

  it('EP-R24: a stored state whose hashes contradict its phase is refused', () => {
    const bad: [SettlementReconciliationState['phase'], unknown, unknown][] = [
      ['deposit-prepared', A, null], ['deposit-prepared', null, B], ['deposit-submitted', null, null], ['deposit-uncertain', null, B],
      ['deposit-confirmed', null, null], ['deposit-confirmed', A, B], ['withdrawal-prepared', null, null], ['withdrawal-prepared', A, B],
      ['withdrawal-submitted', A, null], ['withdrawal-uncertain', null, B], ['withdrawal-confirmed', A, null], ['withdrawal-confirmed', A, A],
      ['reconciled', null, null], ['deposit-submitted', '0x12', null], ['deposit-submitted', undefined, null], ['deposit-submitted', A.toUpperCase(), null],
    ];
    for (const [phase, d, w] of bad) {
      expect(codeOf(() => canAttemptSubmission(state(phase, d, w))), `${phase} ${String(d)} ${String(w)}`).toBe('INVALID_INPUT');
      expect(codeOf(() => reduceSettlementState(state(phase, d, w), { type: 'WITHDRAWAL_PREPARED' })), phase).toBe('INVALID_INPUT');
    }
    const good: typeof bad = [
      ['deposit-prepared', null, null], ['deposit-submitted', A, null], ['deposit-uncertain', null, null], ['deposit-uncertain', A, null], ['deposit-confirmed', A, null],
      ['withdrawal-prepared', A, null], ['withdrawal-submitted', A, B], ['withdrawal-uncertain', A, null], ['withdrawal-uncertain', A, B], ['withdrawal-confirmed', A, B], ['reconciled', A, B],
    ];
    for (const [phase, d, w] of good) expect(canAttemptSubmission(state(phase, d, w)), phase).toBe(phase.endsWith('prepared'));
  });

  it('EP-R24: states and events are read once and only as plain data', () => {
    const base = state('withdrawal-confirmed', A, B);
    let reads = 0;
    const moving = { ...base, get phase() { return ++reads > 3 ? 'withdrawal-prepared' : 'withdrawal-confirmed'; } } as never;
    expect(codeOf(() => canAttemptSubmission(moving))).toBe('INVALID_INPUT');
    expect(codeOf(() => canAttemptSubmission({ ...base, extra: 1 } as never))).toBe('INVALID_INPUT');
    expect(codeOf(() => canAttemptSubmission(revoked({})))).toBe('INVALID_INPUT');
    expect(codeOf(() => reduceSettlementState(base, revoked({})))).toBe('INVALID_INPUT');
    expect(codeOf(() => reduceSettlementState(base, { get type() { return 'MARK_RECONCILED'; }, journalSynced: true } as never))).toBe('INVALID_INPUT');
    expect(reduceSettlementState(base, { type: 'MARK_RECONCILED', journalSynced: true })).toMatchObject({ phase: 'reconciled', settled: true });
  });
});

describe('error redaction', () => {
  it('EP-R25: a refused or reverted request is never marked as retryable because of digits or words in its text', () => {
    for (const message of [
      'execution reverted: 0x4290000000', 'execution reverted at block 1429077', 'user rejected the request after 15030 ms', 'denied: account 5025', 'transaction reverted, network fee kept', 'request rejected: offline signing disabled',
    ]) {
      expect(redactProviderError(new Error(message)), message).toMatchObject({ code: 'PROVIDER_REJECTED', retryable: false });
    }
    expect(redactProviderError(new Error('block 1429077 not found'))).toMatchObject({ code: 'UNKNOWN_PROVIDER_ERROR', retryable: false });
    expect(redactProviderError(new Error('HTTP 429'))).toMatchObject({ code: 'PROVIDER_RATE_LIMITED', retryable: true });
    expect(redactProviderError(new Error('HTTP 503 from upstream'))).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', retryable: true });
  });

  it('EP-R25: hostile error objects do not make the redactor throw', () => {
    const trap = new Proxy({}, { getPrototypeOf: () => { throw new Error('trap'); } });
    for (const e of [revoked({}), trap]) expect(redactProviderError(e)).toMatchObject({ code: 'UNKNOWN_PROVIDER_ERROR', retryable: false });
  });

  it('EP-R26: quoted, multi-word and bearer secrets are removed from diagnostic text', () => {
    const words = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
    const cases = [
      '{"password":"hunter2 and more","id":7}', "password = 'correct horse battery'", `mnemonic: ${words}`, `could not open wallet ${words}`,
      'Authorization: Bearer abcDEF123456.xyz', 'privateKey=hunter2abc', '"spendingKey": "hunter2abc"', `viewing_key ${'ab'.repeat(20)}`,
      '0zk1qyqqqhunter2qqqqqqqqqqqq', 'seed phrase: correct horse battery staple',
    ];
    for (const c of cases) {
      expect(redactSensitiveText(c), c).not.toMatch(/hunter2|horse|battery|abandon|accident|abcDEF|abab/);
    }
    expect(redactSensitiveText('engine offline')).toBe('engine offline');
    expect(redactSensitiveText('mock indexer is offline')).toBe('mock indexer is offline');
  });

  it('EP-V07 (EP-R25): a refusal wins over the HTTP status and over words in the text', () => {
    const refused = [
      { status: 503, message: 'RPC Request failed. Details: execution reverted' }, { status: 429, message: 'request rejected' }, { code: 4001, message: 'Request cancelled, network unchanged' },
      { code: 4001 }, { code: 'ACTION_REJECTED', message: 'network' }, new Error('User declined; fetch failed is not the cause'), new Error('user canceled the network switch'),
      new Error('timeout while sending', { cause: { code: 4001 } }), new Error('fetch failed', { cause: new Error('execution reverted') }),
      Object.assign(new Error('timed out'), { name: 'ContractFunctionRevertedError' }),
    ];
    for (const e of refused) expect(redactProviderError(e), JSON.stringify(e)).toMatchObject({ code: 'PROVIDER_REJECTED', retryable: false });
    expect(redactProviderError(new Error('transaction failed: network fee too low'))).toMatchObject({ code: 'UNKNOWN_PROVIDER_ERROR', retryable: false });
    for (const m of ['fetch failed', 'Failed to fetch', 'Network request failed', 'NetworkError when attempting to fetch resource.', 'network error', 'socket hang up']) {
      expect(redactProviderError(new Error(m)), m).toMatchObject({ code: 'PROVIDER_NETWORK_ERROR', retryable: true });
    }
    for (const e of [{ code: 'NETWORK_ERROR' }, new Error('could not detect network (code=NETWORK_ERROR)')]) {
      expect(redactProviderError(e)).toMatchObject({ code: 'PROVIDER_NETWORK_ERROR', retryable: true });
    }
    expect(redactProviderError({ status: 503, message: 'busy' })).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', retryable: true });
    const loop: { cause?: unknown } = {};
    loop.cause = loop;
    expect(redactProviderError(loop)).toMatchObject({ code: 'UNKNOWN_PROVIDER_ERROR' });
  });

  it('EP-V09 (EP-R26): wallet phrases in other shapes, endpoints without a scheme and spoken secrets are removed', () => {
    const w = 'abandon ability able about above absent absorb abstract absurd abuse access accident'.split(' ');
    const shapes = [
      JSON.stringify({ mnemonic: w }), JSON.stringify({ mnemonic: w }, null, 4), `mnemonic: ${w.join(', ')}`, w.map((x, i) => `${String(i + 1)}. ${x}`).join(' '), w.map((x) => x[0]!.toUpperCase() + x.slice(1)).join(' '),
      w.join(' ').toUpperCase(), w.join('-'), w.join(';'), w.join('\n'),
      'request to rpc.example.com/v3/hunter2KEY failed', 'rpc.example.com:8545/hunter2KEY', '10.0.0.1:8545/hunter2KEY', 'localhost:8545/hunter2KEY',
      'passphrase is hunter2hunter2', 'the private key is hunter2', 'password was "hunter2 and more"',
    ];
    for (const c of shapes) expect(redactSensitiveText(c), c).not.toMatch(/hunter2|aband|abil|absor|abuse|access|accid/i);
    for (const keep of ['the Railgun scanShields call failed', 'adapter yielded a mismatched recovered note', 'root seed is unavailable']) expect(redactSensitiveText(keep)).toBe(keep);
    for (const slow of ['abc '.repeat(1_024), `${'abc '.repeat(10)}abcdefghi `.repeat(90), 'a.'.repeat(2_048), 'a-'.repeat(2_048), 'password is '.repeat(340)]) {
      const t0 = performance.now();
      redactSensitiveText(slow);
      expect(performance.now() - t0, slow.slice(0, 12)).toBeLessThan(500);
    }
  });

  it('EP-W06: invisible characters and long runs of whitespace do not hide a secret from the patterns', () => {
    const w = 'abandon ability able about above absent absorb abstract absurd abuse access accident'.split(' ');
    const gaps = ['\u200b', '\u200b\u200b', '\u200c', '\u200d', '\u2060', '\u00ad', '\ufeff', '\u202e', '\u0000', '\u0007', '\u3164', '\u{e0020}', '\u00a0', ' '.repeat(40), '\t\t\r\n'.repeat(9), ' \u200b '.repeat(9)];
    for (const gap of gaps) {
      const shapes = [
        w.join(gap), `mnemonic:${gap}${w.join(gap)}`, `password${gap}:${gap}hunter2`, `passphrase${gap}is${gap}hunter2hunter2`, `Bearer${gap}hunter2hunter2`,
        `GET${gap}rpc.example.com/v3/hunter2KEY${gap}failed`, `sent${gap}0x${'ab'.repeat(20)}${gap}to`, `paid 1234567${gap}wei`,
      ];
      for (const c of shapes) expect(redactSensitiveText(c), JSON.stringify(c)).not.toMatch(/hunter2|aband|abil|absor|abuse|access|accid|abab|1234567/i);
    }
    expect(redactSensitiveText(JSON.stringify(w, null, 24))).not.toMatch(/aband|accid/); // deep indentation
    expect(redactSensitiveText('engine\u200b\u200boffline\n\n  now')).toBe('engine offline now');
    // A cut inside a run of joined words leaves no half of a secret behind.
    expect(redactSensitiveText(`${' '.repeat(4_070)}token=s3cr3t\u200bs3cr3t\u200b${'s3cr3t'.repeat(9)}`)).not.toContain('s3cr3t');
    // An endpoint ends at a visible gap only, so the rest of its key goes too.
    for (const url of ['https://rpc.example.com/v3/ab\u200bhunter2KEY', 'rpc.example.com/v3/ab\u200bhunter2KEY']) expect(redactSensitiveText(`GET ${url} failed`)).toBe('GET [redacted-url] failed');
    for (const slow of ['\u200b'.repeat(4_096), 'abc\u200b'.repeat(1_024), `abc${' '.repeat(30)}`.repeat(120)]) {
      const t0 = performance.now();
      redactSensitiveText(slow);
      expect(performance.now() - t0).toBeLessThan(500);
    }
  });

  it('EP-X06: an invisible character inside an endpoint, a name or a value does not save the secret next to it', () => {
    const K = 'hunter2KEY';
    for (const z of ['\u200b', '\u200c', '\u200d', '\u2060', '\ufeff', '\u00ad', '\u202e', '\u0000', '\u180e', '\u{e0020}', '\u200b\ufeff', '\u4f8b', '\u00a0', '\u2003']) {
      const shapes = [
        `https://rpc.example.com/v3/ab${z}${K}`, `rpc.example.com/v3/ab${z}${K}`, `rpc.example${z}.com/v3/${K}`, `rpc.example.${z}com/v3/${K}`, `rpc.example.com${z}/v3/${K}`, `rpc.example.com/${z}v3/${K}`,
        `ht${z}tps://node/${K}`, `https:${z}//node/${K}`, `https://${z}node/${K}`, `https://no${z}de/${K}`, `sent${z}https://node/${K}`, `https://${z}.jp/${K}`,
        `pass${z}word: ${K}`, `password${z}:${z}${K}`, `Bea${z}rer ${K}${K}`, `pass${z}phrase is ${K}`,
        // What follows an endpoint keeps its own name.
        `https://node/x${z}password: ${K}`, `https://node/x${z}passphrase is ${K}`, `https://node/x${z}Bearer ${K}${K}`,
      ];
      for (const c of shapes) expect(redactSensitiveText(`GET ${c} failed`), JSON.stringify(c)).not.toMatch(/hunter2|KEY/);
      expect(redactSensitiveText(`0x${'ab'.repeat(10)}${z}${'ab'.repeat(10)} sent`)).toBe('[redacted-hex] sent');
      const w = 'abandon ability able about above absent absorb abstract absurd abuse access accident'.split(' ');
      expect(redactSensitiveText(w.map((x) => `${x[0]!}${z}${x.slice(1)}`).join(' '))).toBe('[redacted-secret]');
      expect(redactSensitiveText(`https://node/x${z}${w.join(' ')}`)).toMatch(/^\[redacted-(?:url|secret)\]$/);
    }
    // Only a normal space, tab or line break ends an endpoint.
    for (const gap of [' ', '\t', '\r\n', '\ufeff \u200b']) expect(redactSensitiveText(`GET https://node/${K}${gap}failed`), JSON.stringify(gap)).toBe('GET [redacted-url] failed');
    expect(redactSensitiveText('caf\u00e9 engine\ufeff offline')).toBe('caf engine offline');
  });

  it('EP-R26: huge input is cut before it is searched, without leaving a partial secret', () => {
    const huge = `${'x '.repeat(2_000)}token=${'s3cr3t'.repeat(200_000)}`;
    const t0 = performance.now();
    expect(redactSensitiveText(huge)).not.toContain('s3cr3t');
    expect(performance.now() - t0).toBeLessThan(500);
    expect(redactSensitiveText(`${' '.repeat(4_090)}s3cr3tvalue`)).toBe('');
  });
});
