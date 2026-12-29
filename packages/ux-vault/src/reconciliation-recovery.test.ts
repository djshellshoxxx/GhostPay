import { createDecipheriv, hkdfSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PortableVaultError, type ReconciliationRecord, type ReconciliationScope } from './portable.js';
import {
  MemoryCasStore, api, emptyDocument, encryptDocument, openVault, scope, storeKey, VIEWING_KEY_FILL,
} from './reconciliation-receipts.testutil.js';

/**
 * BL-01: a stored vault the viewing key cannot open (corrupt, truncated, wrong scope, or an authentic envelope whose
 * document fails validation) must be exportable byte for byte and discardable only by an explicit compare-and-swap of
 * exactly that text. Synthetic data only. Corruption cases use a fixed seed.
 */

const NOW = 1_800_000_000_000;
const OLD_RECORDED_AT = 1_700_000_000_000;

const KEYS = {
  changed: 'error.reconciliationVault.storedReconciliationDataChangedAndWasNotDiscarded',
  raced: 'error.reconciliationVault.storedReconciliationDataChangedWhileDiscardingAndWasNotDiscarded',
  readable: 'error.reconciliationVault.storedReconciliationDataIsReadableAndWasNotDiscarded',
  nothing: 'error.reconciliationVault.noStoredReconciliationDataToExport',
  locked: 'error.reconciliationVault.theReconciliationVaultIsLocked',
  stale: 'error.reconciliationVault.reconciliationVaultActionBecameStale',
  newer: 'error.reconciliationVault.thisReconciliationDataWasMadeByANewerGhostPayAndCannot',
  format: 'error.reconciliationVault.invalidEncryptedReconciliationFormat',
  limit: 'error.reconciliationVault.invalidReconciliationDocumentOrRecordLimit',
} as const;

const otherScope: ReconciliationScope = { sellerKeyId: 'b'.repeat(64), chainId: scope.chainId };

function record(options: { tx: number; block: number; recordedAt: number; stealth?: number }): ReconciliationRecord {
  const tx = `0x${options.tx.toString(16).padStart(64, '0')}`;
  const blockHash = `0x${options.block.toString(16).padStart(64, '0')}`;
  const stealthAddress = `0x${(options.stealth ?? 0x66).toString(16).padStart(40, '0')}`;
  return {
    version: 1,
    ...scope,
    transactionHash: tx,
    blockNumber: String(options.block),
    blockHash,
    blockTimestamp: '1500',
    logIndex: 0,
    stealthAddress,
    asset: 'native',
    amountMinorUnits: '100',
    viewTagMatched: true,
    recordedAt: options.recordedAt,
    evidenceStatus: 'verified-at-scan',
    evidenceSource: 'verified-router-scan',
    id: `${scope.sellerKeyId}:${scope.chainId}:${tx}:${stealthAddress}:${blockHash}:0`,
  };
}

/** Decrypts a stored envelope with the test viewing key; mirrors the vault's HKDF and AES-GCM construction. */
function decryptStored(text: string): Record<string, unknown> {
  const value = JSON.parse(text) as { sellerKeyId: string; chainId: number; salt: string; iv: string; ciphertext: string };
  const { ciphertext, ...header } = value;
  const key = hkdfSync('sha256', Buffer.alloc(32, VIEWING_KEY_FILL), Buffer.from(header.salt, 'hex'),
    `GhostPay/reconciliation/v1/aes-gcm|${header.sellerKeyId}:${header.chainId}`, 32);
  const bytes = Buffer.from(ciphertext, 'hex');
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(header.iv, 'hex'));
  decipher.setAAD(Buffer.from(JSON.stringify(header)));
  decipher.setAuthTag(bytes.subarray(bytes.length - 16));
  const plain = Buffer.concat([decipher.update(bytes.subarray(0, bytes.length - 16)), decipher.final()]);
  return JSON.parse(plain.toString('utf8')) as Record<string, unknown>;
}

/** A valid stored vault holding one observation, produced by the real vault. */
async function validStoredText(): Promise<string> {
  const source = new MemoryCasStore();
  const vault = await openVault(source, { now: () => OLD_RECORDED_AT });
  await vault.save(record({ tx: 1, block: 100, recordedAt: OLD_RECORDED_AT }));
  return source.data.get(storeKey)!;
}

