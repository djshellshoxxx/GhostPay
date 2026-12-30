/** D8: what a note is, from chain evidence alone. */
import { D1, type PoolNote } from '@ghostpay/external-pools';
import { describe, expect, it } from 'vitest';
import { decodeNoteData } from './adapter.js';
import { POOL } from './fakes.testutil.js';
import { rig, type Rig } from './harness.testutil.js';

const leavesOf = (r: Rig): bigint[] => r.env.leaves[POOL.toLowerCase()]!;
/** A rig whose indexer serves `served()`, by default the pool's tree. */
function indexed(): { r: Rig; frozen: { leaves?: bigint[] } } {
  const frozen: { leaves?: bigint[] } = {};
  const holder: { r?: Rig } = {};
  holder.r = rig({ deps: { stateSource: { getStateLeaves: () => Promise.resolve([...(frozen.leaves ?? leavesOf(holder.r!))]) } } });
  return { r: holder.r, frozen };
}
const exit = async (r: Rig, note: PoolNote): Promise<void> => {
  await r.adapter.executeExit(note, await r.adapter.quoteExit(note, { destination: D1 }), r.transport);
};
const quit = async (r: Rig, note: PoolNote): Promise<void> => {
  const [tx] = await r.adapter.prepareEmergencyExit(note);
  r.env.execute(tx!);
};

describe('noteState', () => {
  it.each([['without an indexer', () => rig()], ['with an indexer', () => indexed().r]] as const)('follows a note %s', async (_n, make) => {
    const r = make();
    const a = await r.enter();
    const b = await r.enter();
    expect(await r.adapter.noteState(a)).toBe('confirmed');
    await exit(r, a);
    await quit(r, b);
    expect(await r.adapter.noteState(a)).toBe('exited');
    expect(await r.adapter.noteState(b)).toBe('ragequit');
  });

  it('is pending while the commitment is not in the tree, without scanning logs when the indexer is current', async () => {
    const { r } = indexed();
    const note = await r.enter();
    const commitment = decodeNoteData(note.adapterData).commitment;
    leavesOf(r).splice(leavesOf(r).indexOf(commitment), 1, 12345n);
    const before = r.env.logCalls;
    expect(await r.adapter.noteState(note)).toBe('pending');
    expect(r.env.logCalls).toBe(before);
  });

  it('does not call a withdrawal a ragequit because the indexer lags', async () => {
    const { r, frozen } = indexed();
    const note = await r.enter();
    frozen.leaves = [...leavesOf(r)];
    await exit(r, note);
    expect(await r.adapter.noteState(note)).toBe('exited');
  });

  it('refuses to guess when the latest tree cannot be read', async () => {
    const { r } = indexed();
    const note = await r.enter();
    await quit(r, note);
    r.env.staleLeaves = true;
    await expect(r.adapter.noteState(note)).rejects.toMatchObject({ code: 'STATE_UNAVAILABLE' });
  });

  it('refuses a tree that does not even hold the deposit', async () => {
    const r = rig();
    const note = await r.enter();
    await quit(r, note);
    r.env.leaves[POOL.toLowerCase()] = [];
    r.env.logs = [];
    await expect(r.adapter.noteState(note)).rejects.toMatchObject({ code: 'STATE_UNAVAILABLE' });
  });
});
