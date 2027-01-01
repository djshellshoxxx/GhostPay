import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type JournalRecord, SettlementError, SettlementGuard, payloadContext } from '@ghostpay/settlement-provider';
import { type AppVault, type VaultError, RailgunVaultError, createVault, deleteAllRailgunData, deleteVault, exportRailgunBackup, openVault, vaultExists } from './index';
import { type FakeStorage, type RawStore, FakeIndexedDb, acceptedReport, dump, encodeStub, installLocalStorage, installLocks, keyId } from './storage.testutil';
import { writeAnchor } from './anchor';
import { coreOf } from './vault';

const APP_DB = 'ghostpay-railgun';
const ANCHOR = 'ghostpay.railgun.anchor';
const PASS = 'correct horse battery';
const D1 = 'sha256:' + '1'.repeat(64);
const D2 = 'sha256:' + '2'.repeat(64);
const ADDRESS = `0zk1${'q'.repeat(123)}`;
const utf8 = (s: string): Uint8Array<ArrayBuffer> => new Uint8Array(new TextEncoder().encode(s));
const text = (b: Uint8Array | null): string => new TextDecoder().decode(b ?? new Uint8Array());
const code = async (f: () => Promise<unknown>): Promise<VaultError | 'NO_ERROR'> => {
  try { await f(); } catch (e) { if (e instanceof RailgunVaultError) return e.code; throw e; }
  return 'NO_ERROR';
};
const settlementCode = async (f: () => Promise<unknown>): Promise<string> => {
  try { await f(); } catch (e) { if (e instanceof SettlementError) return e.code; throw e; }
  return 'NO_ERROR';
};
const record = (o: Partial<JournalRecord> = {}): JournalRecord => ({ intentDigest: D1, version: 1, state: 'authorized', everSubmitted: false, released: false, payload: utf8('p'), ...o });
let idb: FakeIndexedDb;
let local: FakeStorage;
const accept = (v: AppVault): Promise<void> => v.acceptFreshness(acceptedReport(), encodeStub);
const anchorG = (): number => (JSON.parse(local.map.get(ANCHOR) ?? '{"g":-1}') as { g: number }).g;

/** A vault with two journal records and one document, closed again. */
async function filled(): Promise<void> {
  const v = await createVault(PASS);
  await v.journal.putIfAbsent(record());
  await v.journal.putIfAbsent(record({ intentDigest: D2 }));
  await v.docs.put('profile', utf8('doc'));
  v.lock();
}

