/** Test-only fault-injecting ciphertext CAS backend. Not exported from the package. */
import type { CiphertextCasBackend } from '../vaultRecordStore.js';

export type CasFault =
  | 'none'
  | 'throw-before' // operation not applied, rejects (interrupted before commit, quota exhausted)
  | 'throw-after' // operation applied, then rejects (lost acknowledgement, crash after commit)
  | 'drop-write' // CAS reports success but nothing was kept (lying backend)
  | 'bad-cas-type' // CAS resolves a non-boolean
  | 'bad-get-type'; // get resolves something that is not Uint8Array or null

const same = (a: Uint8Array | null, b: Uint8Array | null): boolean =>
  a === null || b === null ? a === b : a.length === b.length && a.every((v, i) => v === b[i]);

export class MemoryCasBackend implements CiphertextCasBackend {
  /** The persisted state. It survives "reloads": a new store over the same backend sees it. */
  public readonly data = new Map<string, Uint8Array>();
  public faults: CasFault[] = [];
  /** Microtask yields before each operation, to interleave concurrent callers. */
  public yields: () => number = () => 0;
  public calls = 0;

  private async tick(): Promise<void> {
    for (let i = this.yields(); i > 0; i -= 1) await Promise.resolve();
  }

  private next(): CasFault {
    this.calls += 1;
    return this.faults.shift() ?? 'none';
  }

  public async get(storageKey: string): Promise<Uint8Array | null> {
    const f = this.next();
    await this.tick();
    if (f === 'throw-before' || f === 'throw-after') throw new Error('boom');
    if (f === 'bad-get-type') return 'oops' as unknown as Uint8Array;
    const v = this.data.get(storageKey);
    return v === undefined ? null : v.slice();
  }

  public async compareAndSwap(storageKey: string, expected: Uint8Array | null, next: Uint8Array | null): Promise<boolean> {
    const f = this.next();
    await this.tick();
    if (f === 'throw-before') throw new Error('QuotaExceededError');
    if (f === 'bad-cas-type') return 'yes' as unknown as boolean;
    // Check and write are one synchronous step: atomic, like one IndexedDB readwrite transaction.
    const cur = this.data.get(storageKey) ?? null;
    const won = same(cur, expected);
    if (won && f !== 'drop-write') {
      if (next === null) this.data.delete(storageKey);
      else this.data.set(storageKey, next.slice());
    }
    if (f === 'throw-after') throw new Error('lost ack');
    return won;
  }

  public async keys(limit: number): Promise<string[]> {
    const f = this.next();
    await this.tick();
    if (f === 'throw-before' || f === 'throw-after') throw new Error('boom');
    if (this.data.size > limit) throw new Error('too many records');
    return [...this.data.keys()];
  }
}
