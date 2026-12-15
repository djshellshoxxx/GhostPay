import { beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { MemoryVaultStorage, Vault } from './vault.js';
import { D1, S1 } from './testkit.js';
import type { PoolNote } from './types.js';
import {
  DEFAULT_VAULT_RESTORE_LIMITS, restoreVaultSnapshot,
  type AtomicVaultRestoreTarget, type VaultRestoreLimits, type VaultRestoreValidator, type VaultRestoreView,
} from './vaultRestore.js';

const PASS = 'synthetic independent recovery passphrase';
const CANARY = 'QA-PRIVATE-RECOVERY-CANARY-20261215';
const SCOPE = 'mock-pool:31337';
const ORPHAN_CACHE_ID = 'Cache-With-No-Note-\u2603';
const KDF = { N: 1 << 14, r: 1, p: 1 };
const note: PoolNote = {
  noteId: 'Mixed-Case-Note-01', routeId: 'mock-pool', chainId: 31337,
  asset: 'native', depositedAmount: (1n << 100n) + 123n, depositor: S1,
  depositTx: '0x01', depositBlock: 42n, state: 'exiting',
  adapterData: new TextEncoder().encode(CANARY), createdAt: 3600,
};
let bundle: string;

beforeAll(async () => {
  const source = await Vault.create(new MemoryVaultStorage(), PASS, KDF);
  try {
    await source.registerSigner(S1, 'synthetic-derivation-reference-19');
    await source.putNote(note);
    await source.putCache(note.noteId, new Uint8Array([1, 2, 3]));
    // v1 permits cache identifiers with no note or cache index.
    await source.putCache(ORPHAN_CACHE_ID, new Uint8Array([4, 5, 6]));
    await source.setScope(SCOPE, 'incomplete', 'reconciliation required');
    await source.registerSigner(D1, 'reference-that-will-be-purged');
    // v1 deliberately leaves the signer index entry after deleting its record.
    await source.purgeSigner(D1);
    bundle = await source.exportBundle();
  } finally {
    source.lock();
  }
});

interface ObservedTarget extends AtomicVaultRestoreTarget {
  value: string | undefined;
  reads: number;
  attempts: number;
  commits: number;
}

function target(value?: string): ObservedTarget {
  return {
    value, reads: 0, attempts: 0, commits: 0,
    read() { this.reads++; return Promise.resolve(this.value); },
    compareAndSwap(expected, next) {
      this.attempts++;
      if (this.value !== expected) return Promise.resolve(false);
      this.value = next;
      this.commits++;
      return Promise.resolve(true);
    },
  };
}

async function failure(action: () => Promise<unknown>): Promise<unknown> {
  try { await action(); } catch (error) { return error; }
  throw new Error('expected an operation failure');
}

function privateFailure(error: unknown, code: string): void {
  expect(error).toMatchObject({ code });
  const rendered = String(error) + JSON.stringify(error);
  expect(rendered).not.toContain(CANARY);
  expect(rendered).not.toContain(PASS);
  expect(rendered).not.toContain(note.noteId);
}

function entriesOf(input: string): Record<string, string> {
  return (JSON.parse(input) as { entries: Record<string, string> }).entries;
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

const validateExpected: VaultRestoreValidator = async (view) => {
  const recovered = await view.getNote(note.noteId);
  if (recovered?.state !== 'exiting' || recovered.depositedAmount !== note.depositedAmount) {
    throw new Error('expected unresolved note is missing or changed');
  }
  if (await view.getSignerRef(S1) !== 'synthetic-derivation-reference-19') {
    throw new Error('expected signer reference is missing');
  }
};

describe('CS-02 independent staged restoration QA', () => {
  it('retains v1 orphan caches, purged signer indexes, exact amounts and unresolved state', async () => {
    const destination = target();
    let retained: VaultRestoreView | undefined;
    const receipt = await restoreVaultSnapshot(destination, bundle, PASS, async (view) => {
      retained = view;
      expect(Object.isFrozen(view)).toBe(true);
      expect(Object.keys(view).sort()).toEqual(['assertDepositAllowed', 'getCache', 'getNote', 'getSignerRef', 'listNotes']);
      await validateExpected(view);
      expect(await view.getSignerRef(D1)).toBeUndefined();
      expect(await view.getNote(ORPHAN_CACHE_ID)).toBeUndefined();
      expect(await view.getCache(ORPHAN_CACHE_ID)).toEqual(new Uint8Array([4, 5, 6]));
      expect(() => view.assertDepositAllowed(SCOPE)).toThrow(expect.objectContaining({ code: 'SCOPE_INCOMPLETE' }));
      const detached = await view.getNote(note.noteId);
      detached!.adapterData[0] = 0;
      expect((await view.getNote(note.noteId))?.adapterData).toEqual(note.adapterData);
    });
    expect(destination.value).toBe(bundle);
    expect(destination.commits).toBe(1);
    expect(Object.isFrozen(receipt)).toBe(true);
    expect(receipt).toEqual({ version: 1, status: 'published', canSpend: false, requiresReconciliation: true });
    expect(JSON.stringify(receipt)).not.toContain(CANARY);
    await expect(retained!.getCache(ORPHAN_CACHE_ID)).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
    expect(() => retained!.assertDepositAllowed(SCOPE)).toThrow(expect.objectContaining({ code: 'VAULT_LOCKED' }));
    const reopened = await Vault.importBundle(new MemoryVaultStorage(), destination.value!, PASS);
    try {
      expect(await reopened.getNote(note.noteId)).toEqual(note);
      expect(await reopened.getCache(ORPHAN_CACHE_ID)).toEqual(new Uint8Array([4, 5, 6]));
      expect(await reopened.getSignerRef(D1)).toBeUndefined();
      await expect(reopened.purgeSigner(S1)).rejects.toMatchObject({ code: 'KEY_REQUIRED_FOR_NOTE' });
    } finally { reopened.lock(); }
  });

  it('rejects a wrong passphrase before validator or destination access', async () => {
    const destination = target();
    let validated = false;
    await expect(restoreVaultSnapshot(destination, bundle, 'synthetic wrong passphrase', () => { validated = true; }))
      .rejects.toMatchObject({ code: 'VAULT_BAD_PASSPHRASE' });
    expect(validated).toBe(false);
    expect(destination.reads).toBe(0);
    expect(destination.attempts).toBe(0);
  });

  it('rejects an unauthenticated scope before validator or destination access', async () => {
    const entries = entriesOf(bundle);
    const scope = JSON.parse(entries['scopes']!) as { iv: string; ct: string };
    scope.ct = (scope.ct[0] === '0' ? '1' : '0') + scope.ct.slice(1);
    entries['scopes'] = JSON.stringify(scope);
    const destination = target();
    let validated = false;
    await expect(restoreVaultSnapshot(destination, JSON.stringify({ v: 1, entries }), PASS, () => { validated = true; }))
      .rejects.toMatchObject({ code: 'VAULT_CORRUPT' });
    expect(validated).toBe(false);
    expect(destination.reads).toBe(0);
    expect(destination.attempts).toBe(0);
  });

  it('requires an explicit validator even when a malformed bundle is supplied', async () => {
    const destination = target();
    await expect(restoreVaultSnapshot(destination, 'not a bundle', PASS, undefined as unknown as VaultRestoreValidator))
      .rejects.toMatchObject({ code: 'RESTORE_VALIDATOR_REQUIRED' });
    expect(destination.reads).toBe(0);
    expect(destination.attempts).toBe(0);
  });

  it('keeps destination untouched until asynchronous validation finishes and locks before publication', async () => {
    const destination = target();
    const ready = deferred();
    const finish = deferred();
    let retained: VaultRestoreView | undefined;
    const originalRead = destination.read.bind(destination);
    destination.read = async () => {
      await expect(retained!.listNotes()).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
      return originalRead();
    };
    const restoring = restoreVaultSnapshot(destination, bundle, PASS, async (view) => {
      retained = view;
      await validateExpected(view);
      ready.release();
      await finish.promise;
    });
    await ready.promise;
    try {
      expect(destination.reads).toBe(0);
      expect(destination.attempts).toBe(0);
      expect((await retained!.getNote(note.noteId))?.state).toBe('exiting');
    } finally { finish.release(); }
    await expect(restoring).resolves.toMatchObject({ status: 'published', canSpend: false });
    expect(destination.commits).toBe(1);
  });

  it.each(['synchronous', 'asynchronous'])('sanitizes %s validator exceptions and locks retained access', async (mode) => {
    const destination = target();
    let retained: VaultRestoreView | undefined;
    const error = await failure(() => restoreVaultSnapshot(destination, bundle, PASS, (view) => {
      retained = view;
      if (mode === 'synchronous') throw new Error(CANARY + PASS);
      return Promise.reject(new Error(CANARY + PASS));
    }));
    privateFailure(error, 'RESTORE_VALIDATION_FAILED');
    expect(destination.reads).toBe(0);
    expect(destination.attempts).toBe(0);
    await expect(retained!.getNote(note.noteId)).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
  });

  it.each([false, true, null, 'approved', { valid: true }])('refuses an undocumented validator result %j before publication', async (result) => {
    const destination = target();
    let retained: VaultRestoreView | undefined;
    const validator = ((view: VaultRestoreView) => {
      retained = view;
      return Promise.resolve(result);
    }) as unknown as VaultRestoreValidator;
    const error = await failure(() => restoreVaultSnapshot(destination, bundle, PASS, validator));
    privateFailure(error, 'RESTORE_VALIDATION_FAILED');
    expect(destination.reads).toBe(0);
    expect(destination.attempts).toBe(0);
    await expect(retained!.getSignerRef(S1)).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
  });

  it('lets the explicit expected-record validator detect notes silently omitted by v1 enumeration', async () => {
    const entries = entriesOf(bundle);
    const slot = Object.keys(entries).find((key) => key.startsWith('note:'))!;
    delete entries[slot];
    const destination = target();
    let enumerated: PoolNote[] | undefined;
    const error = await failure(() => restoreVaultSnapshot(destination, JSON.stringify({ v: 1, entries }), PASS, async (view) => {
      enumerated = await view.listNotes();
      await validateExpected(view);
    }));
    expect(enumerated).toEqual([]);
    privateFailure(error, 'RESTORE_VALIDATION_FAILED');
    expect(destination.attempts).toBe(0);
    expect(destination.value).toBeUndefined();
  });

  it('preserves an existing destination without attempting a replacement', async () => {
    const existing = `\n${bundle}\n`;
    const destination = target(existing);
    const error = await failure(() => restoreVaultSnapshot(destination, bundle, PASS, validateExpected));
    privateFailure(error, 'RESTORE_TARGET_NOT_EMPTY');
    expect(destination.value).toBe(existing);
    expect(destination.attempts).toBe(0);
  });

  it('sanitizes an initial read failure without attempting publication', async () => {
    const destination = target();
    destination.read = () => { destination.reads++; throw new Error(CANARY + PASS); };
    const error = await failure(() => restoreVaultSnapshot(destination, bundle, PASS, validateExpected));
    privateFailure(error, 'RESTORE_TARGET_UNAVAILABLE');
    expect(destination.reads).toBe(1);
    expect(destination.attempts).toBe(0);
  });

  it('rejects a malformed initial read response without attempting publication', async () => {
    const destination = target();
    destination.read = () => Promise.resolve(17 as unknown as string);
    const error = await failure(() => restoreVaultSnapshot(destination, bundle, PASS, validateExpected));
    privateFailure(error, 'RESTORE_TARGET_UNAVAILABLE');
    expect(destination.attempts).toBe(0);
  });

  it('makes exactly one publication win when two restored snapshots compete for an empty target', async () => {
    const destination = target();
    const bothRead = deferred();
    let emptyReads = 0;
    destination.read = async () => {
      const value = destination.value;
      destination.reads++;
      if (emptyReads < 2) {
        emptyReads++;
        if (emptyReads === 2) bothRead.release();
        await bothRead.promise;
      }
      return value;
    };
    const inputs = [bundle, `\n${bundle}\n`];
    const results = await Promise.allSettled(inputs.map((input) => restoreVaultSnapshot(destination, input, PASS, validateExpected)));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected'))
      .toMatchObject({ reason: { code: 'RESTORE_TARGET_NOT_EMPTY' } });
    const winner = results.findIndex((result) => result.status === 'fulfilled');
    expect(destination.value).toBe(inputs[winner]);
    expect(destination.attempts).toBe(2);
    expect(destination.commits).toBe(1);
  });

  it.each([false, true])('leaves publication outcome unknown after a rejected CAS acknowledgement (committed=%s)', async (committed) => {
    const destination = target();
    destination.compareAndSwap = (_expected, next) => {
      destination.attempts++;
      if (committed) { destination.value = next; destination.commits++; }
      throw new Error(CANARY + PASS);
    };
    const error = await failure(() => restoreVaultSnapshot(destination, bundle, PASS, validateExpected));
    privateFailure(error, 'RESTORE_PUBLICATION_UNKNOWN');
    expect(destination.attempts).toBe(1);
    expect(destination.reads).toBe(1);
    expect(destination.value).toBe(committed ? bundle : undefined);
  });

  it.each([undefined, null, 1, 'true', {}])('refuses nonboolean CAS acknowledgement %j without retry or cleanup', async (acknowledgement) => {
    const destination = target();
    destination.compareAndSwap = (_expected, next) => {
      destination.attempts++;
      destination.value = next;
      destination.commits++;
      return Promise.resolve(acknowledgement as boolean);
    };
    const error = await failure(() => restoreVaultSnapshot(destination, bundle, PASS, validateExpected));
    privateFailure(error, 'RESTORE_PUBLICATION_UNKNOWN');
    expect(destination.attempts).toBe(1);
    expect(destination.commits).toBe(1);
    expect(destination.value).toBe(bundle);
  });

  it('retains the committed snapshot and reports uncertainty when readback fails', async () => {
    const destination = target();
    destination.read = () => {
      destination.reads++;
      if (destination.reads === 2) throw new Error(CANARY + PASS);
      return Promise.resolve(destination.value);
    };
    const error = await failure(() => restoreVaultSnapshot(destination, bundle, PASS, validateExpected));
    privateFailure(error, 'RESTORE_PUBLICATION_UNKNOWN');
    expect(destination.reads).toBe(2);
    expect(destination.attempts).toBe(1);
    expect(destination.value).toBe(bundle);
  });

  it('does not overwrite a changed snapshot when successful CAS readback disagrees', async () => {
    const destination = target();
    const concurrent = ` ${bundle} `;
    destination.read = () => {
      destination.reads++;
      if (destination.reads === 2) destination.value = concurrent;
      return Promise.resolve(destination.value);
    };
    const error = await failure(() => restoreVaultSnapshot(destination, bundle, PASS, validateExpected));
    privateFailure(error, 'RESTORE_PUBLICATION_UNKNOWN');
    expect(destination.attempts).toBe(1);
    expect(destination.value).toBe(concurrent);
  });

  it('rejects accessor limits without executing user code or disclosing its exception', async () => {
    let getterCalls = 0;
    const limits = Object.defineProperty({ ...DEFAULT_VAULT_RESTORE_LIMITS }, 'maxBundleChars', {
      get() { getterCalls++; throw new Error(CANARY + PASS); },
    });
    const destination = target();
    const error = await failure(() => restoreVaultSnapshot(destination, bundle, PASS, validateExpected, limits));
    privateFailure(error, 'RESTORE_INVALID_LIMITS');
    expect(getterCalls).toBe(0);
    expect(destination.reads).toBe(0);
    expect(destination.attempts).toBe(0);
  });

  it.each([
    ['character count', () => ({ ...DEFAULT_VAULT_RESTORE_LIMITS, maxBundleChars: bundle.length - 1 })],
    ['record count', () => ({ ...DEFAULT_VAULT_RESTORE_LIMITS, maxRecords: Object.keys(entriesOf(bundle)).length - 1 })],
    ['KDF cost', () => ({ ...DEFAULT_VAULT_RESTORE_LIMITS, maxScryptN: KDF.N / 2 })],
  ] as const)('enforces %s budget before wrong-passphrase KDF failure and destination access', async (_name, limits) => {
    const destination = target();
    const error = await failure(() => restoreVaultSnapshot(destination, bundle, 'wrong', validateExpected, limits()));
    privateFailure(error, 'RESTORE_RESOURCE_LIMIT');
    expect(destination.reads).toBe(0);
    expect(destination.attempts).toBe(0);
  });

  it('preserves exact encrypted text across 48 seeded legal JSON spellings and entry orders', async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.constantFrom(' ', '\n', '\r', '\t'), { maxLength: 24 }),
      fc.array(fc.constantFrom(' ', '\n', '\r', '\t'), { maxLength: 24 }),
      fc.boolean(),
      async (prefix, suffix, reverse) => {
        const pairs = Object.entries(entriesOf(bundle));
        if (reverse) pairs.reverse();
        const candidate = prefix.join('') + JSON.stringify({ entries: Object.fromEntries(pairs), v: 1 }) + suffix.join('');
        const destination = target();
        const receipt = await restoreVaultSnapshot(destination, candidate, PASS, validateExpected);
        expect(destination.value).toBe(candidate);
        expect(destination.commits).toBe(1);
        expect(receipt.canSpend).toBe(false);
      },
    ), { seed: 20_261_215, numRuns: 48 });
  });

  it('keeps all 32 seeded validator error payloads out of public errors and storage', async () => {
    await fc.assert(fc.asyncProperty(fc.string({ maxLength: 80 }), async (suffix) => {
      const secret = CANARY + suffix;
      const destination = target();
      const error = await failure(() => restoreVaultSnapshot(destination, bundle, PASS, () => Promise.reject(new Error(secret))));
      privateFailure(error, 'RESTORE_VALIDATION_FAILED');
      expect(String(error) + JSON.stringify(error)).not.toContain(secret);
      expect(destination.value).toBeUndefined();
      expect(destination.attempts).toBe(0);
    }), { seed: 20_261_216, numRuns: 32 });
  });

  it('rejects inherited budget fields as an incomplete host configuration', async () => {
    const limits = Object.create(DEFAULT_VAULT_RESTORE_LIMITS) as VaultRestoreLimits;
    const destination = target();
    const error = await failure(() => restoreVaultSnapshot(destination, bundle, PASS, validateExpected, limits));
    privateFailure(error, 'RESTORE_INVALID_LIMITS');
    expect(destination.reads).toBe(0);
  });

  it.each([
    ['missing field', () => ({ maxBundleChars: 1024 })],
    ['extra field', () => ({ ...DEFAULT_VAULT_RESTORE_LIMITS, extra: true })],
    ['revoked proxy', () => {
      const proxy = Proxy.revocable({ ...DEFAULT_VAULT_RESTORE_LIMITS }, {});
      proxy.revoke();
      return proxy.proxy;
    }],
    ['throwing inspection', () => new Proxy({ ...DEFAULT_VAULT_RESTORE_LIMITS }, {
      ownKeys() { throw new Error(CANARY + PASS); },
    })],
  ] as const)('sanitizes %s limits without calling validator or destination', async (_name, makeLimits) => {
    const destination = target();
    let validated = false;
    const error = await failure(() => restoreVaultSnapshot(destination, bundle, PASS, () => { validated = true; }, makeLimits() as VaultRestoreLimits));
    privateFailure(error, 'RESTORE_INVALID_LIMITS');
    expect(validated).toBe(false);
    expect(destination.reads).toBe(0);
    expect(destination.attempts).toBe(0);
  });
});
