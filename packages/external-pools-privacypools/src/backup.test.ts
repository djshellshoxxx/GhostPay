/** D5 and acceptance 5: an encrypted backup restores into an empty store, or restores nothing. */
import { MemoryVaultStorage, S1, Vault, type PoolNote } from '@ghostpay/external-pools';
import { bytesToHex } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';
import { exportBackup, isBackupVerified, restoreBackup, verifyBackup } from './backup.js';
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
type File = { format: string; v: number; bundle: string; seal: string };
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
    const flip = (s: string): string => s.replace(/("ct\\?":\\?")(.)/, (_m, head: string, c: string) => `${head}${c === '0' ? '1' : '0'}`);

    await restoreFails(file.slice(0, -10));
    await restoreFails('[]');
    await restoreFails(edit(file, (x) => { x.format = 'something-else'; }));
    await restoreFails(edit(file, (x) => { x.v = 2; }));
    await restoreFails(edit(file, (x) => { Object.assign(x, { extra: 1 }); }));
    await restoreFails(edit(file, (x) => { x.bundle = editEntries(x.bundle, (e) => { delete e[Object.keys(e).find((k) => k.startsWith('note:'))!]; }); }));
    await restoreFails(edit(file, (x) => { x.bundle = editEntries(x.bundle, (e) => { e['note:' + '0'.repeat(40)] = 'x'; }); }));
    await restoreFails(edit(file, (x) => { x.bundle = (JSON.parse(other) as File).bundle; }));
    await restoreFails(edit(file, (x) => { x.seal = (JSON.parse(other) as File).seal; }));
    const flipped = edit(file, (x) => { x.bundle = flip(x.bundle); });
    expect(flipped).not.toBe(file);
    await restoreFails(flipped);
  });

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
