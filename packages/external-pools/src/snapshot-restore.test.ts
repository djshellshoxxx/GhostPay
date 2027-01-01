import { beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  DEFAULT_VAULT_RESTORE_LIMITS,
  MemoryVaultStorage,
  S1,
  D1,
  Vault,
  VaultRestoreError,
  restoreVaultSnapshot,
  type AtomicVaultRestoreTarget,
  type PoolNote,
  type VaultRestoreLimits,
  type VaultRestoreValidator,
  type VaultRestoreView,
} from './index.js';

const PASS = 'synthetic isolated restore passphrase';
const CANARY = 'GP-CS-001-PRIVATE-RECOVERY-CANARY';
const SCOPE = 'mock-pool:31337';
const ORPHAN_CACHE_ID = 'Cache-With-No-Note-\u2603';
const KDF = { N: 1 << 14, r: 1, p: 1 };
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
  adapterData: new TextEncoder().encode(CANARY),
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
    await source.putCache(ORPHAN_CACHE_ID, new Uint8Array([4, 5, 6]));
    await source.registerSigner(D1, 'purged-signer-ref');
    await source.purgeSigner(D1);
    backup = await source.exportBundle();
  } finally {
    source.lock();
  }
});

class InterruptedStorage extends MemoryVaultStorage {
  private writes = 0;
  public readonly failure = new Error('storage full');

  public constructor(
    private readonly failAt: number,
    private readonly afterWrite = false,
  ) {
    super();
  }

  public override async set(key: string, value: string): Promise<void> {
    const interrupt = this.writes++ === this.failAt;
    if (interrupt && !this.afterWrite) throw this.failure;
    await super.set(key, value);
    if (interrupt) throw this.failure;
  }
}

interface ObservedTarget extends AtomicVaultRestoreTarget {
  value: string | undefined;
  reads: number;
  attempts: number;
  commits: number;
}

function makeTarget(initial?: string): ObservedTarget {
  return {
    value: initial,
    reads: 0,
    attempts: 0,
    commits: 0,
    read() {
      this.reads++;
      return Promise.resolve(this.value);
    },
    compareAndSwap(expected, next) {
      this.attempts++;
      if (this.value !== expected) return Promise.resolve(false);
      this.value = next;
      this.commits++;
      return Promise.resolve(true);
    },
  };
}

async function expectRestored(storage: MemoryVaultStorage): Promise<void> {
  const restored = await Vault.importBundle(storage, backup, PASS);
  try {
    expect(await restored.listNotes()).toEqual([NOTE]);
    expect(await restored.getSignerRef(S1)).toBe('synthetic-signer-17');
    expect(await restored.getCache(NOTE.noteId)).toEqual(new Uint8Array([13, 17, 19]));
    expect(await restored.getCache(ORPHAN_CACHE_ID)).toEqual(new Uint8Array([4, 5, 6]));
    expect(() => restored.assertDepositAllowed(SCOPE)).toThrow(expect.objectContaining({ code: 'SCOPE_INCOMPLETE' }));
  } finally {
    restored.lock();
  }
}

async function captureFailure(action: () => Promise<unknown>): Promise<unknown> {
  try {
    await action();
  } catch (error) {
    return error;
  }
  throw new Error('expected operation to fail');
}

function assertPrivateFailure(error: unknown, code: string): void {
  expect(error).toBeInstanceOf(VaultRestoreError);
  expect(error).toMatchObject({ code });
  const rendered = String(error) + JSON.stringify(error);
  expect(rendered).not.toContain(CANARY);
  expect(rendered).not.toContain(PASS);
  expect(rendered).not.toContain(NOTE.noteId);
}

function entriesOf(input: string): Record<string, string> {
  return (JSON.parse(input) as { entries: Record<string, string> }).entries;
}

const acceptExpected: VaultRestoreValidator = async (view) => {
  const recovered = await view.getNote(NOTE.noteId);
  if (recovered?.state !== 'exiting' || recovered.depositedAmount !== NOTE.depositedAmount) return false;
  return (await view.getSignerRef(S1)) === 'synthetic-signer-17';
};

