/** Recovery from the seed, the deposit list and contract state: no log or receipt is read. */
import { D1, S1, findEntry, makeSeed, type PoolNote } from '@ghostpay/external-pools';
import { describe, expect, it } from 'vitest';
import { decodeNoteData, type PrivacyPoolsDeps } from './adapter.js';
import { withEntropy } from './derive.js';
import { POOL } from './fakes.testutil.js';
import { rig, type Rig, TOKEN_ASSET } from './harness.testutil.js';
import { depositId } from './journal.js';
import { recoverFromState } from './state-recovery.js';
import type { PpChainReader } from './types.js';

/** The same rig, but any log or receipt read fails the test. */
function blind(r: Rig, over: Partial<PrivacyPoolsDeps> = {}): PrivacyPoolsDeps {
  const forbidden = (): never => {
    throw new Error('recovery read a log');
  };
  const chain: PpChainReader = { ...r.env.reader(), getLogs: forbidden, getTransactionLogs: forbidden };
  return { ...r.deps, chain, history: r.env, stateSource: r.env, ...over };
}
const recover = (r: Rig, over: Partial<PrivacyPoolsDeps> = {}) => recoverFromState(blind(r, over), r.req.rootSeed, 31337);
const states = (notes: readonly PoolNote[]): Record<string, string> =>
  Object.fromEntries(notes.map((n) => [String(decodeNoteData(n.adapterData).commitment), n.state]));
const key = (n: PoolNote): string => String(decodeNoteData(n.adapterData).commitment);
const exit = async (r: Rig, n: PoolNote): Promise<void> => {
  await r.adapter.executeExit(n, await r.adapter.quoteExit(n, { destination: D1 }), r.transport);
};
const quit = async (r: Rig, n: PoolNote): Promise<void> => {
  const [tx] = await r.adapter.prepareEmergencyExit(n);
  r.env.execute(tx!);
};
/** The precommitment of the note at `index` of the native pool. */
const preOf = (r: Rig, index: number): bigint =>
  withEntropy(r.req.rootSeed, (e) => r.env.crypto.depositSecrets(e, 111n, BigInt(index)).precommitment);

