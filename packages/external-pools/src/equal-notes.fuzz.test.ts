import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Address } from 'viem';
import { MockPoolAdapter, MockPoolLedger } from './adapters/mock/index.js';
import { recoverNotes, type RecoveryReport } from './recovery.js';
import { fakeChainReader, makeSeed } from './testkit.js';
import type { ExternalPoolAdapter, NoteState, PoolNote } from './types.js';
import { MemoryVaultStorage, Vault } from './vault.js';

/**
 * EP-W01 / EP-W02 / EP-X01 / EP-X02: random histories of equal notes on a route whose wallet picks coins by amount. The
 * model knows which coins are spent; the vault only sees full, partial, interrupted, truncated and address-subset scans,
 * and may not know every note.
 */
const SEED = 20_261_230;
const RUNS = 500;
const DEPTH = 2n;
const SCOPE = 'mock-pool:31337';
const AMOUNTS = [500n, 501n] as const;
const ADDRESSES: readonly Address[] = ['1', '4', '5'].map((c): Address => `0x${c.repeat(40)}`);

/** How a scan goes wrong. */
interface Fault {
  /** The connection drops before this row. */
  readonly stopAfter: number | null;
  /** The wallet leaves this row out and reports no error. */
  readonly omit: number | null;
  /** Only the second pass (up to the newest settled block) goes wrong. */
  readonly late: boolean;
}
interface ScanStep extends Fault {
  readonly kind: 'scan';
  /** Bit mask over ADDRESSES. */
  readonly addresses: number;
  /** `toBlock` this many blocks below the head. */
  readonly back: number | null;
}
type Step =
  | { readonly kind: 'exit'; readonly note: number; readonly coin: number; /** The broadcaster never sends it. */ readonly lost: boolean }
  | { readonly kind: 'record'; readonly note: number }
  | { readonly kind: 'finish'; readonly note: number }
  | { readonly kind: 'emergency'; readonly note: number; readonly coin: number }
  | { readonly kind: 'mine'; readonly blocks: number }
  | ScanStep;

const index = fc.nat({ max: 4 });
const exitArb = fc.record({ kind: fc.constant('exit' as const), note: index, coin: index, lost: fc.nat({ max: 9 }).map((n) => n === 0) });
const recordArb = fc.record({ kind: fc.constant('record' as const), note: index });
const finishArb = fc.record({ kind: fc.constant('finish' as const), note: index });
const emergencyArb = fc.record({ kind: fc.constant('emergency' as const), note: index, coin: index });
const mineArb = fc.record({ kind: fc.constant('mine' as const), blocks: fc.integer({ min: 1, max: 4 }) });
const scanArb: fc.Arbitrary<ScanStep> = fc.record({
  kind: fc.constant('scan' as const), addresses: fc.nat({ max: 7 }), stopAfter: fc.option(index, { freq: 2 }), omit: fc.option(index, { freq: 2 }), late: fc.boolean(), back: fc.option(fc.nat({ max: 3 }), { freq: 3 }),
});
const stepsOf = (...arbs: fc.WeightedArbitrary<Step>[]): fc.Arbitrary<Step[]> => fc.array(fc.oneof(...arbs), { minLength: 1, maxLength: 16, size: 'max' });
const notesArb = (known: fc.Arbitrary<boolean>) =>
  fc.array(fc.record({ amount: fc.constantFrom(500n, 500n, 500n, 501n), address: fc.nat({ max: 2 }), known }), { minLength: 2, maxLength: 5 });

/** The chain and the wallet of one history. */
class World {
  public head = 100n;
  public readonly spentAt = new Map<number, bigint>();
  private readonly adapter: ExternalPoolAdapter;
  private fault: Fault | undefined;
  private pass = 0;

  public constructor(private readonly notes: readonly { readonly amount: bigint; readonly address: number }[], private readonly vault: Vault) {
    this.adapter = Object.assign(new MockPoolAdapter(new MockPoolLedger()), { spendsByAmount: true });
    this.adapter.recover = (_seed, scan) => this.rows(scan.stealthAddresses, scan.toBlock ?? this.head);
  }

  public note(i: number): PoolNote {
    const { amount, address } = this.notes[i]!;
    return {
      noteId: `n${String(i)}`, routeId: 'mock-pool', chainId: 31337, asset: 'native', depositedAmount: amount, depositor: ADDRESSES[address]!,
      depositTx: `0x${String(i + 1).repeat(64)}`, depositBlock: BigInt(10 + i), state: 'confirmed', adapterData: new Uint8Array([1]), createdAt: 3600,
    };
  }

  private async *rows(addresses: readonly Address[], to: bigint): AsyncIterable<PoolNote> {
    await Promise.resolve();
    const fault = this.fault?.late === true && this.pass++ === 0 ? undefined : this.fault;
    let row = 0;
    for (const i of this.notes.keys()) {
      const n = this.note(i);
      if (!addresses.includes(n.depositor)) continue;
      if (row === fault?.stopAfter) throw new Error('fetch failed');
      if (row++ === fault?.omit) continue;
      const at = this.spentAt.get(i);
      yield { ...n, state: at !== undefined && at <= to ? 'exited' : 'confirmed' };
    }
  }