describe('legacy Vault.importBundle interrupted write recovery', () => {
  const interruptions = Array.from({ length: 8 }, (_, position) => [
    { position, afterWrite: false },
    { position, afterWrite: true },
  ]).flat();

  it.each(interruptions)(
    'cleans write $position failure (persisted=$afterWrite), verifies empty storage, and allows clean retry',
    async ({ position, afterWrite }) => {
      const target = new InterruptedStorage(position, afterWrite);
      await expect(Vault.importBundle(target, backup, PASS)).rejects.toBe(target.failure);
      expect(await target.keys()).toEqual([]);
      if (position === 0 || position === 3 || position === 7) {
        await expectRestored(target);
      }
    },
  );

  it('continues cleaning remaining attempted keys after a delete failure and requires discarding target', async () => {
    class FailedCleanupStorage extends InterruptedStorage {
      public override async delete(key: string): Promise<void> {
        if (key === 'hdr') throw new Error('delete failed');
        await super.delete(key);
      }
    }
    const target = new FailedCleanupStorage(5, true);
    await expect(Vault.importBundle(target, backup, PASS)).rejects.toMatchObject(DISCARD);
    expect(await target.keys()).toEqual(['hdr']);
    await expectRestored(new MemoryVaultStorage());
  });

  it.each(['retained-records', 'unreadable-keys'] as const)(
    'requires verified empty storage after cleanup: %s',
    async (mode) => {
      class UnverifiableCleanupStorage extends InterruptedStorage {
        private reads = 0;
        public override async keys(): Promise<string[]> {
          if (this.reads++ > 0 && mode === 'unreadable-keys') throw new Error('keys unreadable');
          return super.keys();
        }
        public override async delete(key: string): Promise<void> {
          if (mode !== 'retained-records') await super.delete(key);
        }
      }
      const target = new UnverifiableCleanupStorage(2, true);
      await expect(Vault.importBundle(target, backup, PASS)).rejects.toMatchObject(DISCARD);
    },
  );

  it('does not delete unrelated keys added externally during a failed write', async () => {
    class UnexpectedStateStorage extends MemoryVaultStorage {
      public override async set(key: string, value: string): Promise<void> {
        await super.set(key, value);
        await super.set('unrelated', 'value');
        throw new Error('interrupted');
      }
    }
    const target = new UnexpectedStateStorage();
    await expect(Vault.importBundle(target, backup, PASS)).rejects.toMatchObject(DISCARD);
    expect(await target.keys()).toEqual(['unrelated']);
    expect(await target.get('unrelated')).toBe('value');
  });

  it('preserves VAULT_BAD_PASSPHRASE after clean rollback and rejects non-empty targets without writing', async () => {
    const target = new MemoryVaultStorage();
    await expect(Vault.importBundle(target, backup, 'wrong-passphrase')).rejects.toMatchObject({
      code: 'VAULT_BAD_PASSPHRASE',
    });
    expect(await target.keys()).toEqual([]);

    const loaded = await Vault.importBundle(target, backup, PASS);
    try {
      await expect(Vault.importBundle(target, backup, PASS)).rejects.toMatchObject({ code: 'VAULT_CORRUPT' });
    } finally {
      loaded.lock();
    }
  });
});