beforeEach(() => { idb = new FakeIndexedDb().install(); local = installLocalStorage(); installLocks(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('create, open and lock', () => {
  it('a vault exists after creation only; contents survive a lock and a reopen', async () => {
    expect(await vaultExists()).toBe(false);
    expect(idb.databases.size).toBe(0);
    expect(await code(() => openVault(PASS))).toBe('no-vault');
    expect(idb.databases.size).toBe(0);
    const v = await createVault(PASS);
    expect(await vaultExists()).toBe(true);
    expect([v.freshness, v.failed(), anchorG()]).toEqual(['ok', null, 0]);
    expect(await v.docs.get('inventory')).toBeNull();
    await v.docs.put('inventory', utf8('one'));
    await v.docs.put('inventory', utf8('two'));
    v.lock();
    const again = await openVault(PASS);
    expect(text(await again.docs.get('inventory'))).toBe('two');
    expect([again.freshness, anchorG()]).toEqual(['ok', 2]);
    expect(await again.contentKeySecret()).toHaveLength(32);
    expect(await again.contentKeySecret()).not.toEqual(await again.engineStoreKey());
  });

  it('RT-S03: a wrong passphrase opens nothing and changes nothing; a weak one creates nothing', async () => {
    expect(await code(() => createVault('ninechars'))).toBe('weak-passphrase');
    expect(idb.databases.size).toBe(0);
    await filled();
    const db = idb.snapshot(APP_DB);
    const anchor = local.map.get(ANCHOR);
    expect(await code(() => openVault('correct horse batterz'))).toBe('wrong-passphrase');
    expect([idb.snapshot(APP_DB), local.map.get(ANCHOR)]).toEqual([db, anchor]);
  });

  it('RT-S03: stored iterations below or above the bounds are refused', async () => {
    await filled();
    const row = idb.rows(APP_DB, 'vault').get(keyId('header'));
    for (const iter of [1, 599_999, 2_000_001]) {
      (row as { value: object }).value = { ...(row?.value as object), iter };
      expect(await code(() => openVault(PASS))).toBe('corrupt');
    }
  });

  it('a second vault is refused while any data is left, also when only the header is gone', async () => {
    await filled();
    expect(await code(() => createVault(PASS))).toBe('vault-exists');
    idb.rows(APP_DB, 'vault').clear();
    expect(await vaultExists()).toBe(true);
    expect(await code(() => createVault(PASS))).toBe('vault-exists');
    expect(await code(() => openVault(PASS))).toBe('corrupt');
    await deleteVault();
    expect([await vaultExists(), local.map.has(ANCHOR)]).toEqual([false, false]);
    expect((await createVault(PASS)).freshness).toBe('ok');
  });

  it('WP3-V5: while another page holds a deleted database open, every call answers with unavailable instead of hanging', async () => {
    (await createVault(PASS)).lock();
    const release = idb.holdOpen(APP_DB);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const answers = [deleteVault(), vaultExists(), openVault(PASS), createVault(PASS)].map((p) => code(() => p));
    await new Promise((r) => { setImmediate(() => setImmediate(r)); });
    vi.advanceTimersByTime(60_000);
    expect(await Promise.all(answers)).toEqual(['unavailable', 'unavailable', 'unavailable', 'unavailable']);
    vi.useRealTimers();
    release();
    // The browser now finishes the delete, and the late opens leave nothing behind.
    expect(await vaultExists()).toBe(false);
    expect(idb.databases.size).toBe(0);
    expect((await createVault(PASS)).freshness).toBe('ok');
  });

  it('after lock every call is refused and nothing is written', async () => {
    const v = await createVault(PASS);
    await v.journal.putIfAbsent(record());
    const sealed = await v.seal(utf8('x'), { intentDigest: D1, version: 1, state: 'authorized' });
    v.lock();
    v.lock();
    const before = idb.snapshot(APP_DB);
    for (const f of [
      () => v.journal.get(D1), () => v.journal.list(), () => v.journal.putIfAbsent(record({ intentDigest: D2 })), () => v.journal.compareAndSet(D1, 1, record({ version: 2 })),
      () => v.sessions.get('k'), () => v.docs.get('profile'), () => v.docs.put('profile', utf8('x')), () => v.contentKeySecret(), () => v.engineStoreKey(),
      () => v.seal(utf8('x'), { intentDigest: D1, version: 1, state: 'authorized' }), () => v.open(sealed, { intentDigest: D1, version: 1, state: 'authorized' }), () => accept(v),
    ]) expect(await code(f)).toBe('locked');
    expect(idb.snapshot(APP_DB)).toEqual(before);
  });

  it('a lock during a write lets the running transaction finish, keeps the anchor in step and refuses the queued ones', async () => {
    const v = await createVault(PASS);
    const results: Promise<unknown>[] = [];
    idb.onPut = () => { idb.onPut = null; v.lock(); };
    results.push(v.docs.put('profile', utf8('a')), v.docs.put('inventory', utf8('b')));
    expect((await Promise.allSettled(results)).map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(anchorG()).toBe(1);
    const again = await openVault(PASS);
    expect([again.freshness, text(await again.docs.get('profile')), await again.docs.get('inventory')]).toEqual(['ok', 'a', null]);
  });
});

describe('data at rest', () => {
  it('RT-S01: a raw dump of the database holds no address, digest, amount, key name or state word', async () => {
    const v = await createVault(PASS);
    const guard = new SettlementGuard(v.journal);
    const contentKey = `gp-ck:${'c'.repeat(64)}`;
    const seal = (s: string, version: number, state: JournalRecord['state']): Promise<Uint8Array> => v.seal(utf8(s), { intentDigest: D1, version, state });
    const amount = '"amount":"1234567890123456789"';
    await guard.acquire(D1, await seal(amount, 1, 'authorized'), { contentKey, exclusive: true });
    await guard.advance(D1, 1, 'submitted', await seal(amount, 2, 'submitted'));
    await v.docs.put('profile', utf8(`{"address":"${ADDRESS}"}`));
    await v.docs.put(`submissions:${D1}`, utf8('0xfeedface'));
    await v.docs.put(`invoice:0x${'d'.repeat(64)}`, utf8('{}'));
    await v.sessions.putIfAbsent({ key: 'railgun-restore:sha256:' + 'e'.repeat(64), version: 1, payload: utf8('"phase":"reconciling"') });
    const raw = dump(idb.raw(APP_DB)) + JSON.stringify([...local.map]);
    expect(raw).toContain('PBKDF2-SHA256'); // the dump does see plain text
    for (const s of [ADDRESS, ADDRESS.slice(4, 40), '1'.repeat(64), 'd'.repeat(64), 'e'.repeat(64), contentKey, '1234567890', 'feedface', 'submitted', 'authorized', 'reconciling',
      'profile', 'submissions', 'invoice', 'railgun-restore', PASS]) {
      expect(raw, s).not.toContain(s);
      expect(raw, s).not.toContain(Buffer.from(s).toString('hex'));
      expect(raw, s).not.toContain(Buffer.from(s).toString('base64').replace(/=+$/, '').slice(0, -1));
    }
  });

  it('RT-S01: errors of every failing call hold no passphrase, plaintext, key or record content', async () => {
    const v = await createVault(PASS);
    const errors: unknown[] = [];
    const collect = async (f: () => Promise<unknown>): Promise<void> => { await f().catch((e: unknown) => errors.push(e)); };
    const secret = 'plain-secret-0zk1abc';
    const sealed = await v.seal(utf8(secret), { intentDigest: D1, version: 1, state: 'authorized' });
    await collect(() => v.open(sealed, { intentDigest: D2, version: 1, state: 'authorized' }));
    await collect(() => v.docs.put(secret as never, utf8(secret)));
    await collect(() => v.journal.putIfAbsent({ ...record(), extra: [secret, () => 1] } as never));
    idb.onPut = () => { throw new DOMException(secret, 'UnknownError'); };
    await collect(() => v.docs.put('profile', utf8(secret)));
    v.lock();
    await collect(() => v.docs.get('profile'));
    await collect(() => openVault('another passphrase'));
    await collect(() => createVault(PASS));
    expect(errors).toHaveLength(7);
    for (const e of errors) {
      expect(e).toBeInstanceOf(RailgunVaultError);
      const all = [(e as Error).message, (e as Error).stack, (e as Error).cause, JSON.stringify(e)].map(String).join('\n').replace(/^.*\bat .*$/gm, '');
      expect(all).not.toMatch(/plain-secret|another passphrase|correct horse|sha256:|[0-9a-f]{24}/);
    }
  });
});

describe('tampering', () => {
  /** Applies `change` to the raw rows of a filled vault and tries to open it. */
  const opened = async (change: () => void): Promise<VaultError | 'NO_ERROR'> => {
    change();
    const [before, anchor] = [idb.snapshot(APP_DB), local.map.get(ANCHOR)];
    const result = await code(() => openVault(PASS));
    expect([idb.snapshot(APP_DB), local.map.get(ANCHOR)]).toEqual([before, anchor]); // nothing is repaired or deleted
    return result;
  };
  let clean: ReturnType<FakeIndexedDb['snapshot']>;
  beforeEach(async () => { await filled(); clean = idb.snapshot(APP_DB); });

  it('RT-S02: a record under another id or in another store is corrupt', async () => {
    const journal = (): RawStore => idb.rows(APP_DB, 'journal');
    expect(await opened(() => { // two records swap places
      const [a, b] = [...journal().values()];
      if (a !== undefined && b !== undefined) [a.value, b.value] = [b.value, a.value];
    })).toBe('corrupt');
    idb.restore(APP_DB, clean);
    expect(await opened(() => { // same id, other store
      const [id, row] = [...journal()][0] ?? ['', undefined];
      journal().delete(id);
      if (row !== undefined) idb.rows(APP_DB, 'sessions').set(id, row);
    })).toBe('corrupt');
  });

  it('RT-S04: a removed, added, replaced or replayed single record is corrupt', async () => {
    const journal = (): RawStore => idb.rows(APP_DB, 'journal');
    const v = await openVault(PASS);
    await v.journal.compareAndSet(D1, 1, record({ version: 2, state: 'proving' }));
    v.lock();
    const now = idb.snapshot(APP_DB);
    const old = clean.stores.get('journal') ?? (new Map() as RawStore);
    const changed = [...journal()].find(([id, r]) => JSON.stringify(old.get(id)?.value) !== JSON.stringify(r.value))?.[0] ?? '';
    const oldRow = old.get(changed);
    if (oldRow === undefined) throw new Error('no changed record');
    const key = new Uint8Array(32).fill(1);
    for (const change of [
      () => { journal().delete(changed); },
      () => { journal().set(changed, structuredClone(oldRow)); }, // an earlier version of this record
      () => { journal().set(keyId(key), { key, value: structuredClone(oldRow.value) }); },
      () => { journal().set(keyId('text'), { key: 'text', value: structuredClone(oldRow.value) }); },
      () => { journal().clear(); },
      () => { idb.rows(APP_DB, 'meta').clear(); },
      () => { idb.rows(APP_DB, 'meta').set(keyId('other'), { key: 'other', value: 1 }); },
      () => { idb.rows(APP_DB, 'vault').set(keyId('other'), { key: 'other', value: 1 }); },
      () => { const m = clean.stores.get('meta')?.get(keyId('manifest')); if (m !== undefined) idb.rows(APP_DB, 'meta').set(keyId('manifest'), structuredClone(m)); }, // an earlier manifest
    ]) {
      expect(await opened(change)).toBe('corrupt');
      idb.restore(APP_DB, now);
    }
    expect(await opened(() => undefined)).toBe('NO_ERROR');
  });

  it('RT-S12: a header, record or manifest of a newer format is refused and kept', async () => {
    for (const store of ['vault', 'journal', 'meta']) {
      expect(await opened(() => { for (const r of idb.rows(APP_DB, store).values()) r.value = { ...(r.value as object), f: 2 }; })).toBe('newer-version');
      expect(await code(() => createVault(PASS))).toBe('vault-exists');
      idb.restore(APP_DB, clean);
    }
    idb.raw(APP_DB).version = 2;
    expect(await vaultExists()).toBe(true);
    expect(await code(() => openVault(PASS))).toBe('newer-version');
    expect(await code(() => createVault(PASS))).toBe('newer-version');
    expect(idb.raw(APP_DB).stores.get('journal')?.size).toBe(2);
  });
});

describe('rollback anchor', () => {
  const reopen = async (): Promise<AppVault> => openVault(PASS);

  it('RT-S05: an older copy of the database is rolled-back, also after more writes and another reload, until accepted', async () => {
    await filled(); // generation 3
    const old = idb.snapshot(APP_DB);
    let v = await reopen();
    await v.docs.put('profile', utf8('newer'));
    await v.docs.put('profile', utf8('newest'));
    v.lock();
    const newest = idb.snapshot(APP_DB);
    expect(anchorG()).toBe(5);
    idb.restore(APP_DB, old);
    v = await reopen();
    expect([v.freshness, v.failed()]).toEqual(['rolled-back', null]);
    // Restore work writes sessions. That must not let the generation grow past the anchor and hide the rollback.
    for (let i = 0; i < 4; i++) await v.docs.put('profile', utf8(String(i)));
    v.lock();
    v = await reopen();
    expect(v.freshness).toBe('rolled-back');
    await accept(v);
    expect(v.freshness).toBe('ok');
    v.lock();
    v = await reopen();
    expect([v.freshness, text(await v.docs.get('profile'))]).toEqual(['ok', '3']);
    v.lock();
    // Every earlier copy stays behind the anchor.
    for (const copy of [old, newest]) {
      idb.restore(APP_DB, copy);
      const back = await reopen();
      expect(back.freshness).toBe('rolled-back');
      back.lock();
    }
  });

  it('RT-S05: accepting goes above every earlier generation, so the newer state that was lost is an older copy too', async () => {
    await filled();
    const old = idb.snapshot(APP_DB); // 3
    let v = await reopen();
    await v.docs.put('profile', utf8('newer'));
    await v.docs.put('profile', utf8('newest'));
    v.lock();
    const lost = idb.snapshot(APP_DB); // 5
    idb.restore(APP_DB, old);
    v = await reopen();
    await accept(v);
    v.lock();
    expect(anchorG()).toBeGreaterThan(6);
    idb.restore(APP_DB, lost);
    expect((await reopen()).freshness).toBe('rolled-back');
  });

  it('RT-S05: a crash right after a write made while rolled-back still reads as rolled-back', async () => {
    await filled();
    const old = idb.snapshot(APP_DB);
    let v = await reopen();
    await v.docs.put('profile', utf8('newer'));
    v.lock();
    idb.restore(APP_DB, old); // 3, anchor 4
    v = await reopen();
    const set = local.setItem.bind(local);
    let writes = 0;
    local.setItem = (k, val) => { if (++writes > 1) throw new Error('the page is gone'); set(k, val); };
    await v.docs.put('profile', utf8('again')); // 4: the anchor must have moved first
    v.lock();
    expect((await reopen()).freshness).toBe('rolled-back');
  });

  it('RT-S06: a missing, damaged or foreign anchor is anchor-missing until accepted', async () => {
    const other = await createVault(PASS);
    await other.docs.put('profile', utf8('x'));
    other.lock();
    const foreign = local.map.get(ANCHOR) ?? '';
    await deleteVault();
    await filled();
    const good = JSON.parse(local.map.get(ANCHOR) ?? '{}') as { v: number; g: number; t: string };
    for (const bad of [
      null, '', '{', 'null', '[]', foreign, JSON.stringify({ ...good, g: 2 }), JSON.stringify({ ...good, g: 9 }), JSON.stringify({ ...good, v: 2 }), JSON.stringify({ ...good, x: 1 }),
      JSON.stringify({ ...good, t: 'zz' }), JSON.stringify({ ...good, g: '3' }),
    ]) {
      if (bad === null) local.map.delete(ANCHOR); else local.map.set(ANCHOR, bad);
      const v = await reopen();
      expect(v.freshness, String(bad)).toBe('anchor-missing');
      v.lock();
    }
    local.map.delete(ANCHOR);
    let v = await reopen();
    await v.docs.put('profile', utf8('y'));
    v.lock();
    v = await reopen();
    expect(v.freshness).toBe('anchor-missing');
    await accept(v);
    await accept(v); // nothing left to accept
    expect([v.freshness, anchorG() > 5]).toEqual(['ok', true]);
    v.lock();
    expect((await reopen()).freshness).toBe('ok');
    local.failRead = true;
    expect((await reopen()).freshness).toBe('anchor-missing');
  });

  it('RT-S06: a lower anchor (crash after a write) is repaired', async () => {
    let v = await createVault(PASS);
    await v.docs.put('profile', utf8('1'));
    const lower = local.map.get(ANCHOR) ?? '';
    await v.docs.put('profile', utf8('2'));
    v.lock();
    local.map.set(ANCHOR, lower);
    v = await reopen();
    expect([v.freshness, anchorG()]).toEqual(['ok', 2]);
  });

  it('RT-S06 WP3-V7 WP3-V8: a missing anchor is noticed after one write, and in a copy from right after the creation', async () => {
    let v = await createVault(PASS);
    const empty = idb.snapshot(APP_DB);
    await v.journal.putIfAbsent(record({ version: 2, state: 'submitted', everSubmitted: true }));
    v.lock();
    const one = idb.snapshot(APP_DB);
    for (const copy of [one, empty]) {
      idb.restore(APP_DB, copy);
      local.map.delete(ANCHOR);
      v = await reopen();
      expect([v.freshness, (await v.journal.list()).length]).toEqual(['anchor-missing', copy === one ? 1 : 0]);
      v.lock();
    }
  });

  it('T7: accepting without an anchor also leaves every earlier copy behind, although its generation is not known', async () => {
    const old = await createVault(PASS);
    old.lock();
    const first = idb.snapshot(APP_DB);
    let v = await reopen();
    for (let i = 0; i < 6; i++) await v.docs.put('profile', utf8(String(i)));
    v.lock();
    const newest = idb.snapshot(APP_DB); // 6
    idb.restore(APP_DB, first);
    local.map.delete(ANCHOR);
    v = await reopen();
    expect(v.freshness).toBe('anchor-missing');
    await accept(v);
    v.lock();
    idb.restore(APP_DB, newest);
    expect((await reopen()).freshness).toBe('rolled-back');
  });

  it('T8 WP3-V8: a second create that loses the race leaves the anchor of the first vault alone', async () => {
    const both = await Promise.allSettled([createVault(PASS), createVault(PASS)]);
    expect(both.map((x) => (x.status === 'fulfilled' ? 'ok' : (x.reason as RailgunVaultError).code)).sort()).toEqual(['ok', 'vault-exists']);
    for (const x of both) if (x.status === 'fulfilled') x.value.lock();
    expect((await reopen()).freshness).toBe('ok');
    // The same when the winner already wrote again: only the loser's own anchor is taken back.
    const undo = writeAnchor({ v: 1, g: 0, t: 'a' });
    writeAnchor({ v: 1, g: 7, t: 'b' });
    undo();
    expect(anchorG()).toBe(7);
  });

  it('WP3-V8: a create that fails leaves neither an anchor nor a vault', async () => {
    idb.onCommit = () => { throw new DOMException('full', 'QuotaExceededError'); };
    expect(await code(() => createVault(PASS))).toBe('quota');
    expect([local.map.size, await vaultExists()]).toEqual([0, false]);
  });

  it('WP3-V4: a vault whose anchor cannot be repaired opens for reading and for a backup, and writes nothing', async () => {
    for (const [failure, want] of [['QuotaExceededError', 'quota'], ['SecurityError', 'write-failed']] as const) {
      idb = new FakeIndexedDb().install();
      local = installLocalStorage();
      let v = await createVault(PASS);
      await v.journal.putIfAbsent(record());
      local.failWrite = new DOMException('no', failure);
      expect(await code(() => v.journal.compareAndSet(D1, 1, record({ version: 2, state: 'submitted', everSubmitted: true })))).toBe(want);
      v.lock();
      for (let i = 0; i < 2; i++) {
        v = await reopen();
        expect([v.failed(), v.freshness, (await v.journal.get(D1))?.state]).toEqual([want, 'ok', 'submitted']);
        expect(await exportRailgunBackup(v, 'another long passphrase', { address: ADDRESS, sequence: 1 })).toContain('ghostpay.railgun-backup/v1');
        const before = idb.snapshot(APP_DB);
        expect(await settlementCode(() => new SettlementGuard(v.journal).acquire(D2, utf8('b')))).toBe('JOURNAL_UNAVAILABLE');
        expect(await code(() => accept(v))).toBe(want);
        expect(idb.snapshot(APP_DB)).toEqual(before);
        v.lock();
      }
      local.failWrite = null;
      v = await reopen();
      expect([v.failed(), v.freshness, anchorG()]).toEqual([null, 'ok', 2]);
    }
  });

  it('WP3-V4: the anchor always takes the same room, so a full localStorage still takes the next one', async () => {
    const v = await createVault(PASS);
    const sizes = new Set<number | undefined>([local.map.get(ANCHOR)?.length]);
    for (let i = 0; i < 11; i++) { await v.docs.put('profile', utf8(String(i))); sizes.add(local.map.get(ANCHOR)?.length); }
    v.lock();
    local.map.delete(ANCHOR);
    const again = await reopen();
    await accept(again);
    sizes.add(local.map.get(ANCHOR)?.length);
    expect([sizes.size, anchorG() > 11]).toEqual([1, true]);
  });

  it('WP3-V3: a vault of unknown age records no new payment, but still reconciles the old ones, and does not latch', async () => {
    for (const freshness of ['rolled-back', 'anchor-missing'] as const) {
      idb = new FakeIndexedDb().install();
      local = installLocalStorage();
      let v = await createVault(PASS);
      await v.journal.putIfAbsent(record());
      const old = idb.snapshot(APP_DB);
      await v.docs.put('profile', utf8('newer'));
      v.lock();
      idb.restore(APP_DB, old);
      if (freshness === 'anchor-missing') local.map.delete(ANCHOR);
      v = await reopen();
      const guard = new SettlementGuard(v.journal);
      expect(v.freshness).toBe(freshness);
      for (const digest of [D2, D1]) expect(await code(() => v.journal.putIfAbsent(record({ intentDigest: digest })))).toBe('restore-required');
      expect(await settlementCode(() => guard.acquire(D2, utf8('b')))).toBe('JOURNAL_UNAVAILABLE');
      expect((await guard.advance(D1, 1, 'abandoned', utf8('p'))).state).toBe('abandoned');
      expect(await v.sessions.putIfAbsent({ key: 'k', version: 1, payload: utf8('s') })).toBe(true);
      expect(v.failed()).toBeNull();
      await accept(v);
      expect(await v.journal.putIfAbsent(record({ intentDigest: D2 }))).toBe(true);
    }
  });

  it('WP3-V1: only the report of a loss that was accepted after the vault was opened ends it, and its inventory is stored with it', async () => {
    await filled();
    local.map.delete(ANCHOR);
    const v = await reopen();
    const now = Math.floor(Date.now() / 1000);
    const before = idb.snapshot(APP_DB);
    for (const bad of [
      undefined, null, 'x', {}, acceptedReport({ phase: 'reconciling' }), acceptedReport({ journalCoverage: 'complete' }), acceptedReport({ journalLossAccepted: false }), { ...acceptedReport(), nextInventory: null },
      acceptedReport({}, { journalCoverage: 'complete' }), acceptedReport({}, { journalRecordCount: 2 }), acceptedReport({}, { journalRecordCount: null }), acceptedReport({}, { journalLossAcceptance: null }),
      acceptedReport({}, { journalLossAcceptance: { acceptedAt: now - 60, intents: [] } }), acceptedReport({}, { journalLossAcceptance: { acceptedAt: '9' as never, intents: [] } }),
    ]) expect(await code(() => v.acceptFreshness(bad as never, encodeStub))).toBe('restore-required');
    for (const encode of [undefined, () => { throw new Error('secret text'); }, () => Promise.reject(new Error('secret text')), () => Promise.resolve('x')]) {
      expect(await code(() => v.acceptFreshness(acceptedReport(), encode as never))).toBe('write-failed');
    }
    expect([v.freshness, v.failed(), idb.snapshot(APP_DB)]).toEqual(['anchor-missing', null, before]);
    const good = acceptedReport();
    await v.acceptFreshness(good, encodeStub);
    expect([v.freshness, text(await v.docs.get('inventory'))]).toEqual(['ok', `next ${JSON.stringify(good.nextInventory)}`]);
    await v.acceptFreshness(null as never, encodeStub); // a current vault needs nothing
    expect(v.freshness).toBe('ok');
  });

  it('T7: when the anchor cannot be written the vault stops writing', async () => {
    const v = await createVault(PASS);
    local.failWrite = new DOMException('full', 'QuotaExceededError');
    expect(await code(() => v.docs.put('profile', utf8('1')))).toBe('quota');
    local.failWrite = null;
    expect(v.failed()).toBe('quota');
    expect(await code(() => v.docs.put('profile', utf8('2')))).toBe('quota');
    v.lock();
    // The write itself had landed, so the next open repairs the anchor.
    const again = await openVault(PASS);
    expect([again.freshness, anchorG(), text(await again.docs.get('profile'))]).toEqual(['ok', 1, '1']);
    await deleteVault();
    local.failWrite = new DOMException('refused', 'SecurityError');
    expect(await code(() => createVault(PASS))).toBe('write-failed');
    expect(await vaultExists()).toBe(false);
  });
});

describe('writes', () => {
  it('RT-S08: an abort between the two puts leaves the old state, and the vault stops writing', async () => {
    const v = await createVault(PASS);
    await v.journal.putIfAbsent(record());
    const before = idb.snapshot(APP_DB);
    idb.onPut = (op) => { if (op.index === 1) throw new DOMException('gone', 'AbortError'); };
    expect(await code(() => v.journal.compareAndSet(D1, 1, record({ version: 2, state: 'proving' })))).toBe('write-failed');
    idb.onPut = null;
    expect(idb.snapshot(APP_DB)).toEqual(before);
    expect(v.failed()).toBe('write-failed');
    expect((await v.journal.get(D1))?.state).toBe('authorized');
    expect(await code(() => v.journal.compareAndSet(D1, 1, record({ version: 2, state: 'proving' })))).toBe('write-failed');
    v.lock();
    const again = await openVault(PASS);
    expect([again.freshness, again.failed(), (await again.journal.get(D1))?.version]).toEqual(['ok', null, 1]);
    expect(await again.journal.compareAndSet(D1, 1, record({ version: 2, state: 'proving' }))).toBe(true);
  });

  it('RT-S09: QuotaExceededError latches; the settlement guard refuses an authorization, also after room is back', async () => {
    const v = await createVault(PASS);
    const guard = new SettlementGuard(v.journal);
    await guard.acquire(D1, utf8('a'));
    idb.onCommit = () => { throw new DOMException('full', 'QuotaExceededError'); };
    expect(await settlementCode(() => guard.acquire(D2, utf8('b')))).toBe('JOURNAL_UNAVAILABLE');
    expect(v.failed()).toBe('quota');
    idb.onCommit = null;
    expect(await settlementCode(() => guard.acquire(D2, utf8('b')))).toBe('JOURNAL_UNAVAILABLE');
    expect(await settlementCode(() => guard.advance(D1, 1, 'submitted', utf8('c')))).toBe('JOURNAL_UNAVAILABLE');
    expect((await guard.records()).map((r) => [r.intentDigest, r.state])).toEqual([[D1, 'authorized']]);
  });

  it('a WebCrypto failure is a vault error too: no write, and no foreign error text', async () => {
    const v = await createVault(PASS);
    const before = idb.snapshot(APP_DB);
    const encrypt = vi.spyOn(crypto.subtle, 'encrypt').mockRejectedValue(new DOMException('engine detail', 'OperationError'));
    expect(await code(() => v.docs.put('profile', utf8('x')))).toBe('write-failed');
    encrypt.mockRestore();
    expect(v.failed()).toBe('write-failed');
    expect(idb.snapshot(APP_DB)).toEqual(before);
    v.lock();
    vi.stubGlobal('crypto', { getRandomValues: () => { throw new TypeError('no crypto here'); } }); // an insecure origin has no subtle
    expect(await code(() => openVault(PASS))).toBe('unavailable');
    await deleteVault();
    expect(await code(() => createVault(PASS))).toBe('unavailable');
  });

  it('MRG-1: a decryption that the browser did not finish says nothing about the passphrase or the data', async () => {
    await filled();
    const before = idb.snapshot(APP_DB);
    const real = crypto.subtle.decrypt.bind(crypto.subtle);
    for (const name of ['AbortError', 'NotSupportedError', 'UnknownError', 'InvalidAccessError']) { // Firefox gives the last two (SWP-2)
      for (const at of [1, 2]) { // the header, then the first record
        let n = 0;
        const decrypt = vi.spyOn(crypto.subtle, 'decrypt').mockImplementation((...a) => (++n === at ? Promise.reject(new DOMException('engine detail', name)) : real(...a)));
        expect(await code(() => openVault(PASS)), `${name} ${String(at)}`).toBe('unavailable');
        decrypt.mockRestore();
      }
    }
    expect(idb.snapshot(APP_DB)).toEqual(before);
    const v = await openVault(PASS);
    expect(v.freshness).toBe('ok');
    v.lock();
  });

  it('T8: a write by something else is a conflict, and the vault then neither reads nor writes', async () => {
    const v = await createVault(PASS);
    await v.journal.putIfAbsent(record());
    const other = await openVault(PASS); // the tab lock prevents this; the transaction check must hold without it
    expect(await other.journal.compareAndSet(D1, 1, record({ version: 2, state: 'proving' }))).toBe(true);
    const before = idb.snapshot(APP_DB);
    expect(await code(() => v.journal.compareAndSet(D1, 1, record({ version: 2, state: 'submitted', everSubmitted: true })))).toBe('conflict');
    expect(idb.snapshot(APP_DB)).toEqual(before);
    expect(v.failed()).toBe('conflict');
    for (const f of [() => v.journal.get(D1), () => v.journal.list(), () => v.docs.get('profile'), () => v.docs.put('profile', utf8('x'))]) expect(await code(f)).toBe('conflict');
  });

  it('a delete from another tab closes the vault: it neither reads, writes nor brings the database back', async () => {
    const v = await createVault(PASS);
    await v.journal.putIfAbsent(record());
    await deleteVault();
    expect(v.failed()).toBe('unavailable');
    expect(await code(() => v.journal.get(D1))).toBe('unavailable');
    expect(await code(() => v.journal.putIfAbsent(record({ intentDigest: D2 })))).toBe('unavailable');
    expect([idb.databases.size, local.map.size]).toEqual([0, 0]);
  });

  /** Runs `what` while the next record is being sealed. */
  const duringSeal = (what: () => unknown): void => {
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'encrypt').mockImplementationOnce(async (...args) => { await what(); return encrypt(...args); });
  };

  it('WP3-V7: a lock while a write is being sealed or stored: nothing is written after it, and no opened record stays in memory', async () => {
    const v = await createVault(PASS);
    await v.journal.putIfAbsent(record());
    const before = [idb.snapshot(APP_DB), new Map(local.map)];
    duringSeal(() => { v.lock(); });
    expect(await code(() => v.docs.put('profile', utf8('a')))).toBe('locked');
    expect([idb.snapshot(APP_DB), new Map(local.map), v.failed()]).toEqual([...before, null]);
    const again = await openVault(PASS);
    const rows = (): number => (coreOf(again) as unknown as { rows: ReadonlyMap<string, unknown> }).rows.size;
    idb.onPut = () => { idb.onPut = null; expect(rows()).toBe(1); again.lock(); };
    await again.docs.put('profile', utf8('b'));
    expect(rows()).toBe(0);
  });

  it('WP3-V7 T7: a wipe while a write is being sealed leaves neither a database nor an anchor, also for a rolled-back vault', async () => {
    for (const rolledBack of [false, true]) {
      let v = await createVault(PASS);
      const old = idb.snapshot(APP_DB);
      await v.docs.put('profile', utf8('a'));
      if (rolledBack) { v.lock(); idb.restore(APP_DB, old); v = await openVault(PASS); }
      expect(v.freshness).toBe(rolledBack ? 'rolled-back' : 'ok');
      duringSeal(() => deleteAllRailgunData());
      expect(await code(() => v.docs.put('profile', utf8('b')))).toBe('unavailable');
      expect([idb.databases.size, local.map.size]).toEqual([0, 0]);
    }
  });

  it('parallel writes run one after the other: one insert wins, the generation counts each commit', async () => {
    const v = await createVault(PASS);
    const wins = await Promise.all(Array.from({ length: 12 }, (_, i) => v.journal.putIfAbsent(record({ payload: utf8(String(i)) }))));
    expect(wins).toEqual([true, ...Array.from({ length: 11 }, () => false)]);
    const cas = await Promise.all(Array.from({ length: 6 }, (_, i) => v.journal.compareAndSet(D1, 1, record({ version: 2, payload: utf8(`c${String(i)}`) }))));
    expect(cas).toEqual([true, false, false, false, false, false]);
    expect(anchorG()).toBe(2);
    expect(text((await v.journal.get(D1))?.payload ?? null)).toBe('c0');
  });
});

describe('ports', () => {
  it('RT-S10: sealedFor survives a round trip, and the kept payload still opens after a reload', async () => {
    let v = await createVault(PASS);
    let guard = new SettlementGuard(v.journal);
    await guard.acquire(D1, await v.seal(utf8('one'), { intentDigest: D1, version: 1, state: 'authorized' }), { contentKey: `gp-ck:${'a'.repeat(64)}` });
    const sent = await guard.advance(D1, 1, 'submitted', await v.seal(utf8('two'), { intentDigest: D1, version: 2, state: 'submitted' }));
    const done = await guard.advanceTo(D1, 2, 'confirmed', sent.payload, { reconciled: true });
    const released = await guard.release(D1, done.version);
    expect(released.sealedFor).toEqual({ version: 2, state: 'submitted' });
    v.lock();
    v = await openVault(PASS);
    guard = new SettlementGuard(v.journal);
    const back = await v.journal.get(D1);
    expect(back).toEqual(released);
    expect((await guard.records())[0]).toEqual(released);
    if (back === undefined) throw new Error('lost');
    expect(text(await v.open(back.payload, payloadContext(back)))).toBe('two');
  });

  it('RT-S10: replacePayload drops sealedFor in the store as well', async () => {
    let v = await createVault(PASS);
    const guard = new SettlementGuard(v.journal);
    await guard.acquire(D1, utf8('a'));
    const sent = await guard.advance(D1, 1, 'submitted', utf8('b'));
    const inc = await guard.advanceTo(D1, 2, 'included', sent.payload, { reconciled: true });
    expect(inc.sealedFor).toEqual({ version: 2, state: 'submitted' });
    const fresh = await guard.replacePayload(D1, 3, await v.seal(utf8('repaired'), { intentDigest: D1, version: 4, state: 'included' }));
    v.lock();
    v = await openVault(PASS);
    const back = await v.journal.get(D1);
    expect(back).toEqual(fresh);
    expect(back !== undefined && 'sealedFor' in back).toBe(false);
    if (back === undefined) throw new Error('lost');
    expect(text(await v.open(back.payload, payloadContext(back)))).toBe('repaired');
  });

  it('a payload opens only with the digest, version and state it was sealed for, and only in its vault', async () => {
    const v = await createVault(PASS);
    const ctx = { intentDigest: D1, version: 2, state: 'submitted' } as const;
    const sealed = await v.seal(utf8('secret'), ctx);
    expect(text(await v.open(sealed, { ...ctx }))).toBe('secret');
    const cut = sealed.slice(0, 20);
    for (const [bytes, c] of [[sealed, { ...ctx, intentDigest: D2 }], [sealed, { ...ctx, version: 3 }], [sealed, { ...ctx, state: 'included' }], [cut, ctx], [new Uint8Array(), ctx], ['x', ctx]] as const) {
      expect(await code(() => v.open(bytes as Uint8Array, c))).toBe('corrupt');
    }
    expect(v.failed()).toBeNull(); // the provider tries several contexts on purpose
    expect(await code(() => v.seal('x' as never, ctx))).toBe('write-failed');
    v.lock();
    await deleteVault();
    expect(await code(async () => (await createVault(PASS)).open(sealed, ctx))).toBe('corrupt');
  });

  it('a journal record that cannot be stored as it is, is refused', async () => {
    const v = await createVault(PASS);
    const cycle: unknown[] = [];
    cycle.push(cycle);
    for (const bad of [
      null, 'x', {}, record({ payload: 'x' as never }), record({ payload: undefined as never }), record({ version: 1.5 }), record({ version: 0 }), record({ version: '1' as never }), record({ intentDigest: 5 as never }),
      record({ contentKey: 5n as never }), record({ sealedFor: new Uint8Array(2) as never }), record({ sealedFor: { version: Number.NaN, state: 'submitted' } }), record({ sealedFor: cycle as never }),
      { ...record(), extra: () => 1 },
    ]) expect(await code(() => v.journal.putIfAbsent(bad as never))).toBe('write-failed');
    await v.journal.putIfAbsent(record());
    expect(await code(() => v.journal.compareAndSet(D1, 1, record({ intentDigest: D2, version: 2 })))).toBe('write-failed');
    expect(v.failed()).toBeNull();
    expect(await v.journal.list()).toEqual([record()]);
  });

  it('WP3-V11: a record is read once: what is stored, what is read back and its key are the same', async () => {
    let v = await createVault(PASS);
    let reads = 0;
    const changing = Object.defineProperty({ ...record() }, 'intentDigest', { enumerable: true, get: () => (reads++ === 0 ? D1 : D2) });
    expect(await v.journal.putIfAbsent(changing)).toBe(true);
    const sealedFor = { version: 1, state: 'authorized' as JournalRecord['state'] };
    const next = v.journal.compareAndSet(D1, 1, record({ version: 3, state: 'submitted', everSubmitted: true, sealedFor }));
    sealedFor.state = 'proving';
    expect(await next).toBe(true);
    const want = [[D1, { version: 1, state: 'authorized' }]];
    expect((await v.journal.list()).map((r) => [r.intentDigest, r.sealedFor])).toEqual(want);
    v.lock();
    v = await openVault(PASS);
    expect((await v.journal.list()).map((r) => [r.intentDigest, r.sealedFor])).toEqual(want);
    expect(await v.journal.get(D2)).toBeUndefined();
  });

  it('RT-S10: every field is kept, also one this code does not know, so a later journal field is never dropped in silence', async () => {
    let v = await createVault(PASS);
    const later = { ...record(), futureField: { a: [1, 'b', null, true] } };
    await v.journal.putIfAbsent(later);
    // An undefined optional field is the same as none.
    await v.journal.putIfAbsent({ ...record({ intentDigest: D2 }), contentKey: undefined, sealedFor: undefined } as never);
    v.lock();
    v = await openVault(PASS);
    expect(await v.journal.get(D1)).toStrictEqual(later);
    expect(await v.journal.get(D2)).toStrictEqual(record({ intentDigest: D2 }));
  });

  it('a read sees every write that was asked for before it', async () => {
    const v = await createVault(PASS);
    const put = v.journal.putIfAbsent(record());
    expect((await v.journal.list()).length).toBe(1);
    void v.docs.put('profile', utf8('x'));
    expect(text(await v.docs.get('profile'))).toBe('x');
    void v.sessions.putIfAbsent({ key: 'k', version: 1, payload: utf8('s') });
    expect((await v.sessions.get('k'))?.version).toBe(1);
    expect(await put).toBe(true);
  });

  it('restore sessions live in their own store and are not journal records', async () => {
    let v = await createVault(PASS);
    const s = { key: 'k1', version: 1, payload: utf8('a') };
    expect(await v.sessions.get('k1')).toBeUndefined();
    expect(await v.sessions.compareAndSet('k1', 1, s)).toBe(false);
    expect(await v.sessions.putIfAbsent(s)).toBe(true);
    expect(await v.sessions.putIfAbsent({ ...s, payload: utf8('b') })).toBe(false);
    expect(await v.sessions.compareAndSet('k1', 2, { ...s, version: 3 })).toBe(false);
    expect(await v.sessions.compareAndSet('k1', 1, { ...s, version: 2, payload: utf8('c') })).toBe(true);
    for (const bad of [null, { ...s, key: 5 }, { ...s, version: 0 }, { ...s, payload: 'x' }, { ...s, key: 'k2', more: 1 }]) expect(await code(() => v.sessions.putIfAbsent(bad as never))).toBe('write-failed');
    expect(await code(() => v.sessions.compareAndSet('k1', 2, { ...s, key: 'k2', version: 3 }))).toBe('write-failed');
    expect(await v.journal.list()).toEqual([]);
    v.lock();
    v = await openVault(PASS);
    expect(await v.sessions.get('k1')).toEqual({ key: 'k1', version: 2, payload: utf8('c') });
  });

  it('documents take the listed keys only and copy bytes both ways', async () => {
    const v = await createVault(PASS);
    const bytes = utf8('abc');
    await v.docs.put('backup-confirmation', bytes);
    bytes.fill(0);
    const got = await v.docs.get('backup-confirmation');
    expect(text(got)).toBe('abc');
    got?.fill(0);
    expect(text(await v.docs.get('backup-confirmation'))).toBe('abc');
    for (const key of ['other', '', 'submissions:', 'invoice:', 'submissions:a b', 'invoice:' + 'x'.repeat(200), 'Profile', 5]) {
      expect(await code(() => v.docs.put(key as never, bytes)), String(key)).toBe('write-failed');
      expect(await v.docs.get(key as never)).toBeNull();
    }
    expect(await v.docs.get('content-key' as never)).toBeNull();
    expect(await code(() => v.docs.put('profile', 'x' as never))).toBe('write-failed');
  });
});