  /** State of each note in the vault; `undefined` while the vault does not know it. */
  public async states(): Promise<(NoteState | undefined)[]> {
    const stored = await this.vault.listNotes();
    return [...this.notes.keys()].map((i) => stored.find((n) => n.noteId === `n${String(i)}`)?.state);
  }

  public ofAmount(amount: bigint): number[] {
    return [...this.notes.keys()].filter((i) => this.notes[i]!.amount === amount);
  }

  /** Coins of the amount of note `i` that the wallet can still spend. */
  public coins(i: number): number[] {
    return this.ofAmount(this.notes[i]!.amount).filter((c) => !this.spentAt.has(c));
  }

  /** Coins of an amount whose spend cannot be undone any more. */
  public settled(amount: bigint): number {
    return this.ofAmount(amount).filter((i) => (this.spentAt.get(i) ?? this.head) <= this.head - DEPTH).length;
  }

  public async scan(seed: ReturnType<typeof makeSeed>, step?: ScanStep): Promise<RecoveryReport> {
    [this.fault, this.pass] = [step, 0];
    const back = step?.back ?? null;
    return recoverNotes(
      [this.adapter], seed,
      {
        chainId: 31337, chain: fakeChainReader({ block: this.head }), fromBlock: 0n, ...(back === null ? {} : { toBlock: this.head - BigInt(back) }),
        stealthAddresses: ADDRESSES.filter((_, k) => step === undefined || (step.addresses & (1 << k)) !== 0),
      },
      this.vault, { minConfirmations: Number(DEPTH) },
    );
  }
}

const reset = async (storage: MemoryVaultStorage, vault: Vault): Promise<void> => {
  for (const key of await storage.keys()) if (key !== 'hdr') await storage.delete(key);
  await vault.setScope(SCOPE, 'complete', '', []);
};
const OFFLINE = 'scan failed (PROVIDER_NETWORK_ERROR)';

