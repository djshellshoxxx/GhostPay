import { beforeAll, describe, expect, it } from 'vitest';
import { MemoryVaultStorage, S1, Vault, type PoolNote } from './index.js';

const PASS = 'synthetic interrupted import';
const KDF = { N: 1 << 14, r: 8, p: 1 };
const SCOPE = 'mock-pool:31337';
const DISCARD = { code: 'VAULT_CORRUPT', message: 'import failed; discard target storage' };
const NOTE: PoolNote = {
  noteId: 'recovery-note-1',
  routeId: 'mock-pool',
  chainId: 31337,
  asset: 'native',
  depositedAmount: 9_007_199_254_740_993n,
  depositor: S1,
  depositTx: '0x1234',
  depositBlock: 9_007_199_254_740_994n,
  state: 'exiting',
  adapterData: new Uint8Array([5, 7, 11]),
  createdAt: 3_600,
};

let backup: string;

beforeAll(async () => {
  const source = await Vault.create(new MemoryVaultStorage(), PASS, KDF);
  try {
    await source.registerSigner(S1, 'synthetic-signer-17');
    await source.putNote(NOTE);
    await source.setScope(SCOPE, 'incomplete', 'interrupted scan');
    await source.putCache(NOTE.noteId, new Uint8Array([13, 17, 19]));
    backup = await source.exportBundle();
    const parsed = JSON.parse(backup) as { entries: Record<string, string> };
    expect(Object.keys(parsed.entries)).toHaveLength(7);
  } finally {
    source.lock();
  }
});

class InterruptedStorage extends MemoryVaultStorage {
  private writes = 0;
  public readonly failure = new Error('storage full');

  public constructor(private readonly failAt: number, private readonly afterWrite = false) {
    super();
  }

  public override async set(key: string, value: string): Promise<void> {
    const interrupt = this.writes++ === this.failAt;
    if (interrupt && !this.afterWrite) throw this.failure;
    await super.set(key, value);
    if (interrupt) throw this.failure;
  }
}

async function expectRestored(storage: MemoryVaultStorage): Promise<void> {
  const restored = await Vault.importBundle(storage, backup, PASS);
  try {
    expect(await restored.listNotes()).toEqual([NOTE]);
    expect(await restored.getSignerRef(S1)).toBe('synthetic-signer-17');
    expect(await restored.getCache(NOTE.noteId)).toEqual(new Uint8Array([13, 17, 19]));
    expect(() => restored.assertDepositAllowed(SCOPE)).toThrow(expect.objectContaining({ code: 'SCOPE_INCOMPLETE' }));
    await expect(restored.purgeSigner(S1)).rejects.toMatchObject({ code: 'KEY_REQUIRED_FOR_NOTE' });
  } finally {
    restored.lock();
  }
}

describe('CS-02 · interrupted encrypted import cleanup', () => {
  const interruptions = Array.from({ length: 7 }, (_, position) => [
    { position, afterWrite: false }, { position, afterWrite: true },
  ]).flat();

  it.each(interruptions)(
    'cleans write $position failure (write persisted: $afterWrite) and preserves recovery state on retry',
    async ({ position, afterWrite }) => {
      const target = new InterruptedStorage(position, afterWrite);
      await expect(Vault.importBundle(target, backup, PASS)).rejects.toBe(target.failure);
      expect(await target.keys()).toEqual([]);
      await expectRestored(target);
    },
  );

  it('continues cleaning remaining records after one delete fails and reports an unsafe target', async () => {
    class FailedCleanupStorage extends InterruptedStorage {
      public override async delete(key: string): Promise<void> {
        if (key === 'hdr') throw new Error('synthetic storage cleanup details');
        await super.delete(key);
      }
    }
    const target = new FailedCleanupStorage(6, true);
    await expect(Vault.importBundle(target, backup, PASS)).rejects.toMatchObject(DISCARD);
    expect(await target.keys()).toEqual(['hdr']);
    await expectRestored(new MemoryVaultStorage());
  });

  it.each(['retained-records', 'unreadable-keys'] as const)(
    'requires an empty-storage read after cleanup: %s',
    async (mode) => {
      class UnverifiableCleanupStorage extends InterruptedStorage {
        private reads = 0;
        public override async keys(): Promise<string[]> {
          if (this.reads++ > 0 && mode === 'unreadable-keys') throw new Error('synthetic unreadable storage details');
          return super.keys();
        }
        public override async delete(key: string): Promise<void> {
          if (mode !== 'retained-records') await super.delete(key);
        }
      }
      const target = new UnverifiableCleanupStorage(2, true);
      await expect(Vault.importBundle(target, backup, PASS)).rejects.toMatchObject(DISCARD);
      await expectRestored(new MemoryVaultStorage());
    },
  );

  it('reports uncertain cleanup even when a deletion completed before its acknowledgement failed', async () => {
    class UnacknowledgedDeleteStorage extends InterruptedStorage {
      public override async delete(key: string): Promise<void> {
        await super.delete(key);
        if (key === 'hdr') throw new Error('synthetic delete acknowledgement failed');
      }
    }
    const target = new UnacknowledgedDeleteStorage(2, true);
    await expect(Vault.importBundle(target, backup, PASS)).rejects.toMatchObject(DISCARD);
    expect(await target.keys()).toEqual([]);
  });

  it('preserves the wrong-passphrase error after clean rollback and permits a correct-passphrase retry', async () => {
    const target = new MemoryVaultStorage();
    await expect(Vault.importBundle(target, backup, 'wrong synthetic passphrase'))
      .rejects.toMatchObject({ code: 'VAULT_BAD_PASSPHRASE' });
    expect(await target.keys()).toEqual([]);
    await expectRestored(target);
  });

  it('never modifies an existing target while rejecting a second import', async () => {
    class ObservedStorage extends MemoryVaultStorage {
      public writes = 0;
      public deletes = 0;
      public override async set(key: string, value: string): Promise<void> {
        this.writes++;
        await super.set(key, value);
      }
      public override async delete(key: string): Promise<void> {
        this.deletes++;
        await super.delete(key);
      }
    }
    const target = new ObservedStorage();
    const existing = await Vault.importBundle(target, backup, PASS);
    try {
      const before = await existing.exportBundle();
      target.writes = 0;
      await expect(Vault.importBundle(target, backup, PASS)).rejects.toMatchObject({ code: 'VAULT_CORRUPT' });
      expect(target.writes).toBe(0);
      expect(target.deletes).toBe(0);
      expect(await existing.exportBundle()).toBe(before);
      expect(await existing.listNotes()).toEqual([NOTE]);
    } finally {
      existing.lock();
    }
  });

  it('does not delete an unattempted storage key when a failed write adds unrelated state', async () => {
    class UnexpectedStateStorage extends MemoryVaultStorage {
      public override async set(key: string, value: string): Promise<void> {
        await super.set(key, value);
        await super.set('unrelated', 'synthetic value');
        throw new Error('synthetic interrupted write');
      }
    }
    const target = new UnexpectedStateStorage();
    await expect(Vault.importBundle(target, backup, PASS)).rejects.toMatchObject(DISCARD);
    expect(await target.keys()).toEqual(['unrelated']);
    expect(await target.get('unrelated')).toBe('synthetic value');
  });
});