/** A stored envelope with the given header changes, still sealed under the test key for the original header. */
function envelopeWith(changes: Record<string, unknown>, body: unknown = emptyDocument()): string {
  return JSON.stringify({ ...(JSON.parse(encryptDocument(body)) as Record<string, unknown>), ...changes });
}

/** `newer` marks data a later GhostPay wrote: still unreadable, but named so the owner updates before discarding. */
interface Fixture { readonly name: string; readonly newer?: true; readonly text: () => Promise<string> | string }
const UNREADABLE: readonly Fixture[] = [
  { name: 'text that is not JSON', text: () => 'not json {' },
  { name: 'an empty string', text: () => '' },
  { name: 'JSON that is not an envelope', text: () => '{"hello":"world"}' },
  { name: 'a truncated valid envelope', text: async () => (await validStoredText()).slice(0, 120) },
  { name: 'an envelope sealed under another viewing key', text: () => encryptDocument(emptyDocument(), { keyFill: 99 }) },
  { name: 'an envelope for another seller scope', text: () => encryptDocument(emptyDocument(), { vaultScope: otherScope }) },
  { name: 'an authentic envelope whose document fails validation', text: () => encryptDocument(emptyDocument({ tombstones: ['not-this-scope'] })) },
  { name: 'an authentic envelope with an unsupported document version', newer: true, text: () => encryptDocument(emptyDocument({ version: 99 })) },
  { name: 'an envelope that claims a newer envelope version', newer: true, text: () => envelopeWith({ version: 2 }) },
  { name: 'an authentic envelope whose plaintext is not JSON', text: () => encryptDocument('plain string') },
];

async function seeded(text: string, options: Parameters<typeof openVault>[1] = {}) {
  const store = new MemoryCasStore();
  store.data.set(storeKey, text);
  const vault = await openVault(store, { now: () => NOW, ...options });
  return { store, vault };
}

describe('an unreadable stored vault stays fail closed on the normal paths', () => {
  it.each(UNREADABLE)('read, export, clear and register refuse $name and never write', async ({ text }) => {
    const stored = await text();
    const { store, vault } = await seeded(stored);
    await expect(vault.readState()).rejects.toBeInstanceOf(PortableVaultError);
    await expect(vault.read()).rejects.toBeInstanceOf(PortableVaultError);
    await expect(vault.exportEncrypted()).rejects.toBeInstanceOf(PortableVaultError);
    await expect(vault.clearRecords()).rejects.toBeInstanceOf(PortableVaultError);
    await expect(vault.clearInvoices()).rejects.toBeInstanceOf(PortableVaultError);
    expect(store.data.get(storeKey)).toBe(stored);
    expect(store.writes).toBe(0);
  });
});

describe('exportRaw', () => {
  it.each(UNREADABLE)('returns the exact stored text of $name without decrypting it', async ({ text }) => {
    const stored = await text();
    const { store, vault } = await seeded(stored);
    await expect(vault.exportRaw()).resolves.toBe(stored);
    expect(store.data.get(storeKey)).toBe(stored);
    expect(store.writes).toBe(0);
  });

  it('refuses when nothing is stored, with its own error', async () => {
    const store = new MemoryCasStore();
    const vault = await openVault(store);
    await expect(vault.exportRaw()).rejects.toMatchObject({ translation: { key: KEYS.nothing } });
  });

  it('requires an unlocked vault and a current session', async () => {
    const { vault } = await seeded('garbage');
    vault.lock();
    await expect(vault.exportRaw()).rejects.toMatchObject({ translation: { key: KEYS.locked } });
    let allow = true;
    const guarded = await seeded('garbage', { guard: () => { if (!allow) throw new PortableVaultError({ key: KEYS.stale }); } });
    allow = false;
    await expect(guarded.vault.exportRaw()).rejects.toMatchObject({ translation: { key: KEYS.stale } });
  });
});