describe('equal notes (EP-VAULT-2)', () => {
  it('EP-W01 EP-W02: no order of scans finishes a note while its amount still has a coin, and a full scan settles the rest', async () => {
    const storage = new MemoryVaultStorage();
    const vault = await Vault.create(storage, 'correct horse battery', { N: 1 << 14, r: 8, p: 1 });
    const seed = makeSeed();
    let [finishedByOther, interrupted, unknown, undecided] = [0, 0, 0, 0];
    const worldArb = fc.record({
      notes: notesArb(fc.boolean()),
      steps: stepsOf({ weight: 3, arbitrary: exitArb }, { weight: 1, arbitrary: recordArb }, { weight: 2, arbitrary: mineArb }, { weight: 4, arbitrary: scanArb }),
    });

    await fc.assert(
      fc.asyncProperty(worldArb, async ({ notes, steps }) => {
        await reset(storage, vault);
        const w = new World(notes, vault);
        let lostExits = 0;
        const scan = async (step?: ScanStep): Promise<RecoveryReport> => {
          const rep = await w.scan(seed, step);
          // Never more finished notes of an amount than coins that are spent deep enough.
          const states = await w.states();
          for (const amount of AMOUNTS) expect(w.ofAmount(amount).filter((i) => states[i] === 'exited').length).toBeLessThanOrEqual(w.settled(amount));
          return rep;
        };

        for (const [i, n] of notes.entries()) if (n.known) await vault.putNote(w.note(i));
        for (const step of steps) {
          if (step.kind === 'mine') w.head += BigInt(step.blocks);
          else if (step.kind === 'record') {
            const i = step.note % notes.length;
            if ((await w.states())[i] === undefined) await vault.putNote(w.note(i));
          } else if (step.kind === 'exit') {
            const i = step.note % notes.length;
            const coins = w.coins(i);
            const states = await w.states();
            if (states[i] !== 'confirmed' || coins.length === 0) continue; // the engine has no coin for it
            await vault.setState(`n${String(i)}`, 'exiting');
            if (step.lost) lostExits += 1;
            else {
              const coin = coins[step.coin % coins.length]!;
              w.spentAt.set(coin, ++w.head);
              if (coin !== i) finishedByOther += 1;
              if (states[coin] === undefined) unknown += 1;
            }
          } else if (step.kind === 'scan') {
            const rep = await scan(step);
            if (rep.notices.length > 0) undecided += 1;
            if (rep.errors.length > 0) {
              expect(rep.errors).toEqual([{ routeId: 'mock-pool', message: OFFLINE }]);
              interrupted += 1;
            }
          }
        }

        // One full scan, deep enough: every spent coin has finished one note, and every coin that is left has one open note.
        w.head += 10n;
        expect(await scan()).toMatchObject({ errors: [], notices: [] });
        vault.assertDepositAllowed(SCOPE);
        const states = await w.states();
        for (const amount of AMOUNTS) {
          const group = w.ofAmount(amount);
          expect(group.filter((i) => states[i] === 'exited')).toHaveLength(group.filter((i) => w.spentAt.has(i)).length);
        }
        expect(states.every((s) => s === 'exited' || s === 'confirmed' || s === 'exiting')).toBe(true);
        expect(states.filter((s) => s === 'exiting').length).toBeLessThanOrEqual(lostExits);
        expect(await scan()).toMatchObject({ errors: [], notices: [] });
        expect(await w.states()).toEqual(states); // a second scan changes nothing
      }),
      { seed: SEED, numRuns: RUNS },
    );
    // The histories really contain the cases of the findings.
    expect(Math.min(finishedByOther, interrupted, unknown, undecided)).toBeGreaterThan(50);
  }, 180_000);

  it('EP-X01 EP-X02: once a left coin was reported, no weaker scan allows a deposit or gives up the key before the coin has left', async () => {
    const storage = new MemoryVaultStorage();
    const vault = await Vault.create(storage, 'correct horse battery', { N: 1 << 14, r: 8, p: 1 });
    const seed = makeSeed();
    let [held, cleared] = [0, 0];
    const worldArb = fc.record({
      notes: notesArb(fc.constant(true)),
      steps: stepsOf(
        { weight: 1, arbitrary: exitArb }, { weight: 2, arbitrary: finishArb }, { weight: 1, arbitrary: emergencyArb }, { weight: 1, arbitrary: mineArb }, { weight: 5, arbitrary: scanArb },
      ),
    });

    await fc.assert(
      fc.asyncProperty(worldArb, async ({ notes, steps }) => {
        await reset(storage, vault);
        const w = new World(notes, vault);
        for (const i of notes.keys()) await vault.putNote(w.note(i));
        /** Amounts with more finished notes than coins that are spent deep enough. */
        const missing = async (): Promise<bigint[]> => {
          const states = await w.states();
          return AMOUNTS.filter((amount) => w.ofAmount(amount).filter((i) => states[i] === 'exited').length > w.settled(amount));
        };
        const reported = new Set<bigint>();
        const scan = async (step?: ScanStep): Promise<string[]> => {
          const rep = await w.scan(seed, step);
          const ids = rep.errors.flatMap((e) => e.noteIds ?? []);
          for (const id of ids) reported.add(notes[Number(id.slice(1))]!.amount);
          const short = await missing();
          for (const amount of reported) {
            if (!short.includes(amount)) {
              if (!vault.heldNotes(SCOPE).some((id) => notes[Number(id.slice(1))]!.amount === amount)) {
                reported.delete(amount);
                cleared += 1;
              }
              continue;
            }
            held += 1;
            expect(() => { vault.assertDepositAllowed(SCOPE); }).toThrow(/incomplete/);
            const kept = vault.heldNotes(SCOPE).map((id) => Number(id.slice(1))).filter((i) => notes[i]!.amount === amount);
            expect(kept.length).toBeGreaterThan(0);
            for (const i of kept) await expect(vault.purgeSigner(w.note(i).depositor)).rejects.toMatchObject({ code: 'KEY_REQUIRED_FOR_NOTE' });
          }
          return ids;
        };
        for (const step of steps) {
          if (step.kind === 'mine') w.head += BigInt(step.blocks);
          else if (step.kind === 'scan') await scan(step);
          else if (step.kind !== 'record') {
            const i = step.note % notes.length;
            const coins = w.coins(i);
            const state = (await w.states())[i];
            if (step.kind === 'finish') {
              if (state !== 'exited') await vault.setState(`n${String(i)}`, 'exited'); // the app was wrong
            } else if (coins.length > 0 && (step.kind === 'emergency' || state === 'confirmed')) {
              if (step.kind === 'exit') await vault.setState(`n${String(i)}`, 'exiting');
              w.spentAt.set(coins[step.coin % coins.length]!, ++w.head);
            }
          }
        }

        // A full scan, deep enough, names exactly the finished notes of the amounts that still have a coin too many.
        w.head += 10n;
        const ids = await scan();
        const [short, states] = [await missing(), await w.states()];
        expect(ids).toEqual([...notes.keys()].filter((i) => short.includes(notes[i]!.amount) && states[i] === 'exited').map((i) => `n${String(i)}`));
        expect(vault.heldNotes(SCOPE)).toEqual(ids);
        // The emergency exits take the rest out, and nothing stays blocked.
        for (const i of notes.keys()) if (short.includes(notes[i]!.amount)) w.spentAt.set(i, w.spentAt.get(i) ?? w.head);
        w.head += 10n;
        expect(await scan()).toEqual([]);
        vault.assertDepositAllowed(SCOPE);
      }),
      { seed: SEED, numRuns: RUNS },
    );
    expect(Math.min(held, cleared)).toBeGreaterThan(50);
  }, 180_000);
});