describe('restoreVaultSnapshot atomic staged restoration', () => {
  it('validates via frozen read-only predicate, locks staging key before target access, and publishes atomically', async () => {
    const destination = makeTarget();
    let retained: VaultRestoreView | undefined;
    const origRead = destination.read.bind(destination);
    destination.read = async () => {
      // Staging vault MUST already be locked before touching target storage.
      await expect(retained!.listNotes()).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
      return origRead();
    };

    const receipt = await restoreVaultSnapshot(destination, backup, PASS, async (view) => {
      retained = view;
      expect(destination.reads).toBe(0);
      expect(destination.attempts).toBe(0);
      expect(Object.isFrozen(view)).toBe(true);
      expect(Object.keys(view).sort()).toEqual(['assertDepositAllowed', 'getCache', 'getNote', 'getSignerRef', 'listNotes']);
      expect(await view.getCache(ORPHAN_CACHE_ID)).toEqual(new Uint8Array([4, 5, 6]));
      expect(await view.getSignerRef(D1)).toBeUndefined();
      expect(() => view.assertDepositAllowed(SCOPE)).toThrow(expect.objectContaining({ code: 'SCOPE_INCOMPLETE' }));
      return acceptExpected(view);
    });

    expect(destination.value).toBe(backup);
    expect(destination.commits).toBe(1);
    expect(Object.isFrozen(receipt)).toBe(true);
    expect(receipt).toEqual({
      version: 1,
      status: 'published',
      canSpend: false,
      requiresReconciliation: true,
    });
    expect(JSON.stringify(receipt)).not.toContain(CANARY);
    await expect(retained!.getNote(NOTE.noteId)).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
  });

  it('refuses false predicate return and non-boolean return values without touching target', async () => {
    const badReturns: unknown[] = [false, undefined, null, 1, 0, 'true', 'approved', { valid: true }, []];
    for (const val of badReturns) {
      const destination = makeTarget();
      let retained: VaultRestoreView | undefined;
      const validator = ((view: VaultRestoreView) => {
        retained = view;
        return Promise.resolve(val);
      }) as unknown as VaultRestoreValidator;
      const error = await captureFailure(() => restoreVaultSnapshot(destination, backup, PASS, validator));
      assertPrivateFailure(error, 'RESTORE_VALIDATION_FAILED');
      expect(destination.reads).toBe(0);
      expect(destination.attempts).toBe(0);
      await expect(retained!.listNotes()).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
    }
  });

  it('sanitizes synchronous and asynchronous validator exceptions and locks staging vault', async () => {
    for (const mode of ['sync', 'async'] as const) {
      const destination = makeTarget();
      let retained: VaultRestoreView | undefined;
      const error = await captureFailure(() =>
        restoreVaultSnapshot(destination, backup, PASS, (view) => {
          retained = view;
          if (mode === 'sync') throw new Error(CANARY + PASS);
          return Promise.reject(new Error(CANARY + PASS));
        }),
      );
      assertPrivateFailure(error, 'RESTORE_VALIDATION_FAILED');
      expect(destination.reads).toBe(0);
      expect(destination.attempts).toBe(0);
      await expect(retained!.getSignerRef(S1)).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
    }
  });

  it('requires a function validator before inspecting bundle or destination', async () => {
    const destination = makeTarget();
    const error = await captureFailure(() =>
      restoreVaultSnapshot(destination, 'bad', PASS, null as unknown as VaultRestoreValidator),
    );
    assertPrivateFailure(error, 'RESTORE_VALIDATOR_REQUIRED');
    expect(destination.reads).toBe(0);
    expect(destination.attempts).toBe(0);
  });

  it('enforces admission limits (chars, records, scrypt N/r/p) and rejects invalid/getter/inherited limits', async () => {
    const destination = makeTarget();
    let validated = false;

    const overChars = await captureFailure(() =>
      restoreVaultSnapshot(
        destination,
        backup,
        'wrong-pass',
        () => {
          validated = true;
          return true;
        },
        { ...DEFAULT_VAULT_RESTORE_LIMITS, maxBundleChars: backup.length - 1 },
      ),
    );
    assertPrivateFailure(overChars, 'RESTORE_RESOURCE_LIMIT');
    expect(validated).toBe(false);

    const overRecords = await captureFailure(() =>
      restoreVaultSnapshot(destination, backup, 'wrong-pass', () => true, {
        ...DEFAULT_VAULT_RESTORE_LIMITS,
        maxRecords: 1,
      }),
    );
    assertPrivateFailure(overRecords, 'RESTORE_RESOURCE_LIMIT');

    for (const [field, value] of [
      ['N', DEFAULT_VAULT_RESTORE_LIMITS.maxScryptN + 1],
      ['r', DEFAULT_VAULT_RESTORE_LIMITS.maxScryptR + 1],
      ['p', DEFAULT_VAULT_RESTORE_LIMITS.maxScryptP + 1],
    ] as const) {
      const outer = JSON.parse(backup) as { v: number; entries: Record<string, string> };
      const hdr = JSON.parse(outer.entries['hdr']!) as Record<string, unknown>;
      hdr[field] = value;
      outer.entries['hdr'] = JSON.stringify(hdr);
      const err = await captureFailure(() => restoreVaultSnapshot(destination, JSON.stringify(outer), PASS, () => true));
      assertPrivateFailure(err, 'RESTORE_RESOURCE_LIMIT');
    }

    let getterCalls = 0;
    const getterLimits = Object.defineProperty({ ...DEFAULT_VAULT_RESTORE_LIMITS }, 'maxBundleChars', {
      get() {
        getterCalls++;
        throw new Error(CANARY);
      },
    });
    assertPrivateFailure(
      await captureFailure(() => restoreVaultSnapshot(destination, backup, PASS, () => true, getterLimits)),
      'RESTORE_INVALID_LIMITS',
    );
    expect(getterCalls).toBe(0);

    const badLimits: unknown[] = [
      null,
      Object.create(DEFAULT_VAULT_RESTORE_LIMITS),
      { ...DEFAULT_VAULT_RESTORE_LIMITS, maxBundleChars: 0 },
      { ...DEFAULT_VAULT_RESTORE_LIMITS, maxRecords: 1.5 },
      { ...DEFAULT_VAULT_RESTORE_LIMITS, maxScryptN: (1 << 20) + 1 },
      { ...DEFAULT_VAULT_RESTORE_LIMITS, maxScryptR: 17 },
      { ...DEFAULT_VAULT_RESTORE_LIMITS, maxScryptP: 5 },
      { ...DEFAULT_VAULT_RESTORE_LIMITS, extra: 1 },
    ];
    for (const lim of badLimits) {
      assertPrivateFailure(
        await captureFailure(() => restoreVaultSnapshot(destination, backup, PASS, () => true, lim as VaultRestoreLimits)),
        'RESTORE_INVALID_LIMITS',
      );
    }
    expect(destination.reads).toBe(0);
    expect(destination.attempts).toBe(0);
  });

  it('rejects malformed bundles, non-string bundles, duplicate keys, and bad passphrases before touching target', async () => {
    const destination = makeTarget();
    for (const input of [
      123 as unknown as string,
      'not json',
      'null',
      '{"v":1,"entries":[]}',
      '{"v":1,"entries":{"hdr":"null"}}',
      '{"v":1,"entries":{"hdr":"{"}}',
      backup.replace('{"v":1,', '{"v":1,"v":1,'),
    ]) {
      await expect(restoreVaultSnapshot(destination, input, PASS, () => true)).rejects.toMatchObject({
        code: 'VAULT_CORRUPT',
      });
    }
    await expect(restoreVaultSnapshot(destination, backup, 'wrong-pass', () => true)).rejects.toMatchObject({
      code: 'VAULT_BAD_PASSPHRASE',
    });
    expect(destination.reads).toBe(0);
    expect(destination.attempts).toBe(0);
  });

  it('refuses occupied targets, target read errors, malformed read values, and concurrent CAS races', async () => {
    const occupied = makeTarget('existing-ciphertext');
    assertPrivateFailure(
      await captureFailure(() => restoreVaultSnapshot(occupied, backup, PASS, acceptExpected)),
      'RESTORE_TARGET_NOT_EMPTY',
    );
    expect(occupied.value).toBe('existing-ciphertext');
    expect(occupied.attempts).toBe(0);

    const unreadable = makeTarget();
    unreadable.read = () => Promise.reject(new Error(CANARY));
    assertPrivateFailure(
      await captureFailure(() => restoreVaultSnapshot(unreadable, backup, PASS, acceptExpected)),
      'RESTORE_TARGET_UNAVAILABLE',
    );
    expect(unreadable.attempts).toBe(0);

    const badRead = makeTarget();
    badRead.read = () => Promise.resolve(42 as unknown as string);
    assertPrivateFailure(
      await captureFailure(() => restoreVaultSnapshot(badRead, backup, PASS, acceptExpected)),
      'RESTORE_TARGET_UNAVAILABLE',
    );

    // Concurrent race: exactly one winner, loser gets RESTORE_TARGET_NOT_EMPTY
    const shared = makeTarget();
    let releaseBoth!: () => void;
    const gate = new Promise<void>((r) => {
      releaseBoth = r;
    });
    let initialReads = 0;
    shared.read = async () => {
      shared.reads++;
      if (initialReads < 2) {
        initialReads++;
        if (initialReads === 2) releaseBoth();
        await gate;
      }
      return shared.value;
    };
    const [a, b] = await Promise.allSettled([
      restoreVaultSnapshot(shared, backup, PASS, acceptExpected),
      restoreVaultSnapshot(shared, `\n${backup}\n`, PASS, acceptExpected),
    ]);
    const fulfilled = [a, b].filter((r) => r.status === 'fulfilled');
    const rejected = [a, b].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({ code: 'RESTORE_TARGET_NOT_EMPTY' });
    expect(shared.commits).toBe(1);
  });

  it('reports RESTORE_PUBLICATION_UNKNOWN without deleting or overwriting on ambiguous CAS or readback failures', async () => {
    // 1. CAS throws after committing
    const thrownCas = makeTarget();
    thrownCas.compareAndSwap = (_e, next) => {
      thrownCas.attempts++;
      thrownCas.value = next;
      return Promise.reject(new Error(CANARY));
    };
    assertPrivateFailure(
      await captureFailure(() => restoreVaultSnapshot(thrownCas, backup, PASS, acceptExpected)),
      'RESTORE_PUBLICATION_UNKNOWN',
    );
    expect(thrownCas.value).toBe(backup);

    // 2. Non-boolean CAS return
    for (const weird of [undefined, null, 1, 'true', {}]) {
      const weirdCas = makeTarget();
      weirdCas.compareAndSwap = (_e, next) => {
        weirdCas.attempts++;
        weirdCas.value = next;
        return Promise.resolve(weird as boolean);
      };
      assertPrivateFailure(
        await captureFailure(() => restoreVaultSnapshot(weirdCas, backup, PASS, acceptExpected)),
        'RESTORE_PUBLICATION_UNKNOWN',
      );
      expect(weirdCas.value).toBe(backup);
    }

    // 3. Post-CAS readback throws
    const badReadback = makeTarget();
    badReadback.read = () => {
      badReadback.reads++;
      if (badReadback.reads === 2) return Promise.reject(new Error(CANARY));
      return Promise.resolve(badReadback.value);
    };
    assertPrivateFailure(
      await captureFailure(() => restoreVaultSnapshot(badReadback, backup, PASS, acceptExpected)),
      'RESTORE_PUBLICATION_UNKNOWN',
    );
    expect(badReadback.value).toBe(backup);

    // 4. Post-CAS readback disagrees
    const changedReadback = makeTarget();
    changedReadback.read = () => {
      changedReadback.reads++;
      if (changedReadback.reads === 2) changedReadback.value = ` ${backup} `;
      return Promise.resolve(changedReadback.value);
    };
    assertPrivateFailure(
      await captureFailure(() => restoreVaultSnapshot(changedReadback, backup, PASS, acceptExpected)),
      'RESTORE_PUBLICATION_UNKNOWN',
    );
    expect(changedReadback.value).toBe(` ${backup} `);
  });

  it('preserves exact ciphertext across seeded legal JSON whitespace and entry permutations', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(' ', '\n', '\r', '\t'), { maxLength: 16 }),
        fc.array(fc.constantFrom(' ', '\n', '\r', '\t'), { maxLength: 16 }),
        fc.boolean(),
        async (prefix, suffix, reverse) => {
          const pairs = Object.entries(entriesOf(backup));
          if (reverse) pairs.reverse();
          const candidate = prefix.join('') + JSON.stringify({ entries: Object.fromEntries(pairs), v: 1 }) + suffix.join('');
          const destination = makeTarget();
          const receipt = await restoreVaultSnapshot(destination, candidate, PASS, acceptExpected);
          expect(destination.value).toBe(candidate);
          expect(receipt.canSpend).toBe(false);
          expect(receipt.requiresReconciliation).toBe(true);
        },
      ),
      { seed: 20_261_225, numRuns: 12 },
    );
  });
});
