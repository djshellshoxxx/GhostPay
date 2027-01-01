/** D5 and acceptance 5: an encrypted backup restores into an empty store, or restores nothing. */
import { MemoryVaultStorage, S1, Vault, type PoolNote } from '@ghostpay/external-pools';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bundleRecordId, exportBackup, isBackupVerified, restoreBackup, verifyBackup } from './backup.js';
import { beginAttempt, depositIds, openAttempts } from './journal.js';
import { loadRootSeed } from './seed.js';
import { KDF, PASS, journalledDeposit, storedNote, vaultRig, type VaultRig } from './session.testutil.js';

interface Filled {
  r: VaultRig;
  note: PoolNote;
  depositId: string;
}
async function filled(): Promise<Filled> {
  const r = await vaultRig();
  const note = await storedNote(r);
  await r.vault.registerSigner(S1, 'stealth:7');
  await beginAttempt(r.vault, note.noteId, 'exit', 0);
  const d = await journalledDeposit(r);
  return { r, note, depositId: d.id };
}
const seedHex = async (v: Vault): Promise<string> => (await loadRootSeed(v))!.use(bytesToHex);
const restoreFails = async (file: string, passphrase = PASS, code: string = 'VAULT_CORRUPT'): Promise<void> => {
  const target = new MemoryVaultStorage();
  await expect(restoreBackup(target, file, passphrase)).rejects.toMatchObject({ code });
  expect(await target.keys()).toEqual([]);
};
type File = { format: string; v: number; bundle: string };
const edit = (file: string, f: (x: File) => void): string => {
  const x = JSON.parse(file) as File;
  f(x);
  return JSON.stringify(x);
};
const editEntries = (bundle: string, f: (e: Record<string, string>) => void): string => {
  const x = JSON.parse(bundle) as { v: number; entries: Record<string, string> };
  f(x.entries);
  return JSON.stringify(x);
};
const entriesOf = (file: string): Record<string, string> => (JSON.parse((JSON.parse(file) as File).bundle) as { entries: Record<string, string> }).entries;
const recordOf = (file: string): string => Object.keys(entriesOf(file)).find((k) => k !== 'hdr')!;
/** The name the vault gives the record of a logical id. */
const slotHash = (id: string): string => bytesToHex(sha256(utf8ToBytes(id.toLowerCase()))).slice(0, 40);

