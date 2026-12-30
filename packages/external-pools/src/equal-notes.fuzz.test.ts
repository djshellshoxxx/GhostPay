import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Address } from 'viem';
import { MockPoolAdapter, MockPoolLedger } from './adapters/mock/index.js';
import { recoverNotes } from './recovery.js';
import { fakeChainReader, makeSeed } from './testkit.js';
import type { ExternalPoolAdapter, PoolNote } from './types.js';
import { MemoryVaultStorage, Vault } from './vault.js';

/**
 * EP-W01 / EP-W02: random histories of equal notes on a route whose wallet picks coins by amount. The model knows which
 * coins are spent; the vault only sees full, partial, interrupted and address-subset scans, and may not know every note.
 */
const SEED = 20_261_230;
const RUNS = 500;
const DEPTH = 2n;
const ADDRESSES: readonly Address[] = ['1', '4', '5'].map((c): Address => `0x${c.repeat(40)}`);

type Step =
  | { readonly kind: 'exit'; readonly note: number; readonly coin: number; /** The broadcaster never sends it. */ readonly lost: boolean }
  | { readonly kind: 'record'; readonly note: number }
  | { readonly kind: 'mine'; readonly blocks: number }
  | { readonly kind: 'scan'; readonly addresses: number; readonly stopAfter: number | null; readonly back: number | null };

const index = fc.nat({ max: 4 });
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('exit' as const), note: index, coin: index, lost: fc.nat({ max: 9 }).map((n) => n === 0) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('record' as const), note: index }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('mine' as const), blocks: fc.integer({ min: 1, max: 4 }) }) },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('scan' as const),
      addresses: fc.integer({ min: 1, max: 7 }), // bit mask over ADDRESSES
      stopAfter: fc.option(fc.nat({ max: 4 }), { freq: 2 }),
      back: fc.option(fc.nat({ max: 3 }), { freq: 3 }), // `toBlock` this many blocks below the head
    }),
  },
);
const worldArb = fc.record({
  notes: fc.array(fc.record({ amount: fc.constantFrom(500n, 500n, 500n, 501n), address: fc.nat({ max: 2 }), known: fc.boolean() }), { minLength: 2, maxLength: 5 }),
  steps: fc.array(stepArb, { minLength: 1, maxLength: 16, size: 'max' }),
});