describe('inspectStored', () => {
  it('tells absent, readable and unreadable storage apart without exposing any text', async () => {
    const absent = await openVault(new MemoryCasStore());
    await expect(absent.inspectStored()).resolves.toEqual({ kind: 'absent' });

    const readable = await seeded(await validStoredText());
    await expect(readable.vault.inspectStored()).resolves.toEqual({ kind: 'readable' });

    for (const { text, newer } of UNREADABLE) {
      const { vault } = await seeded(await text());
      await expect(vault.inspectStored()).resolves.toEqual(newer === true ? { kind: 'unreadable', cause: 'newer-version' } : { kind: 'unreadable' });
    }
  });

  it('reports a guard failure as that failure, never as unreadable', async () => {
    let allow = true;
    const { vault } = await seeded(await validStoredText(), { guard: () => { if (!allow) throw new PortableVaultError({ key: KEYS.stale }); } });
    allow = false;
    await expect(vault.inspectStored()).rejects.toMatchObject({ translation: { key: KEYS.stale } });
    const locked = await seeded('garbage');
    locked.vault.lock();
    await expect(locked.vault.inspectStored()).rejects.toMatchObject({ translation: { key: KEYS.locked } });
  });
});

describe('discardUnreadable', () => {
  it.each(UNREADABLE)('replaces $name with an encrypted empty vault through one compare-and-swap of exactly that text', async ({ text }) => {
    const stored = await text();
    const { store, vault } = await seeded(stored);
    const calls: Array<{ key: string; expected: string | null }> = [];
    const swap = store.compareAndSwap.bind(store);
    store.compareAndSwap = (key, expected, next, guard) => { calls.push({ key, expected }); return swap(key, expected, next, guard); };

    await vault.discardUnreadable(stored);

    expect(calls).toEqual([{ key: storeKey, expected: stored }]);
    expect(store.commits).toBe(1);
    const next = store.data.get(storeKey)!;
    expect(next).not.toBe(stored);
    expect(next).not.toContain('records');
    await expect(vault.readState()).resolves.toMatchObject({ records: [], readOnly: false, invoices: [], receipts: [] });
    await expect(vault.inspectStored()).resolves.toEqual({ kind: 'readable' });
  });

  it('writes an empty document that carries a local invalidation cutoff from block 0 at the discard time', async () => {
    const { store, vault } = await seeded('garbage');
    await vault.discardUnreadable('garbage');
    expect(decryptStored(store.data.get(storeKey)!)).toEqual({
      version: 3, records: [], invalidatedFrom: '0', invalidatedAt: NOW, tombstones: [], saturated: false, invoices: [], receipts: [],
    });
  });

  it('refuses a stale expected text without writing', async () => {
    const stored = 'first corrupt text';
    const { store, vault } = await seeded(stored);
    const exported = await vault.exportRaw();
    store.data.set(storeKey, 'second corrupt text written by another tab');
    await expect(vault.discardUnreadable(exported)).rejects.toMatchObject({ translation: { key: KEYS.changed } });
    expect(store.data.get(storeKey)).toBe('second corrupt text written by another tab');
    expect(store.writes).toBe(0);
  });

  it('refuses when the stored text is not the text the caller was shown, even if both are unreadable', async () => {
    const { store, vault } = await seeded('stored one');
    await expect(vault.discardUnreadable('something else')).rejects.toMatchObject({ translation: { key: KEYS.changed } });
    expect(store.data.get(storeKey)).toBe('stored one');
    expect(store.writes).toBe(0);
  });

  const hostile: readonly unknown[] = [123, null, undefined, {}, ['x']];
  it.each(hostile)('refuses a non-string or hostile expected text (%j)', async (value) => {
    const { store, vault } = await seeded('stored one');
    await expect(vault.discardUnreadable(value as string)).rejects.toMatchObject({ translation: { key: KEYS.changed } });
    expect(store.data.get(storeKey)).toBe('stored one');
    expect(store.writes).toBe(0);
  });

  it('refuses when nothing is stored', async () => {
    const store = new MemoryCasStore();
    const vault = await openVault(store, { now: () => NOW });
    await expect(vault.discardUnreadable('anything')).rejects.toMatchObject({ translation: { key: KEYS.changed } });
    expect(store.data.has(storeKey)).toBe(false);
    expect(store.writes).toBe(0);
  });

  it('never discards a readable vault, even with its exact text', async () => {
    const stored = await validStoredText();
    const { store, vault } = await seeded(stored);
    await expect(vault.discardUnreadable(stored)).rejects.toMatchObject({ translation: { key: KEYS.readable } });
    expect(store.data.get(storeKey)).toBe(stored);
    expect(store.writes).toBe(0);
    await expect(vault.read()).resolves.toHaveLength(1);
  });

  it('keeps a writer that wins the race: a lost compare-and-swap never overwrites', async () => {
    const { store, vault } = await seeded('corrupt');
    const winner = await validStoredText();
    store.beforeSwap = () => { store.data.set(storeKey, winner); };
    await expect(vault.discardUnreadable('corrupt')).rejects.toMatchObject({ translation: { key: KEYS.raced } });
    expect(store.data.get(storeKey)).toBe(winner);
    expect(store.commits).toBe(0);
  });

  it('treats a store that reports a conflict as a lost race', async () => {
    const { store, vault } = await seeded('corrupt');
    store.failures.push('conflict');
    await expect(vault.discardUnreadable('corrupt')).rejects.toMatchObject({ translation: { key: KEYS.raced } });
    expect(store.data.get(storeKey)).toBe('corrupt');
  });

  it('lets a store failure surface unchanged and leaves the stored text alone', async () => {
    const { store, vault } = await seeded('corrupt');
    store.failures.push('quota');
    await expect(vault.discardUnreadable('corrupt')).rejects.toMatchObject({ name: 'QuotaExceededError' });
    expect(store.data.get(storeKey)).toBe('corrupt');
    expect(store.commits).toBe(0);
  });

  it('leaves the stored text alone when the storage transaction aborts, so the same discard can be retried', async () => {
    const { store, vault } = await seeded('corrupt');
    store.failures.push('abort');
    await expect(vault.discardUnreadable('corrupt')).rejects.toThrow('transaction aborted');
    expect(store.data.get(storeKey)).toBe('corrupt');
    expect(store.commits).toBe(0);
    await vault.discardUnreadable('corrupt');
    expect(store.commits).toBe(1);
    await expect(vault.inspectStored()).resolves.toEqual({ kind: 'readable' });
  });

  it('reports a commit whose completion was lost as a failure, and refuses the retry as a changed text', async () => {
    let notified = 0;
    const notifying = (await import('./portable.js')).createReconciliationApi({ notify: () => { notified++; } });
    const store = new MemoryCasStore();
    store.data.set(storeKey, 'corrupt');
    const vault = new notifying.ReconciliationVault(store, scope, () => undefined, () => NOW);
    await vault.unlock(new Uint8Array(32).fill(VIEWING_KEY_FILL));
    store.failures.push('throw-after-commit');

    await expect(vault.discardUnreadable('corrupt')).rejects.toThrow('connection lost after commit');
    // The write did land: the vault is now the empty one, and no change was announced for a failed call.
    expect(store.commits).toBe(1);
    expect(notified).toBe(0);
    const written = store.data.get(storeKey)!;
    expect(written).not.toBe('corrupt');
    await expect(vault.inspectStored()).resolves.toEqual({ kind: 'readable' });
    // Retrying with the text that was exported must not overwrite what is there now.
    await expect(vault.discardUnreadable('corrupt')).rejects.toMatchObject({ translation: { key: KEYS.changed } });
    await expect(vault.discardUnreadable(written)).rejects.toMatchObject({ translation: { key: KEYS.readable } });
    expect(store.data.get(storeKey)).toBe(written);
    expect(store.commits).toBe(1);
  });

  it('does not discard when the session guard fails inside the storage transaction', async () => {
    let allow = true;
    const { store, vault } = await seeded('corrupt', { guard: () => { if (!allow) throw new PortableVaultError({ key: KEYS.stale }); } });
    store.beforeSwap = () => { allow = false; };
    await expect(vault.discardUnreadable('corrupt')).rejects.toMatchObject({ translation: { key: KEYS.stale } });
    expect(store.data.get(storeKey)).toBe('corrupt');
    expect(store.commits).toBe(0);
  });

  it('does not discard when the vault is locked or re-unlocked while the action is in flight', async () => {
    const { store, vault } = await seeded('corrupt');
    store.beforeSwap = async () => {
      vault.lock();
      await vault.unlock(new Uint8Array(32).fill(VIEWING_KEY_FILL));
    };
    await expect(vault.discardUnreadable('corrupt')).rejects.toMatchObject({ translation: { key: KEYS.stale } });
    expect(store.data.get(storeKey)).toBe('corrupt');

    const locked = await seeded('corrupt');
    locked.vault.lock();
    await expect(locked.vault.discardUnreadable('corrupt')).rejects.toMatchObject({ translation: { key: KEYS.locked } });
    expect(locked.store.data.get(storeKey)).toBe('corrupt');
    expect(locked.store.writes).toBe(0);
  });

  it('lets exactly one of two tabs discard the same unreadable text', async () => {
    const store = new MemoryCasStore();
    store.data.set(storeKey, 'corrupt');
    const first = await openVault(store, { now: () => NOW });
    const second = await openVault(store, { now: () => NOW + 1 });
    const results = await Promise.allSettled([first.discardUnreadable('corrupt'), second.discardUnreadable('corrupt')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    // Both tabs read the same unreadable text first, so the loser fails at the swap, not at the text check.
    expect(lost.reason).toMatchObject({ translation: { key: KEYS.raced } });
    expect(store.commits).toBe(1);
    await expect(first.inspectStored()).resolves.toEqual({ kind: 'readable' });
  });

  it('announces the change so other tabs refresh', async () => {
    let notified = 0;
    const notifying = (await import('./portable.js')).createReconciliationApi({ notify: () => { notified++; } });
    const store = new MemoryCasStore();
    store.data.set(storeKey, 'corrupt');
    const vault = new notifying.ReconciliationVault(store, scope, () => undefined, () => NOW);
    await vault.unlock(new Uint8Array(32).fill(VIEWING_KEY_FILL));
    await vault.discardUnreadable('corrupt');
    expect(notified).toBe(1);
  });
});

describe('after a discard', () => {
  it('is writable and the next verified match persists, so a scan checkpoint can advance again', async () => {
    const { store, vault } = await seeded('corrupt');
    await expect(vault.save(record({ tx: 2, block: 120, recordedAt: NOW + 5 }))).rejects.toBeInstanceOf(PortableVaultError);
    await vault.discardUnreadable('corrupt');

    const match = {
      chainId: scope.chainId,
      announcement: {
        id: 'a', transactionHash: `0x${'b'.repeat(64)}`, blockNumber: 120n, blockHash: `0x${'c'.repeat(64)}`, logIndex: 3,
        schemeId: 1n, caller: `0x${'1'.repeat(40)}`, stealthAddress: `0x${'d'.repeat(40)}`,
        ephemeralPublicKey: `0x02${'2'.repeat(64)}`, metadata: '0x', blockTimestamp: '1500',
      },
      stealthAddress: `0x${'d'.repeat(40)}`,
      metadata: { kind: 'native', token: '0x', netAmount: 2_500_000n, viewTag: 5 },
      viaRouter: true, tagMatches: true, receipt: 'verified',
    } as unknown as Parameters<typeof api.recordFromVerifiedMatch>[0];
    const fresh = api.recordFromVerifiedMatch(match, scope.sellerKeyId, undefined, NOW + 10);
    await vault.save(fresh);
    const state = await vault.readState();
    expect(state.readOnly).toBe(false);
    expect(state.records.map((r) => r.id)).toEqual([fresh.id]);
    expect(state.records[0]).toMatchObject({ provenance: 'live-scan', evidenceStatus: 'verified-at-scan' });
    expect(store.commits).toBe(2);
  });

  it('lets a scan page be recorded again, which is what lets the scan checkpoint advance', async () => {
    const { vault } = await seeded('corrupt');
    const page = { from: 0n, through: 10n, canonicalHash: () => Promise.resolve(`0x${'5'.repeat(64)}`) };
    // Before the discard every page fails to persist, so the scan keeps its checkpoint where it was.
    await expect(vault.observeInvoicePayments([], undefined, page)).rejects.toBeInstanceOf(PortableVaultError);
    await vault.discardUnreadable('corrupt');
    await expect(vault.observeInvoicePayments([], undefined, page)).resolves.toBeUndefined();
  });

  it('keeps the cutoff through later writes', async () => {
    const { store, vault } = await seeded('corrupt');
    await vault.discardUnreadable('corrupt');
    await vault.save(record({ tx: 3, block: 130, recordedAt: NOW + 1 }));
    expect(decryptStored(store.data.get(storeKey)!)).toMatchObject({ invalidatedFrom: '0', invalidatedAt: NOW });
  });

  it('marks every record of a pre-discard backup invalid, so lost tombstones cannot be bypassed', async () => {
    // A backup taken while the vault was healthy: it holds an observation whose block a later reorg replaced.
    const oldBackup = await (async () => {
      const source = new MemoryCasStore();
      const vault = await openVault(source, { now: () => OLD_RECORDED_AT });
      await vault.save(record({ tx: 4, block: 140, recordedAt: OLD_RECORDED_AT }));
      return vault.exportEncrypted();
    })();

    // Control: a vault that was never discarded has no cutoff, so the backup record is restored as it was.
    const control = await openVault(new MemoryCasStore(), { now: () => NOW });
    expect(await control.previewImport(oldBackup)).toMatchObject({ recordCount: 1, invalidatedCount: 0 });

    const { vault } = await seeded('corrupt');
    await vault.discardUnreadable('corrupt');
    const preview = await vault.previewImport(oldBackup);
    expect(preview).toMatchObject({ recordCount: 1, invalidatedCount: 1 });
    await vault.activateImport(preview);
    const [restored] = (await vault.readState()).records;
    expect(restored).toMatchObject({ evidenceStatus: 'invalidated-after-reorg', provenance: 'imported-history' });
  });

  it('lets a fresh verified rescan of the same observation replace its precautionary invalidation', async () => {
    const old = record({ tx: 5, block: 150, recordedAt: OLD_RECORDED_AT });
    const backup = await (async () => {
      const vault = await openVault(new MemoryCasStore(), { now: () => OLD_RECORDED_AT });
      await vault.save(old);
      return vault.exportEncrypted();
    })();
    const { vault } = await seeded('corrupt');
    await vault.discardUnreadable('corrupt');
    await vault.activateImport(await vault.previewImport(backup));
    await vault.save({ ...old, recordedAt: NOW + 50 });
    const [again] = (await vault.readState()).records;
    expect(again).toMatchObject({ id: old.id, evidenceStatus: 'verified-at-scan', provenance: 'live-scan' });
  });

  it('does not cover observations recorded after the discard when a later backup is restored', async () => {
    const { vault } = await seeded('corrupt');
    await vault.discardUnreadable('corrupt');
    const later = await (async () => {
      const source = new MemoryCasStore();
      const other = await openVault(source, { now: () => NOW + 1_000 });
      await other.save(record({ tx: 6, block: 160, recordedAt: NOW + 1_000 }));
      return other.exportEncrypted();
    })();
    expect(await vault.previewImport(later)).toMatchObject({ recordCount: 1, invalidatedCount: 0 });
  });
});

describe('a session guard that fails at any step', () => {
  /** Allows `remaining` further guard calls, then fails every later one; a negative count never fails. */
  const budget = (state: { remaining: number }) => (): void => {
    if (state.remaining === 0) throw new PortableVaultError({ key: KEYS.stale });
    if (state.remaining > 0) state.remaining--;
  };
  const STEPS = 30;

  it('never makes a readable vault look unreadable and never discards it', async () => {
    const healthy = await validStoredText();
    for (let allowed = 0; allowed < STEPS; allowed++) {
      const state = { remaining: -1 };
      const { store, vault } = await seeded(healthy, { guard: budget(state) });
      state.remaining = allowed;
      const inspected = await vault.inspectStored().then((value) => value, (error: unknown) => error);
      if (inspected instanceof Error) expect(inspected).toMatchObject({ translation: { key: KEYS.stale } });
      else expect(inspected).toEqual({ kind: 'readable' });
      state.remaining = allowed;
      await expect(vault.discardUnreadable(healthy)).rejects.toBeInstanceOf(PortableVaultError);
      expect(store.data.get(storeKey)).toBe(healthy);
      expect(store.commits).toBe(0);
    }
  });

  it('either discards an unreadable vault or fails with the guard error, never leaving a half-written vault', async () => {
    const outcomes = new Set<string>();
    for (let allowed = 0; allowed < STEPS; allowed++) {
      const state = { remaining: -1 };
      const { store, vault } = await seeded('corrupt', { guard: budget(state) });
      state.remaining = allowed;
      const result = await vault.discardUnreadable('corrupt').then(() => 'discarded', (error: unknown) => error);
      outcomes.add(result === 'discarded' ? 'discarded' : 'refused');
      if (result !== 'discarded') expect(result).toMatchObject({ translation: { key: KEYS.stale } });
      const stored = store.data.get(storeKey)!;
      // Either nothing was written, or the one committed write is a vault that opens.
      if (store.commits === 0) expect(stored).toBe('corrupt');
      else await expect((await openVault(store)).inspectStored()).resolves.toEqual({ kind: 'readable' });
    }
    expect(outcomes).toEqual(new Set(['discarded', 'refused']));
  });
});

describe('seeded corruption sweep', () => {
  it('every corrupted copy of a healthy vault is exported exactly, classified unreadable and discardable only by its own text', async () => {
    const healthy = await validStoredText();
    const envelope = JSON.parse(healthy) as { ciphertext: string };
    let seed = 0x9e3779b9;
    const next = (): number => { seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0; return seed; };
    const variants: string[] = [];
    for (let i = 0; i < 24; i++) {
      const at = next() % envelope.ciphertext.length;
      const flipped = envelope.ciphertext[at] === '0' ? '1' : '0';
      variants.push(healthy.replace(envelope.ciphertext, `${envelope.ciphertext.slice(0, at)}${flipped}${envelope.ciphertext.slice(at + 1)}`));
      variants.push(healthy.slice(0, 1 + (next() % (healthy.length - 1))));
    }
    for (const variant of variants) {
      expect(variant).not.toBe(healthy);
      const { store, vault } = await seeded(variant);
      await expect(vault.inspectStored()).resolves.toEqual({ kind: 'unreadable' });
      await expect(vault.exportRaw()).resolves.toBe(variant);
      await expect(vault.discardUnreadable(healthy)).rejects.toMatchObject({ translation: { key: KEYS.changed } });
      expect(store.data.get(storeKey)).toBe(variant);
      await vault.discardUnreadable(variant);
      await expect(vault.inspectStored()).resolves.toEqual({ kind: 'readable' });
    }
  });

  it('a readable vault is never reported unreadable, whatever it holds', async () => {
    const { vault } = await seeded(encryptDocument(emptyDocument({ invalidatedFrom: '5', invalidatedAt: 5 })));
    await expect(vault.inspectStored()).resolves.toEqual({ kind: 'readable' });
  });
});

describe('data written by a newer GhostPay', () => {
  const docVersion = (version: unknown): string => encryptDocument(emptyDocument({ version }));

  it.each([2, 3, 7, 1_000_000])('names an envelope version %i as newer, before any format check', async (version) => {
    const { vault } = await seeded(envelopeWith({ version }));
    await expect(vault.read()).rejects.toMatchObject({ translation: { key: KEYS.newer } });
    await expect(vault.previewImport(envelopeWith({ version }))).rejects.toMatchObject({ translation: { key: KEYS.newer } });
  });

  it('names a newer envelope even when its other fields no longer fit this format or scope', async () => {
    // A later format may add, drop or rename fields, so the version is read first.
    const future = JSON.stringify({ format: 'ghostpay-reconciliation', version: 2, sellerKeyId: 'x', unexpected: [1, 2] });
    const { vault } = await seeded(future);
    await expect(vault.read()).rejects.toMatchObject({ translation: { key: KEYS.newer } });
    await expect(vault.inspectStored()).resolves.toEqual({ kind: 'unreadable', cause: 'newer-version' });
  });

  it.each([0, -1, 1.5, '2', true, null, 2 ** 60])('keeps the generic format error for an envelope version of %j', async (version) => {
    const { vault } = await seeded(envelopeWith({ version }));
    await expect(vault.read()).rejects.toMatchObject({ translation: { key: KEYS.format } });
    await expect(vault.inspectStored()).resolves.toEqual({ kind: 'unreadable' });
  });

  it('does not call another file type, or JSON without a format, newer', async () => {
    for (const text of [
      envelopeWith({ format: 'ghostpay-stealth-keypair-v1', version: 2 }),
      JSON.stringify({ version: 2 }),
      JSON.stringify([{ format: 'ghostpay-reconciliation', version: 2 }]),
    ]) {
      const { vault } = await seeded(text);
      await expect(vault.read()).rejects.toMatchObject({ translation: { key: KEYS.format } });
      await expect(vault.inspectStored()).resolves.toEqual({ kind: 'unreadable' });
    }
  });

  it.each([4, 5, 99])('names an authenticated document version %i as newer, before the limit check', async (version) => {
    const stored = docVersion(version);
    const { store, vault } = await seeded(stored);
    await expect(vault.read()).rejects.toMatchObject({ translation: { key: KEYS.newer } });
    await expect(vault.previewImport(stored)).rejects.toMatchObject({ translation: { key: KEYS.newer } });
    expect(store.writes).toBe(0);
    // Whatever else a later document changed does not matter.
    const reshaped = encryptDocument({ version, entirelyNew: true });
    await expect(seeded(reshaped).then(({ vault: other }) => other.read())).rejects.toMatchObject({ translation: { key: KEYS.newer } });
  });

  // The strict JSON reader refuses negative and fractional numbers before the document is validated.
  it.each([
    [0, KEYS.limit], ['4', KEYS.limit], [null, KEYS.limit], [true, KEYS.limit],
    [-3, 'error.reconciliationVault.couldNotDecryptOrValidateTheReconciliationData'],
    [3.5, 'error.reconciliationVault.couldNotDecryptOrValidateTheReconciliationData'],
  ])('keeps the generic document error for a document version of %j', async (version, key) => {
    const { vault } = await seeded(docVersion(version));
    await expect(vault.read()).rejects.toMatchObject({ translation: { key } });
    await expect(vault.inspectStored()).resolves.toEqual({ kind: 'unreadable' });
  });

  it('does not call a newer envelope unreadable-by-key: a wrong key is still the generic failure, a newer document needs the right one', async () => {
    const wrongKey = encryptDocument(emptyDocument({ version: 4 }), { keyFill: 99 });
    const { vault } = await seeded(wrongKey);
    await expect(vault.read()).rejects.toMatchObject({ translation: { key: 'error.reconciliationVault.couldNotDecryptOrValidateTheReconciliationData' } });
    await expect(vault.inspectStored()).resolves.toEqual({ kind: 'unreadable' });
  });

  it('keeps the same export first, exact text discard for newer data, never discarding silently', async () => {
    for (const make of [(): string => docVersion(4), (): string => envelopeWith({ version: 2 })]) {
      const stored = make();
      const { store, vault } = await seeded(stored);
      await expect(vault.exportRaw()).resolves.toBe(stored);
      await expect(vault.discardUnreadable('something else')).rejects.toMatchObject({ translation: { key: KEYS.changed } });
      expect(store.data.get(storeKey)).toBe(stored);
      expect(store.writes).toBe(0);
      await vault.discardUnreadable(stored);
      expect(store.commits).toBe(1);
      await expect(vault.inspectStored()).resolves.toEqual({ kind: 'readable' });
    }
  });

  it('opens versions 1 to 3 as before', async () => {
    for (const version of [1, 2, 3]) {
      const stored = encryptDocument(version === 1
        ? { version, records: [], invalidatedFrom: null, tombstones: [], saturated: false }
        : emptyDocument({ version, ...(version === 2 ? { invalidatedAt: undefined } : {}) }));
      const { vault } = await seeded(stored);
      await expect(vault.inspectStored()).resolves.toEqual({ kind: 'readable' });
    }
  });
});
