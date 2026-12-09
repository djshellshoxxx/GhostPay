import { describe, expect, it } from 'vitest';
import { D1, S1, makeSeed, type PoolNote } from '@ghostpay/external-pools';
import { decodeNoteData } from './adapter.js';
import { rig, TOKEN_ASSET } from './harness.testutil.js';

// Adapter composition over PoolEnv's fake commitments/proofs/chain/ASP/relayer. This is NOT a ZK proof test.
const SEEDS = [0x505001, 0x505002, 0x505003] as const;

describe('Privacy Pools multi-asset recovery stress', () => {
  it.each(SEEDS)('seed %i: twelve interleaved notes recover exact identities, values and terminal states after log permutation', async (seed) => {
    // Six deposits per asset: explicitly raise the default three-probe window within this bounded fixture.
    const t = rig({ deps: { maxProbes: 8 } });
    const rootSeed = makeSeed(seed & 255);
    const originals: PoolNote[] = [];
    const expected = new Map<string, PoolNote>();
    for (let i = 0; i < 12; i++) {
      const note = await t.enter({ rootSeed, asset: i % 2 === 0 ? 'native' : TOKEN_ASSET, amount: 10_000n + BigInt((seed + i * 7919) % 900_000) });
      originals.push(note);
      expected.set(note.noteId, note);
    }
    for (let i = 0; i < originals.length; i++) {
      const note = originals[i]!;
      const mode = (seed + i) % 3;
      if (mode === 0) {
        const quote = await t.adapter.quoteExit(note, { destination: D1 });
        const result = await t.adapter.executeExit(note, quote, t.transport);
        expect(result.exitedAmount + result.feeAmount).toBe(note.depositedAmount);
        expected.set(note.noteId, { ...note, state: 'exited' });
      } else if (mode === 1) {
        t.env.aspDown = true;
        const requestCount = t.calls.length;
        const unsigned = await t.adapter.prepareEmergencyExit(note);
        expect(t.calls.length).toBe(requestCount);
        expect(unsigned[0]!.from).toBe(S1);
        t.env.execute(unsigned[0]!);
        t.env.aspDown = false;
        expected.set(note.noteId, { ...note, state: 'ragequit' });
      }
    }
    const scan = { chainId: 31337, chain: t.env.reader(), stealthAddresses: [S1], fromBlock: 0n };
    // A provider returning the same log set in another order must not change restored note identity/state.
    const offset = seed % t.env.logs.length;
    t.env.logs = [...t.env.logs.slice(offset), ...t.env.logs.slice(0, offset)].reverse();
    for (let replay = 0; replay < 2; replay++) {
      const found: PoolNote[] = [];
      for await (const note of t.adapter.recover(rootSeed, scan)) found.push(note);
      expect(new Set(found.map((n) => n.noteId)).size).toBe(expected.size);
      expect(found).toHaveLength(expected.size);
      for (const note of found) {
        const want = expected.get(note.noteId)!;
        expect([note.asset, note.depositedAmount, note.depositor, note.depositTx, note.depositBlock, note.state]).toEqual([want.asset, want.depositedAmount, want.depositor, want.depositTx, want.depositBlock, want.state]);
        expect(decodeNoteData(note.adapterData)).toEqual(decodeNoteData(want.adapterData));
      }
    }
    const foreign: PoolNote[] = [];
    for await (const note of t.adapter.recover(makeSeed((seed + 1) & 255), scan)) foreign.push(note);
    expect(foreign).toEqual([]);
    expect(originals.every((n) => n.state === 'confirmed')).toBe(true);
  }, 30_000);
});
