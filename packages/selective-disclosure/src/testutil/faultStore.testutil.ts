/** Test-only fault-injecting atomic store for the durable registry. Not exported from the package. */
import type { AtomicRecordStore } from '../durableRegistry.js';

export type Fault =
  | 'none'
  | 'throw-before' // operation not applied, rejects (interrupted before commit, quota exhausted)
  | 'throw-after' // operation applied, then rejects (lost acknowledgement, crash after commit)
  | 'drop-write' // CAS reports success but nothing was kept (lying store)
  | 'garbage-read' // get returns a corrupt value without touching the data
  | 'bad-cas-type'; // CAS resolves a non-boolean

export class FaultStore implements AtomicRecordStore {
  /** The persisted state. It survives "reloads": a new registry over the same FaultStore sees it. */
  public readonly data = new Map<string, string>();
  public faults: Fault[] = [];
  public yields: () => number = () => 0;
  public calls = 0;

  private async tick(): Promise<void> {
    for (let i = this.yields(); i > 0; i -= 1) await Promise.resolve();
  }

  private next(): Fault {
    this.calls += 1;
    return this.faults.shift() ?? 'none';
  }

  public async get(key: string): Promise<string | null> {
    const f = this.next();
    await this.tick();
    if (f === 'throw-before' || f === 'throw-after') throw new Error('boom');
    if (f === 'garbage-read') return 'v9:\u0000garbage';
    return this.data.get(key) ?? null;
  }

  public async compareAndSwap(key: string, expected: string | null, next: string): Promise<boolean> {
    const f = this.next();
    await this.tick();
    if (f === 'throw-before') throw new Error('QuotaExceededError');
    if (f === 'bad-cas-type') return 'yes' as unknown as boolean;
    // The check and the write below are one synchronous step: atomic, like one IndexedDB readwrite transaction.
    const current = this.data.get(key) ?? null;
    const won = current === expected;
    if (won && f !== 'drop-write') this.data.set(key, next);
    if (f === 'throw-after') throw new Error('lost ack');
    return won;
  }
}
