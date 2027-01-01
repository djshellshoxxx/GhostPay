/** Recovery without log scans: the ASP's deposit list only locates transactions, the chain says what happened. */
import {
  D1, D2, S1, MemoryVaultStorage, Vault, makeSigner, recoverNotes, type PoolNote,
} from '@ghostpay/external-pools';
import { decodeEventLog, toFunctionSelector, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { poolAbi } from './abi.js';
import { decodeNoteData, type PrivacyPoolsDeps } from './adapter.js';
import { POOL, TOKEN_POOL, type PoolEnv } from './fakes.testutil.js';
import { rig, type Rig } from './harness.testutil.js';
import type { AspDeposit } from './types.js';

const KDF = { N: 1 << 14, r: 8, p: 1 };
const nullifierHashesSelector = toFunctionSelector('nullifierHashes(uint256)');

/** What an honest ASP would list, derived from the chain's logs. */
function listed(env: PoolEnv, scope: bigint): AspDeposit[] {
  const pool = scope === 111n ? POOL : TOKEN_POOL;
  const out: AspDeposit[] = [];
  for (const l of env.logs.filter((x) => x.address === pool)) {
    try {
      const ev = decodeEventLog({ abi: poolAbi, eventName: 'Deposited', data: l.data, topics: l.topics as [Hex, Hex] });
      out.push({ precommitment: ev.args._precommitmentHash, txHash: l.transactionHash!, reviewStatus: 'approved' });
    } catch {
      // another event
    }
  }
  return out;
}

interface Setup { r: Rig; asked: bigint[]; edit: { list: (d: AspDeposit[]) => AspDeposit[]; down: boolean } }
function setup(deps: (r: () => Rig) => Partial<PrivacyPoolsDeps> = () => ({})): Setup {
  const edit: Setup['edit'] = { list: (d) => d, down: false };
  const asked: bigint[] = [];
  const holder: { r?: Rig } = {};
  const get = (): Rig => holder.r!;
  holder.r = rig({
    deps: {
      history: {
        getDeposits: (_c, scope) => {
          asked.push(scope);
          return edit.down ? Promise.reject(new Error('asp down')) : Promise.resolve(edit.list(listed(get().env, scope)));
        },
      },
      ...deps(get),
    },
  });
  return { r: holder.r, asked, edit };
}

const scan = (r: Rig, over: Partial<Parameters<Rig['adapter']['recover']>[1]> = {}): Parameters<Rig['adapter']['recover']>[1] =>
  ({ chainId: 31337, chain: r.env.reader(), stealthAddresses: [S1], fromBlock: 0n, ...over });

async function recovered(r: Rig, over: Partial<Parameters<Rig['adapter']['recover']>[1]> = {}): Promise<PoolNote[]> {
  const out: PoolNote[] = [];
  for await (const n of r.adapter.recover(r.req.rootSeed, scan(r, over))) out.push(n);
  return out;
}

/** One note of each final state: relayed exit, ragequit, untouched. */
async function threeNotes(r: Rig): Promise<{ exited: PoolNote; quit: PoolNote; kept: PoolNote }> {
  const exited = await r.enter();
  const quit = await r.enter();
  const kept = await r.enter();
  await r.adapter.executeExit(exited, await r.adapter.quoteExit(exited, { destination: D1 }), r.transport);
  const [tx] = await r.adapter.prepareEmergencyExit(quit);
  r.env.execute(tx!);
  return { exited, quit, kept };
}

const byId = (notes: readonly PoolNote[]): Record<string, string> => Object.fromEntries(notes.map((n) => [n.noteId, n.state]));
const expected = (n: Awaited<ReturnType<typeof threeNotes>>): Record<string, string> =>
  ({ [n.exited.noteId]: 'exited', [n.quit.noteId]: 'ragequit', [n.kept.noteId]: 'confirmed' });

describe('recovery from the ASP deposit list', () => {
  it('rebuilds the same notes and states without scanning logs', async () => {
    const { r, asked } = setup();
    const notes = await threeNotes(r);
    const before = r.env.logCalls;
    const vault = await Vault.create(new MemoryVaultStorage(), 'correct horse battery', KDF);
    const rep = await recoverNotes([r.adapter], r.req.rootSeed, scan(r), vault);
    expect(rep.errors).toEqual([]);
    expect(byId(await vault.listNotes())).toEqual(expected(notes));
    // Only the state-leaf read scans (no indexer here); no scan looks for this user's deposits.
    expect(r.env.logCalls - before).toBeLessThanOrEqual(2);
    expect(asked).toEqual([111n, 222n]);
    const rc = (await vault.getNote(notes.kept.noteId))!;
    expect(decodeNoteData(rc.adapterData)).toEqual(decodeNoteData(notes.kept.adapterData));
    expect(rc).toMatchObject({ depositTx: notes.kept.depositTx, depositBlock: notes.kept.depositBlock, depositor: S1 });
  });

  it('needs no logs at all with a current indexer, and never asks the RPC about an exited note', async () => {
    const { r } = setup((get) => ({ stateSource: { getStateLeaves: () => Promise.resolve([...get().env.leaves[POOL.toLowerCase()]!]) } }));
    const notes = await threeNotes(r);
    const before = r.env.logCalls;
    const reads = r.env.calls.length;
    expect(byId(await recovered(r))).toEqual(expected(notes));
    expect(r.env.logCalls).toBe(before);
    const nullifierReads = r.env.calls.slice(reads).filter((c) => c.endsWith(nullifierHashesSelector));
    // ragequit and untouched only (the ragequit one is read once)
    expect(nullifierReads).toHaveLength(2);
  });

  it('does not call a withdrawal a ragequit because the indexer lags behind', async () => {
    const lagging: { leaves: bigint[] } = { leaves: [] };
    const { r } = setup(() => ({ stateSource: { getStateLeaves: () => Promise.resolve(lagging.leaves) } }));
    const note = await r.enter();
    lagging.leaves = [...r.env.leaves[POOL.toLowerCase()]!];
    // the chain gets the change commitment; the indexer does not yet
    await r.adapter.executeExit(note, await r.adapter.quoteExit(note, { destination: D1 }), r.transport);
    expect(byId(await recovered(r))).toEqual({ [note.noteId]: 'exited' });
  });

  it('finds a deposit the ASP has not listed yet, or listed with a wrong transaction, by scanning newest first', async () => {
    for (const list of [
      (d: AspDeposit[]) => d.slice(0, -1),
      (d: AspDeposit[]) => d.map((x, i) => (i === d.length - 1 ? { ...x, txHash: d[0]!.txHash } : x)),
    ]) {
      const { r, edit } = setup();
      const a = await r.enter();
      r.env.block += 50_000n;
      const b = await r.enter();
      edit.list = list;
      const ranges: bigint[] = [];
      const reader = r.env.reader();
      const spy = { ...reader, getLogs: (...args: Parameters<typeof reader.getLogs>) => { ranges.push(args[1].fromBlock); return reader.getLogs(...args); } };
      expect(byId(await recovered(r, { chain: spy }))).toEqual({ [a.noteId]: 'confirmed', [b.noteId]: 'confirmed' });
      expect(ranges).toHaveLength(1); // the newest chunk was enough
    }
  });

  it('keeps scanning after deposits it was not asked about', async () => {
    const { r } = setup();
    await r.enter(); // from S1, but the scan only asks for D2
    expect(await recovered(r, { stealthAddresses: [D2] })).toEqual([]);
    const mine = await r.enter({ stealth: { address: D2, signer: makeSigner(D2) } });
    expect((await recovered(r, { stealthAddresses: [D2] })).map((n) => n.noteId)).toEqual([mine.noteId]);
  });

  it('respects the requested block range', async () => {
    const { r } = setup();
    const note = await r.enter();
    expect(await recovered(r, { fromBlock: note.depositBlock + 1n })).toEqual([]);
    expect(await recovered(r, { toBlock: note.depositBlock - 1n })).toEqual([]);
  });

  it('ignores a Deposited log emitted by another contract in the listed transaction', async () => {
    const { r } = setup();
    const note = await r.enter();
    const real = r.env.logs.filter((l) => l.address === POOL);
    r.env.logs = [...real.map((l) => ({ ...l, address: D2 })), ...r.env.logs];
    const out = await recovered(r);
    expect(out.map((n) => n.noteId)).toEqual([note.noteId]);
  });

  it('falls back to the log scan when the ASP is down', async () => {
    const { r, edit } = setup();
    const notes = await threeNotes(r);
    edit.down = true;
    expect(byId(await recovered(r))).toEqual(expected(notes));
  });

  it('falls back to newest-first log scan when getTransactionLogs rejects (pruned or bad ASP txHash)', async () => {
    const { r } = setup();
    const notes = await threeNotes(r);
    const reader = r.env.reader();
    const flaky = {
      ...reader,
      getTransactionLogs: () => Promise.reject(new Error('receipt pruned')),
    };
    expect(byId(await recovered(r, { chain: flaky }))).toEqual(expected(notes));
  });

  it('falls back to newest-first log scan when the ASP-pointed transaction contains a malformed Deposited log from the pool', async () => {
    const { r, edit } = setup();
    const note = await r.enter();
    const badTx = `0x${'d'.repeat(64)}` as Hex;
    const realLog = r.env.logs.find((l) => l.address === POOL)!;
    edit.list = (d) => d.map((x) => ({ ...x, txHash: badTx }));
    const reader = r.env.reader();
    const withMalformed = {
      ...reader,
      getTransactionLogs: (_chainId: number, txHash: string) => txHash === badTx
        ? Promise.resolve([{ ...realLog, transactionHash: badTx, data: '0x' as Hex, topics: [realLog.topics[0]!] as [Hex] }])
        : reader.getTransactionLogs(_chainId, txHash),
    };
    expect(byId(await recovered(r, { chain: withMalformed }))).toEqual({ [note.noteId]: 'confirmed' });
  });
});

describe('a used deposit that cannot be attributed', () => {
  it.each([
    ['with the deposit list', (): Rig => setup().r],
    ['from logs alone', (): Rig => rig()],
  ])('is reported rather than passed over %s', async (_name, make) => {
    const r = make();
    await r.enter();
    const reported: bigint[] = [];
    const found: PoolNote[] = [];
    for await (const n of r.adapter.recover(r.req.rootSeed, scan(r, { stealthAddresses: [D2] }), (p) => reported.push(p))) found.push(n);
    expect(found).toEqual([]);
    expect(reported).toHaveLength(1);
    expect(r.env.used.has(reported[0]!)).toBe(true);
  });
});