describe('equal notes (EP-VAULT-2)', () => {
  it('EP-W01 EP-W02: no order of scans finishes a note while its amount still has a coin, and a full scan settles the rest', async () => {
    const storage = new MemoryVaultStorage();
    const vault = await Vault.create(storage, 'correct horse battery', { N: 1 << 14, r: 8, p: 1 });
    const seed = makeSeed();
    let [finishedByOther, interrupted, unknown] = [0, 0, 0];

    await fc.assert(
      fc.asyncProperty(worldArb, async ({ notes, steps }) => {
        for (const key of await storage.keys()) if (key !== 'hdr') await storage.delete(key);
        let head = 100n;
        let lostExits = 0;
        const spentAt = new Map<number, bigint>();
        const note = (i: number): PoolNote => ({
          noteId: `n${String(i)}`, routeId: 'mock-pool', chainId: 31337, asset: 'native', depositedAmount: notes[i]!.amount, depositor: ADDRESSES[notes[i]!.address]!,
          depositTx: `0x${String(i + 1).repeat(64)}`, depositBlock: BigInt(10 + i), state: 'confirmed', adapterData: new Uint8Array([1]), createdAt: 3600,
        });
        /** State of each note in the vault; `undefined` while the vault does not know it. */
        const vaultStates = async (): Promise<(string | undefined)[]> => {
          const stored = await vault.listNotes();
          return [...notes.keys()].map((i) => stored.find((n) => n.noteId === `n${String(i)}`)?.state);
        };
        const ofAmount = (amount: bigint): number[] => [...notes.keys()].filter((i) => notes[i]!.amount === amount);

        let stopAfter: number | null = null;
        const adapter: ExternalPoolAdapter = Object.assign(new MockPoolAdapter(new MockPoolLedger()), { spendsByAmount: true });
        adapter.recover = async function* (_seed, scan) {
          await Promise.resolve();
          let rows = 0;
          for (const i of notes.keys()) {
            const n = note(i);
            if (!scan.stealthAddresses.includes(n.depositor)) continue;
            if (rows++ === stopAfter) throw new Error('fetch failed');
            const at = spentAt.get(i);
            yield { ...n, state: at !== undefined && at <= (scan.toBlock ?? head) ? 'exited' : 'confirmed' };
          }
        };
        const scan = async (stealthAddresses: readonly Address[], toBlock?: bigint): Promise<string[]> => {
          const rep = await recoverNotes(
            [adapter], seed, { chainId: 31337, chain: fakeChainReader({ block: head }), stealthAddresses, fromBlock: 0n, ...(toBlock === undefined ? {} : { toBlock }) }, vault,
            { minConfirmations: Number(DEPTH) },
          );
          // Never more finished notes of an amount than coins that are spent deep enough.
          const states = await vaultStates();
          for (const amount of [500n, 501n]) {
            const group = ofAmount(amount);
            expect(group.filter((i) => states[i] === 'exited').length).toBeLessThanOrEqual(group.filter((i) => (spentAt.get(i) ?? head) <= head - DEPTH).length);
          }
          return rep.errors.map((e) => e.message);
        };

        for (const [i, n] of notes.entries()) if (n.known) await vault.putNote(note(i));
        for (const step of steps) {
          if (step.kind === 'mine') head += BigInt(step.blocks);
          else if (step.kind === 'record') {
            const i = step.note % notes.length;
            if ((await vaultStates())[i] === undefined) await vault.putNote(note(i));
          } else if (step.kind === 'exit') {
            const i = step.note % notes.length;
            const coins = ofAmount(notes[i]!.amount).filter((c) => !spentAt.has(c));
            const states = await vaultStates();
            if (states[i] !== 'confirmed' || coins.length === 0) continue; // the engine has no coin for it
            await vault.setState(`n${String(i)}`, 'exiting');
            if (step.lost) lostExits += 1;
            else {
              const coin = coins[step.coin % coins.length]!;
              spentAt.set(coin, ++head);
              if (coin !== i) finishedByOther += 1;
              if (states[coin] === undefined) unknown += 1;
            }
          } else {
            stopAfter = step.stopAfter;
            const errors = await scan(ADDRESSES.filter((_, k) => (step.addresses & (1 << k)) !== 0), step.back === null ? undefined : head - BigInt(step.back));
            stopAfter = null;
            if (errors.length > 0) {
              expect(errors).toEqual(['scan failed (PROVIDER_NETWORK_ERROR)']);
              interrupted += 1;
            }
          }
        }

        // One full scan, deep enough: every spent coin has finished one note, and every coin that is left has one open note.
        head += 10n;
        expect(await scan(ADDRESSES)).toEqual([]);
        vault.assertDepositAllowed('mock-pool:31337');
        const states = await vaultStates();
        for (const amount of [500n, 501n]) {
          const group = ofAmount(amount);
          expect(group.filter((i) => states[i] === 'exited')).toHaveLength(group.filter((i) => spentAt.has(i)).length);
        }
        expect(states.every((s) => s === 'exited' || s === 'confirmed' || s === 'exiting')).toBe(true);
        expect(states.filter((s) => s === 'exiting').length).toBeLessThanOrEqual(lostExits);
        expect(await scan(ADDRESSES)).toEqual([]);
        expect(await vaultStates()).toEqual(states); // a second scan changes nothing
      }),
      { seed: SEED, numRuns: RUNS },
    );
    // The histories really contain the cases of the findings.
    expect(Math.min(finishedByOther, interrupted, unknown)).toBeGreaterThan(50);
  }, 180_000);
});
