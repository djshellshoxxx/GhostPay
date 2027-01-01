import { base64 } from '@scure/base';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JournalRecord } from '@ghostpay/settlement-provider';
import { type AppVault, RAILGUN_BACKUP_FILE_NAME, RailgunVaultError, createVault, exportRailgunBackup, importRailgunBackup, openVault } from './index';
import { FakeIndexedDb, acceptedReport, encodeStub, installLocalStorage } from './storage.testutil';

const PASS = 'correct horse battery';
const FILE_PASS = 'another long passphrase';
const ADDRESS = `0zk1${'q'.repeat(123)}`;
const OTHER = `0zk1${'p'.repeat(123)}`;
const D = (c: string): string => `sha256:${c.repeat(64)}`;
const utf8 = (s: string): Uint8Array<ArrayBuffer> => new Uint8Array(new TextEncoder().encode(s));
const text = (b: Uint8Array | null): string | null => (b === null ? null : new TextDecoder().decode(b));
const code = async (f: () => Promise<unknown>): Promise<string> => {
  try { await f(); } catch (e) { if (e instanceof RailgunVaultError) return e.code; throw e; }
  return 'NO_ERROR';
};
type FileJson = Record<'format' | 'iter' | 'salt' | 'iv' | 'ct', string | number>;
const parse = (file: string): FileJson => JSON.parse(file) as FileJson;

const ANCHOR = 'ghostpay.railgun.anchor';
const anchorText = (): string => localStorage.getItem(ANCHOR) ?? '';