describe('log-free recovery', () => {
  it('rebuilds notes of both pools with their chain state, and the same note data as at entry', async () => {
    const r = rig();
    const exited = await r.enter();
    const quitted = await r.enter();
    const kept = await r.enter();
    const token = await r.enter({ asset: TOKEN_ASSET });
    await exit(r, exited);
    await quit(r, quitted);

    const out = await recover(r);
    expect(out.unverified).toEqual([]);
    expect(states(out.notes)).toEqual({ [key(exited)]: 'exited', [key(quitted)]: 'ragequit', [key(kept)]: 'confirmed', [key(token)]: 'confirmed' });
    const again = out.notes.find((n) => key(n) === key(kept))!;
    expect(decodeNoteData(again.adapterData)).toEqual(decodeNoteData(kept.adapterData));
    expect(again).toMatchObject({ chainId: 31337, asset: 'native', depositor: S1, depositedAmount: kept.depositedAmount, depositTx: kept.depositTx, depositBlock: 0n });
    expect(again.noteId).toBe(depositId(31337, preOf(r, 2)));
    expect(out.notes.find((n) => key(n) === key(token))!.asset).toBe(TOKEN_ASSET);
  });

  it('gives a recovered note everything an exit needs', async () => {
    const r = rig();
    await r.enter();
    const [note] = (await recover(r)).notes;
    await exit(r, note!);
    expect(await r.adapter.noteState(note!)).toBe('exited');
  });

  it('works from the seed alone: another seed finds nothing', async () => {
    const r = rig();
    await r.enter();
    expect((await recoverFromState(blind(r), makeSeed(9), 31337)).notes).toEqual([]);
  });

  it('reports a used deposit the list does not have, instead of dropping it, and keeps looking', async () => {
    const r = rig();
    await r.enter();
    const second = await r.enter();
    r.env.editDeposits = (d) => d.slice(1);
    const out = await recover(r);
    expect(out.unverified).toEqual([preOf(r, 0)]);
    expect(out.notes.map(key)).toEqual([key(second)]);
  });

  it.each([
    ['a wrong amount', (v: bigint) => v + 1n],
    ['no amount', () => undefined],
    ['an amount no pool accepts', () => 1n << 128n],
  ])('does not accept %s from the list', async (_n, value) => {
    const r = rig();
    await r.enter();
    r.env.editDeposits = (d) => d.map((x) => {
      const v = value(x.value!);
      return { precommitment: x.precommitment, txHash: x.txHash, reviewStatus: x.reviewStatus, ...(v === undefined ? {} : { value: v }) };
    });
    const out = await recover(r);
    expect(out.notes).toEqual([]);
    expect(out.unverified).toEqual([preOf(r, 0)]);
  });

  it('refuses state leaves the pool does not accept, without losing the other pool', async () => {
    const r = rig();
    await r.enter();
    const token = await r.enter({ asset: TOKEN_ASSET });
    r.env.indexerLeaves = [1n, 2n];
    const out = await recover(r);
    expect(out.notes.map(key)).toEqual([key(token)]);
    expect(out.failures).toEqual([{ asset: 'native', message: 'state leaves do not match a recent on-chain root; retry' }]);
  });

  it('refuses to search a pool with an absurd number of deposits', async () => {
    const r = rig();
    await r.enter();
    r.env.nonces[POOL.toLowerCase()] = 1n << 21n;
    const out = await recover(r);
    expect(out.failures).toEqual([{ asset: 'native', message: 'the pool has too many deposits to search' }]);
  });

  it('reports a list outage for every pool, as printable text', async () => {
    const r = rig();
    const out = await recover(r, { history: { getDeposits: () => Promise.reject(new Error('asp\u0007 down')) } });
    expect(out.notes).toEqual([]);
    expect(out.failures.map((f) => f.message)).toEqual(['asp? down', 'asp? down']);
  });

  it('does not call a spent note a ragequit from a lagging tree', async () => {
    const r = rig();
    const note = await r.enter();
    r.env.indexerLeaves = [...r.env.leaves[POOL.toLowerCase()]!];
    await exit(r, note);
    const out = await recover(r);
    expect(out.notes).toEqual([]);
    expect(out.unverified).toEqual([preOf(r, 0)]);
  });

  it('crosses a gap of unused indexes and stops after five', async () => {
    const r = rig({ deps: { startIndex: 4, maxProbes: 16 } });
    const near = await r.enter();
    expect((await recover(r)).notes.map(key)).toEqual([key(near)]);
    const far = rig({ deps: { startIndex: 5, maxProbes: 16 } });
    await far.enter();
    expect((await recover(far)).notes).toEqual([]);
  });

  it('marks a deposit whose depositor the pool does not record', async () => {
    const r = rig();
    await r.enter();
    r.env.depositors.clear();
    expect((await recover(r)).unverified).toEqual([preOf(r, 0)]);
  });

  it.each([
    ['history', 'ASP_UNAVAILABLE'],
    ['stateSource', 'STATE_UNAVAILABLE'],
  ] as const)('needs a %s', async (dep, code) => {
    const r = rig();
    await expect(recover(r, { [dep]: undefined })).rejects.toMatchObject({ code });
  });

  it('refuses an unverified manifest and a chain without one', async () => {
    const r = rig();
    await expect(recoverFromState(blind(r), r.req.rootSeed, 84532)).rejects.toMatchObject({ code: 'ROUTE_NOT_AVAILABLE' });
    const entry = findEntry(r.deps.manifest, 'privacy-pools', 31337)!;
    const unverified = { ...r.deps.manifest, entries: [{ ...entry, status: 'unverified' as const }] };
    await expect(recover(r, { manifest: unverified })).rejects.toMatchObject({ code: 'POOL_NOT_ACTIVE' });
  });
});