describe('backup', () => {
  it('counts only once it has been restored and compared', async () => {
    const { r } = await filled();
    expect(await isBackupVerified(r.vault)).toBe(false);
    const file = await exportBackup(r.vault, PASS);
    expect(await isBackupVerified(r.vault)).toBe(false);
    await verifyBackup(r.vault, file, PASS);
    expect(await isBackupVerified(r.vault)).toBe(true);
    expect(await isBackupVerified(await Vault.open(r.storage, PASS))).toBe(true);
  });

  it('holds nothing in clear', async () => {
    const { r, note } = await filled();
    const file = await exportBackup(r.vault, PASS);
    for (const secret of [await seedHex(r.vault), note.noteId.slice(2), 'stealth:7', 'exit', PASS]) expect(file).not.toContain(secret);
  });

  it('shows nothing about depositing addresses or note ids without the password', async () => {
    const { r, note, depositId } = await filled();
    const invoice = `ppv1-invoice:${S1.toLowerCase()}`;
    await r.vault.putCache(invoice, new Uint8Array([1]));
    const file = await exportBackup(r.vault, PASS);
    const names = await r.storage.keys();
    // The vault names its records after these, so finding none of them in the file means something.
    const ids = [S1, note.noteId, `ppv1-attempt:${note.noteId}`, `ppv1-attempt:${depositId}`, invoice];
    for (const id of ids) expect(names.filter((k) => k.endsWith(slotHash(id))), id).not.toEqual([]);
    for (const id of [...ids, depositId]) expect(file, id).not.toContain(slotHash(id));
    for (const name of names.filter((k) => k !== 'hdr')) expect(file).not.toContain(name);
    expect(file).not.toContain((JSON.parse((await r.storage.get('hdr'))!) as { salt: string }).salt);
    expect(Object.keys(JSON.parse(file) as object)).toEqual(['format', 'v', 'bundle']);
    expect(Object.keys(entriesOf(file))).toHaveLength(2);
  });

  it('creates the root seed when there is none yet', async () => {
    const vault = await Vault.create(new MemoryVaultStorage(), PASS, KDF);
    const file = await exportBackup(vault, PASS);
    const back = await restoreBackup(new MemoryVaultStorage(), file, PASS);
    expect(await seedHex(back)).toBe(await seedHex(vault));
  });

  it('restores seed, notes, journal and signer references into an empty store', async () => {
    const { r, note, depositId } = await filled();
    const target = new MemoryVaultStorage();
    const back = await restoreBackup(target, await exportBackup(r.vault, PASS), PASS);
    expect(await seedHex(back)).toBe(await seedHex(r.vault));
    expect(await back.listNotes()).toEqual(await r.vault.listNotes());
    expect((await openAttempts(back, note.noteId)).map((a) => a.kind)).toEqual(['exit']);
    expect(await depositIds(back)).toEqual([depositId]);
    expect(await back.getSignerRef(S1)).toBe('stealth:7');
    expect(await isBackupVerified(back)).toBe(true);
    await expect(Vault.open(target, PASS)).resolves.toBeInstanceOf(Vault);
  });

  it('restores nothing with a wrong passphrase', async () => {
    const { r } = await filled();
    await restoreFails(await exportBackup(r.vault, PASS), 'wrong horse battery', 'VAULT_BAD_PASSPHRASE');
  });

  it('refuses to export under another passphrase than the vault has', async () => {
    const { r } = await filled();
    await expect(exportBackup(r.vault, 'wrong horse battery')).rejects.toMatchObject({ code: 'VAULT_BAD_PASSPHRASE' });
  });

  it('restores nothing from a damaged or altered file', async () => {
    const { r } = await filled();
    const file = await exportBackup(r.vault, PASS);
    const other = await exportBackup((await filled()).r.vault, PASS);
    const flip = (x: string): string => x.replace(/("ct\\?":\\?")(.)/, (_m, head: string, c: string) => `${head}${c === '0' ? '1' : '0'}`);
    const seal = (f: (e: Record<string, string>) => void): string => edit(file, (x) => { x.bundle = editEntries(x.bundle, f); });
    const record = recordOf(file);

    await restoreFails(file.slice(0, -10));
    await restoreFails('[]');
    await restoreFails(edit(file, (x) => { x.format = 'something-else'; }));
    await restoreFails(edit(file, (x) => { x.v = 1; }));
    await restoreFails(edit(file, (x) => { x.v = 3; }));
    await restoreFails(edit(file, (x) => { Object.assign(x, { extra: 1 }); }));
    await restoreFails(edit(file, (x) => { Object.assign(x, { seal: x.bundle }); }));
    await restoreFails(seal((e) => { delete e[record]; }));
    await restoreFails(seal((e) => { e['note:' + '0'.repeat(40)] = 'x'; }));
    await restoreFails(seal((e) => { e[record] = entriesOf(other)[recordOf(other)]!; }));
    await restoreFails(seal((e) => { e['hdr'] = entriesOf(other)['hdr']!; }));
    const flipped = seal((e) => { e[record] = flip(e[record]!); });
    expect(flipped).not.toBe(file);
    await restoreFails(flipped);
  });

  it('restores nothing from a sealed record that is not a vault', async () => {
    for (const text of ['', 'not json', '{"v":1,"entries":{}}', '{"v":1,"entries":{"other":"x"}}']) {
      const storage = new MemoryVaultStorage();
      const seal = await Vault.create(storage, PASS, KDF);
      await seal.putCache(bundleRecordId(0, 1), utf8ToBytes(text));
      const file = JSON.stringify({ format: 'ghostpay-ppv1-backup', v: 2, bundle: await seal.exportBundle() });
      await restoreFails(file);
    }
  });

  it('splits a large bundle, and refuses to write a file it could not read back', async () => {
    const vault = await Vault.create(new MemoryVaultStorage(), PASS, KDF);
    const big = new Uint8Array(700_000).fill(7);
    await vault.putCache('big', big);
    const file = await exportBackup(vault, PASS);
    const records = Object.keys(entriesOf(file)).filter((k) => k !== 'hdr');
    expect(records.length).toBeGreaterThan(1);
    const back = await restoreBackup(new MemoryVaultStorage(), file, PASS);
    expect(bytesToHex((await back.getCache('big'))!)).toBe(bytesToHex(big));
    const seal = (f: (e: Record<string, string>) => void): string => edit(file, (x) => { x.bundle = editEntries(x.bundle, f); });
    await restoreFails(seal((e) => { delete e[records[0]!]; }));
    await restoreFails(seal((e) => { delete e[records.at(-1)!]; }));
    await restoreFails(seal((e) => { [e[records[0]!], e[records[1]!]] = [e[records[1]!]!, e[records[0]!]!]; }));

    await vault.putCache('big', new Uint8Array(2_500_000));
    await expect(exportBackup(vault, PASS)).rejects.toMatchObject({ code: 'NOT_SUPPORTED' });
  // Megabytes through key derivation and encryption under coverage: 45 s seen on CI, too near the usual 60 s.
  }, 180_000);

  it('never writes over an existing store', async () => {
    const { r } = await filled();
    const file = await exportBackup(r.vault, PASS);
    const target = new MemoryVaultStorage();
    await target.set('other', 'kept');
    await expect(restoreBackup(target, file, PASS)).rejects.toMatchObject({ code: 'VAULT_CORRUPT' });
    expect(await target.keys()).toEqual(['other']);
    await expect(restoreBackup(r.storage, file, PASS)).rejects.toMatchObject({ code: 'VAULT_CORRUPT' });
    expect(await r.vault.listNotes()).toHaveLength(1);
  });

  it('never wipes keys written concurrently during restore', async () => {
    const { r } = await filled();
    const file = await exportBackup(r.vault, PASS);

    // 1. Concurrent vault written while scratchRestore is running (before importBundle).
    const duringScratch = new MemoryVaultStorage();
    let scratchCalls = 0;
    const origKeys = duringScratch.keys.bind(duringScratch);
    const origSet = duringScratch.set.bind(duringScratch);
    const scratchSetSpy = vi.spyOn(duringScratch, 'set');
    const scratchDelSpy = vi.spyOn(duringScratch, 'delete');
    const importSpy = vi.spyOn(Vault, 'importBundle');
    duringScratch.keys = async () => {
      scratchCalls += 1;
      // Call 1: pre-scratch check. Call 2: post-scratch check (simulate write completing during scratchRestore).
      if (scratchCalls === 2) {
        await origSet('hdr', '{"foreign":true}');
        await origSet('other', 'kept');
      }
      return origKeys();
    };
    const importsBefore = importSpy.mock.calls.length;
    try {
      await expect(restoreBackup(duringScratch, file, PASS)).rejects.toMatchObject({ code: 'VAULT_CORRUPT' });
      expect(await duringScratch.get('hdr')).toBe('{"foreign":true}');
      expect(await duringScratch.get('other')).toBe('kept');
      expect(scratchSetSpy).not.toHaveBeenCalled();
      expect(scratchDelSpy).not.toHaveBeenCalled();
      // Third importBundle call (into target storage) must never happen; only scratch unseal + scratch import.
      expect(importSpy.mock.calls.length - importsBefore).toBe(2);
    } finally {
      importSpy.mockRestore();
    }

    // 2. Concurrent write lands between importBundle's emptiness check and our write of `hdr` (headerLast).
    const midImport = new MemoryVaultStorage();
    const midKeys = midImport.keys.bind(midImport);
    const midSet = midImport.set.bind(midImport);
    let midKeysCalls = 0;
    const ownWrites: string[] = [];
    midImport.keys = async () => {
      midKeysCalls += 1;
      // Calls 1 & 2: restoreBackup pre/post scratch. Call 3: Vault.importBundle emptiness check.
      if (midKeysCalls === 3) {
        const res = await midKeys();
        await midSet('hdr', '{"foreign":true}');
        await midSet('foreign-note', 'kept');
        return res;
      }
      return midKeys();
    };
    midImport.set = async (k, v) => {
      ownWrites.push(k);
      await midSet(k, v);
    };
    await expect(restoreBackup(midImport, file, PASS)).rejects.toMatchObject({ code: 'VAULT_CORRUPT' });
    expect(await midImport.get('hdr')).toBe('{"foreign":true}');
    expect(await midImport.get('foreign-note')).toBe('kept');
    // Every key written by restoreBackup (all non-hdr records) was rolled back.
    expect((await midImport.keys()).sort()).toEqual(['foreign-note', 'hdr']);
    expect(ownWrites.length).toBeGreaterThan(0);

    // 3. Concurrent disjoint key lands after markVerified finishes; foreign key stays, own writes are removed.
    const disjoint = new MemoryVaultStorage();
    const disKeys = disjoint.keys.bind(disjoint);
    const disSet = disjoint.set.bind(disjoint);
    let hdrWritten = false;
    let injected = false;
    disjoint.set = async (k, v) => {
      await disSet(k, v);
      if (k === 'hdr') hdrWritten = true;
    };
    disjoint.keys = async () => {
      if (hdrWritten && !injected) {
        injected = true;
        await disSet('foreign-disjoint', 'kept');
      }
      return disKeys();
    };
    await expect(restoreBackup(disjoint, file, PASS)).rejects.toMatchObject({ code: 'VAULT_CORRUPT' });
    expect(injected).toBe(true);
    expect(await disKeys()).toEqual(['foreign-disjoint']);
    expect(await disjoint.get('foreign-disjoint')).toBe('kept');

    // 4. Concurrent overwrite of one of our keys before Vault.open fails must not be deleted by importBundle or catch.
    const overwritten = new MemoryVaultStorage();
    const ovSet = overwritten.set.bind(overwritten);
    const origOpen = Vault.open.bind(Vault);
    let firstKey: string | undefined;
    let fired = false;
    overwritten.set = async (k, v) => {
      if (firstKey === undefined && k !== 'hdr') firstKey = k;
      await ovSet(k, v);
    };
    const openSpy = vi.spyOn(Vault, 'open').mockImplementation(async (s, p) => {
      if (firstKey !== undefined && !fired) {
        fired = true;
        await ovSet(firstKey, 'concurrent-value');
        throw new Error('open failed');
      }
      return origOpen(s, p);
    });
    try {
      await expect(restoreBackup(overwritten, file, PASS)).rejects.toThrow('open failed');
    } finally {
      openSpy.mockRestore();
    }
    expect(fired).toBe(true);
    expect(firstKey).toBeDefined();
    expect(await overwritten.keys()).toEqual([firstKey!]);
    expect(await overwritten.get(firstKey!)).toBe('concurrent-value');

    // 5. Concurrent overwrite of hdr after markVerified finishes (no extra key name) is rejected and keeps foreign hdr.
    const replacedHdr = new MemoryVaultStorage();
    const rhKeys = replacedHdr.keys.bind(replacedHdr);
    const rhSet = replacedHdr.set.bind(replacedHdr);
    let rhHdrWritten = false;
    let rhInjected = false;
    replacedHdr.set = async (k, v) => {
      await rhSet(k, v);
      if (k === 'hdr') rhHdrWritten = true;
    };
    replacedHdr.keys = async () => {
      if (rhHdrWritten && !rhInjected) {
        rhInjected = true;
        await rhSet('hdr', '{"foreign":true}');
      }
      return rhKeys();
    };
    await expect(restoreBackup(replacedHdr, file, PASS)).rejects.toMatchObject({ code: 'VAULT_CORRUPT' });
    expect(rhInjected).toBe(true);
    expect(await rhKeys()).toEqual(['hdr']);
    expect(await replacedHdr.get('hdr')).toBe('{"foreign":true}');

    // 6. Restoring an already-verified backup (where markVerified overwrites an existing verification record) succeeds.
    await verifyBackup(r.vault, file, PASS);
    const verifiedFile = await exportBackup(r.vault, PASS);
    const verifiedTarget = new MemoryVaultStorage();
    const restored = await restoreBackup(verifiedTarget, verifiedFile, PASS);
    expect(await isBackupVerified(restored)).toBe(true);
    restored.lock();
  });

  it('leaves nothing behind when storage fails part way, and writes the header last', async () => {
    const { r } = await filled();
    const file = await exportBackup(r.vault, PASS);
    const whole = new MemoryVaultStorage();
    const written: string[] = [];
    const set = whole.set.bind(whole);
    whole.set = (k, v) => (written.push(k), set(k, v));
    await restoreBackup(whole, file, PASS);
    expect(written.filter((k) => k === 'hdr')).toHaveLength(1);
    // everything but the backup mark is written before the header makes the store a vault
    expect(written.indexOf('hdr')).toBeGreaterThanOrEqual(written.length - 2);

    for (const failAt of [1, 3, written.length - 1, written.length]) {
      const target = new MemoryVaultStorage();
      const inner = target.set.bind(target);
      let n = 0;
      target.set = (k, v) => (++n === failAt ? Promise.reject(new Error('quota exceeded')) : inner(k, v));
      await expect(restoreBackup(target, file, PASS)).rejects.toThrow('quota exceeded');
      expect(await target.keys()).toEqual([]);
    }
  });

  it('does not accept a backup that is behind the vault, or checked with a wrong passphrase', async () => {
    const { r } = await filled();
    const old = await exportBackup(r.vault, PASS);
    await expect(verifyBackup(r.vault, old, 'wrong horse battery')).rejects.toMatchObject({ code: 'VAULT_BAD_PASSPHRASE' });
    await storedNote(r);
    await expect(verifyBackup(r.vault, old, PASS)).rejects.toMatchObject({ code: 'VAULT_CORRUPT' });
    expect(await isBackupVerified(r.vault)).toBe(false);
  });

  it('does not count a backup of another seed', async () => {
    const vault = await Vault.create(new MemoryVaultStorage(), PASS, KDF);
    await verifyBackup(vault, await exportBackup(vault, PASS), PASS);
    await vault.putCache('ppv1-seed', new Uint8Array(32).fill(1));
    expect(await isBackupVerified(vault)).toBe(false);
  });
});

describe('the vaults a backup opens in memory', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  /** Every vault created or imported from now on: each holds a copy of the key until it is locked. */
  const watch = (): Vault[] => {
    const made: Vault[] = [];
    const create = Vault.create.bind(Vault);
    const importBundle = Vault.importBundle.bind(Vault);
    const keep = (v: Vault): Vault => (made.push(v), v);
    vi.spyOn(Vault, 'create').mockImplementation(async (...args) => keep(await create(...args)));
    vi.spyOn(Vault, 'importBundle').mockImplementation(async (...args) => keep(await importBundle(...args)));
    return made;
  };
  const unlocked = (made: readonly Vault[]): Vault[] => made.filter((v) => v.unlocked);

  it('are locked after export, check and restore, which leaves only the restored one open', async () => {
    const { r } = await filled();
    const made = watch();
    const file = await exportBackup(r.vault, PASS);
    expect(made.length).toBeGreaterThan(0);
    expect(unlocked(made)).toEqual([]);
    await verifyBackup(r.vault, file, PASS);
    expect(unlocked(made)).toEqual([]);
    const back = await restoreBackup(new MemoryVaultStorage(), file, PASS);
    expect(unlocked(made)).toEqual([back]);
    expect(r.vault.unlocked).toBe(true);
  });

  it('are locked when the check or the restore fails', async () => {
    const { r } = await filled();
    const file = await exportBackup(r.vault, PASS);
    await storedNote(r);
    const counted = new MemoryVaultStorage();
    const set = vi.spyOn(counted, 'set');
    await restoreBackup(counted, file, PASS);
    const writes = set.mock.calls.length;
    // seals around a vault whose seed record does not decrypt, and around no vault at all
    const inner = JSON.parse(await r.vault.exportBundle()) as { entries: Record<string, string> };
    const seed = `cache:${slotHash('ppv1-seed')}`;
    inner.entries[seed] = inner.entries[seed]!.replace(/("ct":")(.)/, (_m, head: string, c: string) => `${head}${c === '0' ? '1' : '0'}`);
    const sealed = async (text: string): Promise<string> => {
      const seal = await Vault.create(new MemoryVaultStorage(), PASS, KDF);
      await seal.putCache(bundleRecordId(0, 1), utf8ToBytes(text));
      return JSON.stringify({ format: 'ghostpay-ppv1-backup', v: 2, bundle: await seal.exportBundle() });
    };
    const damaged = await sealed(JSON.stringify(inner));
    const hollow = await sealed('not a vault');

    const made = watch();
    await expect(verifyBackup(r.vault, file, PASS)).rejects.toMatchObject({ code: 'VAULT_CORRUPT' });
    await restoreFails(damaged);
    await restoreFails(hollow);
    // the last write is the backup mark, made after the restored vault was opened
    const target = new MemoryVaultStorage();
    const write = target.set.bind(target);
    let n = 0;
    target.set = (k, v) => (++n === writes ? Promise.reject(new Error('quota exceeded')) : write(k, v));
    await expect(restoreBackup(target, file, PASS)).rejects.toThrow('quota exceeded');
    expect(made.length).toBeGreaterThan(0);
    expect(unlocked(made)).toEqual([]);
  });
});