let idb: FakeIndexedDb;
beforeEach(() => { idb = new FakeIndexedDb().install(); installLocalStorage(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

/** A vault with one sent payment, one whose payload was kept by later moves, one unreadable, and every kind of document. */
async function filled(): Promise<AppVault> {
  const v = await createVault(PASS);
  const put = async (r: Omit<JournalRecord, 'payload'>, payload: Uint8Array): Promise<void> => { await v.journal.putIfAbsent({ ...r, payload }); };
  const base = { everSubmitted: true, released: false } as const;
  await put({ ...base, intentDigest: D('1'), version: 3, state: 'submitted', contentKey: `hmac-sha256:${'a'.repeat(64)}` },
    await v.seal(utf8('payload one'), { intentDigest: D('1'), version: 3, state: 'submitted' }));
  await put({ ...base, intentDigest: D('2'), version: 6, state: 'confirmed', released: true, sealedFor: { version: 3, state: 'submitted' } },
    await v.seal(utf8('payload two'), { intentDigest: D('2'), version: 3, state: 'submitted' }));
  await put({ ...base, intentDigest: D('3'), version: 3, state: 'submitted' }, new Uint8Array(40).fill(9));
  await v.docs.put('origin', utf8('how the old vault began'));
  await v.docs.put('profile', utf8('profile of the old vault'));
  await v.docs.put('backup-confirmation', utf8('words were written down'));
  await v.docs.put('inventory', utf8('inventory bytes'));
  await v.docs.put(`submissions:${D('1')}`, utf8('sent one'));
  await v.docs.put(`invoice:0x${'e'.repeat(64)}`, utf8('paid by one'));
  return v;
}
/** The file of {@link filled}, and a new empty vault in a new browser. */
async function moved(): Promise<{ readonly file: string; readonly v: AppVault }> {
  const old = await filled();
  const file = await exportRailgunBackup(old, FILE_PASS, { address: ADDRESS, sequence: 7 });
  old.lock();
  idb = new FakeIndexedDb().install();
  installLocalStorage();
  return { file, v: await createVault(PASS) };
}
/** Opens the file as someone with its passphrase can, and seals changed content again. */
async function reseal(file: string, change: (plain: Record<string, unknown>) => unknown): Promise<string> {
  const f = parse(file);
  const base = await crypto.subtle.importKey('raw', utf8(FILE_PASS), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: new Uint8Array(base64.decode(f.salt as string)), iterations: 600_000 }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const alg = { name: 'AES-GCM', iv: new Uint8Array(base64.decode(f.iv as string)), additionalData: utf8(JSON.stringify(['ghostpay.railgun.backup', 1, 600_000, f.salt])) };
  const plain = JSON.parse(text(new Uint8Array(await crypto.subtle.decrypt(alg, key, new Uint8Array(base64.decode(f.ct as string)))))!) as Record<string, unknown>;
  const ct = new Uint8Array(await crypto.subtle.encrypt(alg, key, utf8(JSON.stringify(change(plain)))));
  return JSON.stringify({ ...f, ct: base64.encode(ct) });
}

describe('backup file', () => {
  it('RT-S11: a backup restores journal and documents into a new vault, resealed, and asks for chain evidence', async () => {
    const { file, v: fresh } = await moved();
    await fresh.docs.put('origin', utf8('how the new vault began'));
    await fresh.docs.put('profile', utf8('profile of the new vault'));
    expect(await importRailgunBackup(fresh, FILE_PASS, file, ADDRESS)).toEqual({ address: ADDRESS, sequence: 7 });
    const check = async (v: AppVault): Promise<void> => {
      const [one, two, three] = await v.journal.list();
      expect(one).toMatchObject({ intentDigest: D('1'), version: 3, state: 'submitted', everSubmitted: true, released: false, contentKey: `hmac-sha256:${'a'.repeat(64)}` });
      expect(two).toMatchObject({ version: 6, state: 'confirmed', released: true, sealedFor: { version: 3, state: 'submitted' } });
      expect(text(await v.open(one!.payload, { intentDigest: D('1'), version: 3, state: 'submitted' }))).toBe('payload one');
      expect(text(await v.open(two!.payload, { intentDigest: D('2'), version: 3, state: 'submitted' }))).toBe('payload two');
      expect(three!.payload).toEqual(new Uint8Array(40).fill(9)); // it did not open before the export either
      expect(await code(() => v.open(three!.payload, { intentDigest: D('3'), version: 3, state: 'submitted' }))).toBe('corrupt');
      expect(text(await v.docs.get('inventory'))).toBe('inventory bytes');
      expect(text(await v.docs.get(`submissions:${D('1')}`))).toBe('sent one');
      expect(text(await v.docs.get(`invoice:0x${'e'.repeat(64)}`))).toBe('paid by one');
      expect(text(await v.docs.get('profile'))).toBe('profile of the new vault');
      expect(await v.docs.get('backup-confirmation')).toBeNull();
      expect(v.freshness).toBe('rolled-back');
    };
    await check(fresh);
    fresh.lock();
    const again = await openVault(PASS);
    await check(again); // the need for chain evidence survives a reload
    await again.acceptFreshness(acceptedReport(), encodeStub);
    again.lock();
    expect((await openVault(PASS)).freshness).toBe('ok');
  });

  it('RT-S11: the file has the fixed format and holds no words, no confirmation, no store key and nothing readable; the tag key of the provider is inside', async () => {
    const v = await filled();
    const [file, second] = [await exportRailgunBackup(v, FILE_PASS, { address: ADDRESS, sequence: 7 }), await exportRailgunBackup(v, FILE_PASS, { address: ADDRESS, sequence: 7 })];
    const f = parse(file);
    expect(Object.keys(f)).toEqual(['format', 'iter', 'salt', 'iv', 'ct']);
    expect([f.format, f.iter, base64.decode(f.salt as string).length, base64.decode(f.iv as string).length]).toEqual(['ghostpay.railgun-backup/v1', 600_000, 16, 12]);
    expect([parse(second).salt === f.salt, parse(second).iv === f.iv]).toEqual([false, false]);
    // The three random values are looked at as bytes. Their base64 text holds a short word like "0zk" by chance in about 1 of 100 files.
    const readable = /0zk1q|sha256:|submitted|inventory|"address"/;
    const bytes = (b: Uint8Array): string => Array.from(b, (n) => String.fromCharCode(n)).join('');
    expect(JSON.stringify({ ...f, salt: '', iv: '', ct: '' })).not.toMatch(/0zk|sha256:|submitted|inventory|address/);
    for (const k of ['salt', 'iv', 'ct'] as const) expect(bytes(base64.decode(f[k] as string)), k).not.toMatch(readable);
    let plain = {};
    await reseal(file, (p) => { plain = p; return p; });
    for (const word of ['0zk1q', 'sha256:', 'submitted', 'inventory', '"address"']) expect(JSON.stringify(plain)).toContain(word); // the search above finds an open file
    expect(Object.keys(plain).sort()).toEqual(['address', 'contentKey', 'docs', 'journal', 'sequence']);
    const inside = JSON.stringify(plain);
    // WP3-V2: without this key a new vault would not notice that a confirmed payment is made again. It opens no data.
    expect((plain as { contentKey: string }).contentKey).toBe(base64.encode(await v.contentKeySecret()));
    const secrets = [await v.engineStoreKey(), utf8('words were written down'), utf8('profile of the old vault')];
    for (const s of secrets) expect(inside).not.toContain(base64.encode(s));
    expect(inside).not.toMatch(/mnemonic|seed|backup-confirmation|profile/);
    expect(RAILGUN_BACKUP_FILE_NAME).toBe('ghostpay-railgun-backup.json');
  });

  it('RT-S11: a wrong passphrase, a changed field and another address are refused, and nothing is written', async () => {
    const { file, v } = await moved();
    const f = parse(file);
    const flip = (b64: string | number): string => { const b = base64.decode(b64 as string); b[0]! ^= 1; return base64.encode(b); };
    const to = (over: Partial<FileJson>): string => JSON.stringify({ ...f, ...over });
    const cases: readonly (readonly [string, string, string, string])[] = [
      [file, 'a wrong passphrase', ADDRESS, 'wrong-passphrase'], [file, 'short', ADDRESS, 'wrong-passphrase'],
      [to({ salt: flip(f.salt) }), FILE_PASS, ADDRESS, 'wrong-passphrase'], [to({ iv: flip(f.iv) }), FILE_PASS, ADDRESS, 'wrong-passphrase'],
      [to({ ct: flip(f.ct) }), FILE_PASS, ADDRESS, 'wrong-passphrase'], [to({ iter: 600_001 }), FILE_PASS, ADDRESS, 'wrong-passphrase'],
      [file, FILE_PASS, OTHER, 'conflict'],
    ];
    for (const [data, pass, address, want] of cases) expect(await code(() => importRailgunBackup(v, pass, data, address))).toBe(want);
    expect([v.failed(), v.freshness, (await v.journal.list()).length, await v.docs.get('inventory')]).toEqual([null, 'ok', 0, null]);
    expect(await importRailgunBackup(v, FILE_PASS, file, ADDRESS)).toEqual({ address: ADDRESS, sequence: 7 }); // the refusals did no harm
  });

  it('WP3-V10: a file opens with another spelling of its passphrase', async () => {
    const old = await filled();
    const file = await exportRailgunBackup(old, 'abcdefg...', { address: ADDRESS, sequence: 7 });
    old.lock();
    idb = new FakeIndexedDb().install();
    installLocalStorage();
    expect(await importRailgunBackup(await createVault(PASS), 'abcdefg\u2026', file, ADDRESS)).toEqual({ address: ADDRESS, sequence: 7 });
  });

  it('RT-S11: a truncated or malformed file is corrupt, and no key is derived for it', async () => {
    const { file, v } = await moved();
    const f = parse(file);
    const derive = vi.spyOn(crypto.subtle, 'deriveKey');
    const to = (over: Record<string, unknown>): string => JSON.stringify({ ...f, ...over });
    for (const data of [
      '', file.slice(0, -1), file.slice(0, 200), 'null', '[]', '{}', to({ extra: 1 }), to({ format: 'ghostpay.railgun-backup/v0' }), to({ format: 'other/v2' }), to({ format: 1 }),
      to({ iter: 599_999 }), to({ iter: 2_000_001 }), to({ iter: '600000' }), to({ salt: 'AAAA' }), to({ salt: 1 }), to({ iv: '****' }), to({ iv: f.salt }), to({ ct: '' }), to({ ct: null }),
      `${file}${' '.repeat(8 * 1024 * 1024)}`, null as never,
    ]) expect(await code(() => importRailgunBackup(v, FILE_PASS, data, ADDRESS))).toBe('corrupt');
    expect(await code(() => importRailgunBackup(v, FILE_PASS, to({ format: 'ghostpay.railgun-backup/v2', other: 1 }), ADDRESS))).toBe('newer-version');
    expect(derive).not.toHaveBeenCalled();
    derive.mockRestore();
    expect((await v.journal.list()).length).toBe(0);
  });

  it('RT-S11: a file with the right passphrase but wrong content is corrupt', async () => {
    const { file, v } = await moved();
    type Plain = { journal: Record<string, unknown>[]; docs: unknown[][] } & Record<string, unknown>;
    const changes: ((p: Plain) => unknown)[] = [
      () => null, (p) => ({ ...p, more: 1 }), (p) => ({ ...p, sequence: 0 }), (p) => ({ ...p, sequence: '7' }), (p) => ({ ...p, address: 1 }),
      (p) => ({ ...p, contentKey: undefined }), (p) => ({ ...p, contentKey: 'AAAA' }), (p) => ({ ...p, contentKey: '*' }), (p) => ({ ...p, contentKey: null }), (p) => ({ ...p, journal: {} }), (p) => ({ ...p, docs: null }),
      (p) => ({ ...p, journal: [...p.journal, p.journal[0]] }), (p) => ({ ...p, docs: [...p.docs, p.docs[0]] }), (p) => ({ ...p, journal: [null] }), (p) => ({ ...p, docs: [null] }),
      (p) => ({ ...p, journal: [{ ...p.journal[0], opened: 1 }] }), (p) => ({ ...p, journal: [{ ...p.journal[0], record: null }] }),
      (p) => ({ ...p, journal: [{ ...p.journal[0], record: { ...(p.journal[0]!['record'] as object), version: 0 } }] }),
      (p) => ({ ...p, journal: [{ ...p.journal[0], record: { ...(p.journal[0]!['record'] as object), payload: '*' } }] }),
      (p) => ({ ...p, docs: [['profile', 'AAAA']] }), (p) => ({ ...p, docs: [['backup-confirmation', 'AAAA']] }), (p) => ({ ...p, docs: [['other', 'AAAA']] }), (p) => ({ ...p, docs: [['inventory', '*']] }),
      (p) => ({ ...p, docs: [['inventory', 'AAAA', 1]] }),
    ];
    for (const change of changes) {
      const bad = await reseal(file, change as never);
      expect(await code(() => importRailgunBackup(v, FILE_PASS, bad, ADDRESS))).toBe('corrupt');
    }
    expect([v.failed(), v.freshness, (await v.journal.list()).length]).toEqual([null, 'ok', 0]);
  }, 60_000);

  it('RT-S11: only an empty vault takes a backup', async () => {
    const { file, v } = await moved();
    await v.docs.put('backup-confirmation', utf8('checked again')); // belongs to the new device, like the profile
    await v.docs.put('inventory', utf8('own'));
    expect(await code(() => importRailgunBackup(v, FILE_PASS, file, ADDRESS))).toBe('vault-exists');
    for (const write of [
      (x: AppVault) => x.sessions.putIfAbsent({ key: 'k', version: 1, payload: utf8('s') }),
      (x: AppVault) => x.journal.putIfAbsent({ intentDigest: D('5'), version: 1, state: 'authorized', everSubmitted: false, released: false, payload: utf8('p') }),
    ]) {
      idb = new FakeIndexedDb().install();
      installLocalStorage();
      const used = await createVault(PASS);
      await write(used);
      expect(await code(() => importRailgunBackup(used, FILE_PASS, file, ADDRESS))).toBe('vault-exists');
      expect([used.failed(), used.freshness]).toEqual([null, 'ok']);
    }
    expect(text(await v.docs.get('inventory'))).toBe('own');
  });

  it('WP3-V2: a vault whose tag key was already given out takes no backup, because its provider would miss repeated payments', async () => {
    const { file, v } = await moved();
    const own = await v.contentKeySecret();
    expect(await code(() => importRailgunBackup(v, FILE_PASS, file, ADDRESS))).toBe('vault-exists');
    expect([v.failed(), v.freshness, (await v.journal.list()).length]).toEqual([null, 'ok', 0]);
    v.lock();
    const again = await openVault(PASS); // no provider yet
    await exportRailgunBackup(again, FILE_PASS, { address: ADDRESS, sequence: 1 }); // an export does not give the key to a provider
    await importRailgunBackup(again, FILE_PASS, file, ADDRESS);
    expect(await again.contentKeySecret()).not.toEqual(own);
    expect(await again.docs.get('content-key' as never)).toBeNull();
  });

  it('RT-S11: a crash or a full disk during the import leaves no half import, and the need for chain evidence', async () => {
    const { file, v } = await moved();
    idb.onCommit = () => { throw new DOMException('full', 'QuotaExceededError'); };
    expect(await code(() => importRailgunBackup(v, FILE_PASS, file, ADDRESS))).toBe('quota');
    v.lock();
    idb.onCommit = null;
    const again = await openVault(PASS);
    expect([(await again.journal.list()).length, again.freshness]).toEqual([0, 'rolled-back']);
    expect(await importRailgunBackup(again, FILE_PASS, file, ADDRESS)).toEqual({ address: ADDRESS, sequence: 7 });
  });

  it('W5-LEADS-3: a browser that dies before localStorage is on disk still asks for chain evidence after an import', async () => {
    const { file, v } = await moved();
    await v.docs.put('origin', utf8('how the new vault began'));
    const early = anchorText();
    await importRailgunBackup(v, FILE_PASS, file, ADDRESS);
    const imported = anchorText();
    await v.docs.put('profile', utf8('one write later')); // the generation of the database is now the one of `imported`
    v.lock();
    // The database is on disk, and localStorage is as it was some seconds before. No payment may go out because of that.
    for (const onDisk of [early, imported]) {
      localStorage.setItem(ANCHOR, onDisk);
      const again = await openVault(PASS);
      expect([again.freshness, again.failed()]).toEqual(['rolled-back', null]);
      again.lock();
    }
    localStorage.setItem(ANCHOR, early);
    const last = await openVault(PASS);
    await last.docs.put('profile', utf8('a write after the crash'));
    last.lock();
    const accepted = await openVault(PASS);
    expect(accepted.freshness).toBe('rolled-back');
    await accepted.acceptFreshness(acceptedReport(), encodeStub);
    accepted.lock();
    localStorage.setItem(ANCHOR, early); // the same end of the browser after the user accepted: that answer is in the database
    const open = await openVault(PASS);
    expect([open.freshness, open.failed()]).toEqual(['ok', null]);
  });

  it('RT-S11: export refuses a weak passphrase, a locked vault, bad facts and a file over the size limit', async () => {
    const v = await filled();
    const facts = { address: ADDRESS, sequence: 1 };
    expect(await code(() => exportRailgunBackup(v, 'too short', facts))).toBe('weak-passphrase');
    for (const bad of [{ ...facts, sequence: 0 }, { ...facts, sequence: 1.5 }, { ...facts, address: '' }, { ...facts, address: 5 as never }]) {
      expect(await code(() => exportRailgunBackup(v, FILE_PASS, bad))).toBe('write-failed');
    }
    await v.docs.put('inventory', new Uint8Array(5 * 1024 * 1024));
    expect(await code(() => exportRailgunBackup(v, FILE_PASS, facts))).toBe('write-failed');
    expect(v.failed()).toBeNull();
    v.lock();
    expect(await code(() => exportRailgunBackup(v, FILE_PASS, facts))).toBe('locked');
  });

  it('MRG-1: a decryption that the browser did not finish stops the import and the export, and both work when tried again', async () => {
    const stop = (): void => { vi.spyOn(crypto.subtle, 'decrypt').mockRejectedValueOnce(new DOMException('engine detail', 'UnknownError')); };
    const old = await filled();
    const facts = { address: ADDRESS, sequence: 7 };
    stop();
    // Without this the payment would go into the file sealed with a key that stays in this vault.
    expect(await code(() => exportRailgunBackup(old, FILE_PASS, facts))).toBe('unavailable');
    const file = await exportRailgunBackup(old, FILE_PASS, facts);
    let opened: unknown;
    await reseal(file, (p) => { opened = (p['journal'] as { opened: boolean }[]).map((j) => j.opened).sort(); return p; });
    expect(opened).toEqual([false, true, true]); // one record of this vault is damaged
    old.lock();
    idb = new FakeIndexedDb().install();
    installLocalStorage();
    const v = await createVault(PASS);
    stop();
    expect(await code(() => importRailgunBackup(v, FILE_PASS, file, ADDRESS))).toBe('unavailable');
    expect((await v.journal.list()).length).toBe(0);
    expect(await importRailgunBackup(v, FILE_PASS, file, ADDRESS)).toEqual(facts);
  });

  it('RT-S11: a vault that cannot write any more can still be exported', async () => {
    const v = await filled();
    idb.onCommit = () => { throw new DOMException('full', 'QuotaExceededError'); };
    expect(await code(() => v.docs.put('inventory', utf8('newer')))).toBe('quota');
    const file = await exportRailgunBackup(v, FILE_PASS, { address: ADDRESS, sequence: 8 });
    let docs: unknown;
    await reseal(file, (p) => { docs = p['docs']; return p; });
    expect(docs).toContainEqual(['inventory', base64.encode(utf8('inventory bytes'))]);
  });
});
