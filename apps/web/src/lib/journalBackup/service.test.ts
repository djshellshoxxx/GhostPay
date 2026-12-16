// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UserFacingError } from '../errors';
import { hash, memoryStorage, submittedAttempt, unknownAttempt } from '../../test/journalFixtures';
import type { WalletAttempt } from '../duplicateAttemptJournal';
import { fingerprint, unionRecords } from './records';
import { ACK_KEY, MARKER_KEY, readMarker } from './marker';
import { createJournalBackupService, type BackupPorts, type JournalBackupService, type JournalHealth } from './service';
import { statusOf } from './machine';

/** A readable fake cipher: `FAKE|<passphrase>|<json>`. The real cipher is exercised in the integration test. */
const sealFake = (passphrase: string, json: string): string => `GhostPay.wallet-attempts.v1.fake.${Buffer.from(`${passphrase}|${json}`).toString('hex')}`;

interface Harness {
  readonly service: JournalBackupService;
  readonly ports: BackupPorts;
  live: WalletAttempt[];
  dismissed: WalletAttempt[];
  health: JournalHealth;
  clock: number;
  readonly local: ReturnType<typeof memoryStorage>;
  readonly session: ReturnType<typeof memoryStorage>;
  readonly calls: { seal: number; open: number; merge: number; readLive: number };
  /** Called inside `seal`, after the snapshot is taken: lets a test change the journal mid-export. */
  onSeal?: () => void;
}

function harness(options: { live?: WalletAttempt[]; local?: ReturnType<typeof memoryStorage>; session?: ReturnType<typeof memoryStorage> } = {}): Harness {
  const h: Harness = {
    live: options.live ?? [],
    dismissed: [],
    health: 'readable',
    clock: 1_800_000_000_000,
    local: options.local ?? memoryStorage(),
    session: options.session ?? memoryStorage(),
    calls: { seal: 0, open: 0, merge: 0, readLive: 0 },
    service: undefined as unknown as JournalBackupService,
    ports: undefined as unknown as BackupPorts,
  };
  const ports: BackupPorts = {
    now: () => h.clock,
    health: () => Promise.resolve(h.health),
    readLive: () => {
      h.calls.readLive += 1;
      return h.health === 'readable' ? Promise.resolve(unionRecords(h.live, h.dismissed) ?? []) : Promise.reject(new Error('journal unreadable'));
    },
    passphraseProblem: (passphrase) => (passphrase.length < 8 ? { key: 'error.keystore.passphraseShort', values: { minimum: '8' } } : undefined),
    seal: (passphrase) => {
      h.calls.seal += 1;
      const text = sealFake(passphrase, JSON.stringify([h.live, h.dismissed]));
      h.onSeal?.();
      return Promise.resolve(text);
    },
    open: (text, passphrase) => {
      h.calls.open += 1;
      const hex = text.slice(text.lastIndexOf('.') + 1);
      const plain = Buffer.from(hex, 'hex').toString('utf8');
      if (!plain.startsWith(`${passphrase}|`)) return Promise.reject(Object.assign(new Error('x'), { name: 'OperationError' }));
      return Promise.resolve(plain.slice(passphrase.length + 1));
    },
    parse: (json) => {
      const parsed = JSON.parse(json) as [WalletAttempt[], WalletAttempt[]];
      return { active: parsed[0], dismissed: parsed[1] };
    },
    merge: (text, passphrase) => {
      h.calls.merge += 1;
      const plain = Buffer.from(text.slice(text.lastIndexOf('.') + 1), 'hex').toString('utf8');
      if (!plain.startsWith(`${passphrase}|`)) return Promise.reject(new Error('x'));
      const [active] = JSON.parse(plain.slice(passphrase.length + 1)) as [WalletAttempt[], WalletAttempt[]];
      const merged = unionRecords(h.live, active);
      if (merged === undefined || merged.length > 128) return Promise.reject(new Error('refused'));
      h.live = [...merged];
      return Promise.resolve();
    },
    markerStorage: () => h.local,
    ackStorage: () => h.session,
  };
  Object.assign(h, { ports, service: createJournalBackupService(ports) });
  return h;
}

const PASS = 'a long enough passphrase';
const liveRecords = (): WalletAttempt[] => [unknownAttempt(1), submittedAttempt(2, { nonce: 4 })];

let logs: ReturnType<typeof vi.spyOn>[] = [];
beforeEach(() => { logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined)); });
afterEach(() => { vi.restoreAllMocks(); });

describe('export and verification', () => {
  it('goes exporting -> exported-unverified -> verifying -> verified, and is verified only after the re-decrypt comparison', async () => {
    const h = harness({ live: liveRecords() });
    const seen: string[] = [];
    h.service.subscribe(() => { seen.push(statusOf(h.service.snapshot().backup)); });
    const result = await h.service.exportBackup(PASS);
    expect(result).toMatchObject({ ok: true, matchesJournal: true, counts: { count: 2, submitted: 1 } });
    expect(seen).toEqual(['exporting', 'exported-unverified', 'verifying', 'verified']);
    expect(h.calls).toMatchObject({ seal: 1, open: 1 });
    const snapshot = h.service.snapshot();
    expect(snapshot.persistence).toBe('saved');
    expect(readMarker(() => h.local)).toMatchObject({ status: 'present', verified: { count: 2, submitted: 1, via: 'export' } });
    expect(await h.service.evaluate('payment')).toEqual({ allow: true, via: 'verified-backup' });
  });

  it('keeps an unverified export unverified: the payment gate stays closed until verification finishes', async () => {
    const h = harness({ live: liveRecords() });
    let duringVerification: unknown;
    const open = h.ports.open;
    (h.ports as { open: BackupPorts['open'] }).open = async (text, pass) => {
      duringVerification = await h.service.evaluate('payment');
      return open(text, pass);
    };
    await h.service.exportBackup(PASS);
    expect(duringVerification).toEqual({ allow: false, reason: 'backup-unverified', waivable: true });
  });

  it('never trusts an export whose bytes cannot be decrypted again', async () => {
    const h = harness({ live: liveRecords() });
    (h.ports as { open: BackupPorts['open'] }).open = () => Promise.reject(Object.assign(new Error('x'), { name: 'OperationError' }));
    const result = await h.service.exportBackup(PASS);
    expect(result).toEqual({ ok: false, code: 'wrong-passphrase-or-modified' });
    expect(statusOf(h.service.snapshot().backup)).toBe('failed');
    expect(readMarker(() => h.local)).toEqual({ status: 'absent' });
    expect(await h.service.evaluate('payment')).toMatchObject({ allow: false, reason: 'backup-required' });
  });

  it('reports stale when the journal changed while the export was being made', async () => {
    const h = harness({ live: liveRecords() });
    h.onSeal = () => { h.live = [...h.live, unknownAttempt(3)]; };
    const result = await h.service.exportBackup(PASS);
    expect(result).toMatchObject({ ok: true, matchesJournal: false });
    expect(statusOf(h.service.snapshot().backup)).toBe('stale');
    expect(readMarker(() => h.local)).toEqual({ status: 'absent' });
    expect(await h.service.evaluate('payment')).toMatchObject({ allow: false, reason: 'backup-stale' });
  });

  it('becomes stale after any new attempt or any new evidence, and fresh again after a new export', async () => {
    const h = harness({ live: liveRecords() });
    await h.service.exportBackup(PASS);
    h.live = [...h.live, unknownAttempt(3)];
    await h.service.refresh();
    expect(statusOf(h.service.snapshot().backup)).toBe('stale');
    expect(await h.service.evaluate('payment')).toMatchObject({ allow: false, reason: 'backup-stale' });
    await h.service.exportBackup(PASS);
    expect(statusOf(h.service.snapshot().backup)).toBe('verified');
    h.live = h.live.map((a) => (a.id === unknownAttempt(3).id ? submittedAttempt(3) : a));
    await h.service.refresh();
    expect(statusOf(h.service.snapshot().backup)).toBe('stale');
  });

  it('exports and verifies an empty journal', async () => {
    const h = harness();
    expect(await h.service.exportBackup(PASS)).toMatchObject({ ok: true, matchesJournal: true, counts: { count: 0, submitted: 0 } });
  });

  it('refuses a weak passphrase before any key derivation', async () => {
    const h = harness({ live: liveRecords() });
    const result = await h.service.exportBackup('short');
    expect(result).toEqual({ ok: false, code: 'passphrase-rejected', message: { key: 'error.keystore.passphraseShort', values: { minimum: '8' } } });
    expect(h.calls.seal).toBe(0);
  });

  it.each<[JournalHealth, string]>([['unavailable', 'journal-unavailable'], ['unreadable', 'journal-unreadable']])('refuses to export from a %s journal', async (health, code) => {
    const h = harness({ live: liveRecords() });
    h.health = health;
    expect(await h.service.exportBackup(PASS)).toEqual({ ok: false, code });
    expect(h.calls.seal).toBe(0);
  });

  it('reports a journal that fails during the snapshot as unreadable', async () => {
    const h = harness({ live: liveRecords() });
    (h.ports as { seal: BackupPorts['seal'] }).seal = () => Promise.reject(new UserFacingError('journal unreadable'));
    expect(await h.service.exportBackup(PASS)).toEqual({ ok: false, code: 'journal-unreadable' });
    expect(statusOf(h.service.snapshot().backup)).toBe('failed');
  });

  it('refuses a second export while one is running', async () => {
    const h = harness({ live: liveRecords() });
    const first = h.service.exportBackup(PASS);
    expect(await h.service.exportBackup(PASS)).toEqual({ ok: false, code: 'busy' });
    expect(await first).toMatchObject({ ok: true });
    expect(h.calls.seal).toBe(1);
  });

  it('keeps verified in this page and says so when the marker cannot be stored', async () => {
    const h = harness({ live: liveRecords() });
    (h as { local: unknown }).local = { ...memoryStorage(), setItem: () => { throw new DOMException('full', 'QuotaExceededError'); } };
    const service = createJournalBackupService({ ...h.ports, markerStorage: () => h.local });
    expect(await service.exportBackup(PASS)).toMatchObject({ ok: true, matchesJournal: true });
    expect(service.snapshot().persistence).toBe('quota');
    expect(statusOf(service.snapshot().backup)).toBe('verified');
  });

  it('never writes the passphrase, record data or ciphertext to the console or to storage', async () => {
    const h = harness({ live: [submittedAttempt(2, { nonce: 4, replacements: [hash(7)] })] });
    const result = await h.service.exportBackup(PASS);
    await h.service.evaluate('payment');
    await h.service.acknowledge();
    for (const spy of logs) expect(spy).not.toHaveBeenCalled();
    const stored = JSON.stringify([...h.local.data, ...h.session.data]);
    expect(stored).not.toContain(PASS);
    expect(stored).not.toContain(hash(2002).slice(2));
    expect(stored).not.toContain(hash(7).slice(2));
    if (result.ok) expect(stored).not.toContain(result.text.slice(-40));
  });
});

describe('restart and marker', () => {
  const verifiedMarker = async (records: WalletAttempt[]): Promise<ReturnType<typeof memoryStorage>> => {
    const local = memoryStorage();
    const seed = harness({ live: records, local });
    await seed.service.exportBackup(PASS);
    return local;
  };

  it('knows nothing after a restart: no marker means no verified backup and a blocked payment', async () => {
    const h = harness({ live: liveRecords() });
    await h.service.start();
    expect(statusOf(h.service.snapshot().backup)).toBe('none');
    expect(await h.service.evaluate('payment')).toEqual({ allow: false, reason: 'backup-required', waivable: true });
  });

  it('adopts a marker for identical journal content within the same browser session', async () => {
    const local = await verifiedMarker(liveRecords());
    const h = harness({ live: liveRecords(), local });
    await h.service.start();
    expect(statusOf(h.service.snapshot().backup)).toBe('verified');
    expect(await h.service.evaluate('payment')).toEqual({ allow: true, via: 'verified-backup' });
  });

  it('reports stale for a marker whose journal content differs, and refuses a marker for an unreadable journal', async () => {
    const local = await verifiedMarker(liveRecords());
    const changed = harness({ live: [...liveRecords(), unknownAttempt(9)], local });
    await changed.service.start();
    expect(statusOf(changed.service.snapshot().backup)).toBe('stale');
    const unreadable = harness({ live: liveRecords(), local });
    unreadable.health = 'unreadable';
    await unreadable.service.start();
    expect(statusOf(unreadable.service.snapshot().backup)).toBe('stale');
    expect(await unreadable.service.evaluate('payment')).toEqual({ allow: false, reason: 'journal-unreadable', waivable: false });
  });

  it('ignores a corrupt marker and reports it', async () => {
    const h = harness({ live: liveRecords(), local: memoryStorage({ [MARKER_KEY]: '{"v":1,"verified":{"fingerprint":"x"}}' }) });
    await h.service.start();
    expect(statusOf(h.service.snapshot().backup)).toBe('none');
    expect(h.service.snapshot().marker).toBe('corrupt');
  });

  it('reports unavailable marker storage', async () => {
    const h = harness({ live: liveRecords() });
    const service = createJournalBackupService({ ...h.ports, markerStorage: () => { throw new DOMException('denied', 'SecurityError'); } });
    await service.start();
    expect(service.snapshot().marker).toBe('unavailable');
    expect(statusOf(service.snapshot().backup)).toBe('none');
  });

  it('ignores an out-of-date refresh that finishes after a newer one', async () => {
    const h = harness({ live: liveRecords() });
    await h.service.exportBackup(PASS);
    const before = h.live;
    const release: { run?: () => void } = {};
    const original = h.ports.readLive;
    let call = 0;
    (h.ports as { readLive: BackupPorts['readLive'] }).readLive = async () => {
      call += 1;
      const snapshot = await original();
      if (call === 1) await new Promise<void>((resolve) => { release.run = resolve; });
      return snapshot;
    };
    const slow = h.service.refresh(); // reads the journal as it is now, then waits
    await vi.waitFor(() => { expect(release.run).toBeDefined(); });
    h.live = [...before, unknownAttempt(8)];
    await h.service.refresh(); // reads the newer journal
    expect(statusOf(h.service.snapshot().backup)).toBe('stale');
    release.run?.();
    await slow;
    // The older observation equals the verified content; applying it would wrongly report a fresh backup.
    expect(statusOf(h.service.snapshot().backup)).toBe('stale');
  });
});

describe('acknowledgement', () => {
  it('records an informed acknowledgement that expires and lets the gate say it was used', async () => {
    const h = harness({ live: liveRecords() });
    expect(await h.service.evaluate('payment')).toMatchObject({ allow: false, waivable: true });
    expect(await h.service.acknowledge()).toBe('saved');
    expect(await h.service.evaluate('payment')).toEqual({ allow: true, via: 'acknowledged' });
    h.clock += 15 * 60 * 1000;
    expect(await h.service.evaluate('payment')).toMatchObject({ allow: false, waivable: true });
  });

  it('cannot be recorded when session storage is unavailable, and then payment stays blocked', async () => {
    const h = harness({ live: liveRecords() });
    const service = createJournalBackupService({ ...h.ports, ackStorage: () => { throw new DOMException('denied', 'SecurityError'); } });
    expect(await service.acknowledge()).toBe('unavailable');
    expect(await service.evaluate('payment')).toEqual({ allow: false, reason: 'backup-required', waivable: false });
  });

  it('does not let an acknowledgement waive an unreadable journal', async () => {
    const h = harness({ live: liveRecords() });
    await h.service.acknowledge();
    h.health = 'unreadable';
    expect(await h.service.evaluate('payment')).toEqual({ allow: false, reason: 'journal-unreadable', waivable: false });
    h.health = 'unavailable';
    expect(await h.service.evaluate('payment')).toEqual({ allow: false, reason: 'journal-unavailable', waivable: false });
  });

  it('treats a tampered acknowledgement as absent', async () => {
    const h = harness({ live: liveRecords(), session: memoryStorage({ [ACK_KEY]: '{"v":1,"at":"now"}' }) });
    expect(await h.service.evaluate('payment')).toMatchObject({ allow: false, waivable: true });
  });

  it('fails closed when the journal read throws while evaluating', async () => {
    const h = harness({ live: liveRecords() });
    await h.service.exportBackup(PASS);
    (h.ports as { readLive: BackupPorts['readLive'] }).readLive = () => Promise.reject(new Error('boom'));
    expect(await h.service.evaluate('payment')).toEqual({ allow: false, reason: 'journal-unreadable', waivable: false });
  });

  it('fails closed when the health probe throws', async () => {
    const h = harness({ live: liveRecords() });
    (h.ports as { health: BackupPorts['health'] }).health = () => Promise.reject(new Error('boom'));
    expect(await h.service.evaluate('payment')).toEqual({ allow: false, reason: 'journal-unavailable', waivable: false });
  });
});

describe('restore', () => {
  const backupOf = async (records: WalletAttempt[]): Promise<string> => {
    const source = harness({ live: records });
    const result = await source.service.exportBackup(PASS);
    if (!result.ok) throw new Error('fixture export failed');
    return result.text;
  };

  it('previews counts without changing the journal', async () => {
    const text = await backupOf([unknownAttempt(1), submittedAttempt(2), unknownAttempt(3)]);
    const h = harness({ live: [submittedAttempt(1), submittedAttempt(2)] });
    const preview = await h.service.previewRestore(text, PASS);
    expect(preview).toMatchObject({ ok: true, plan: { merge: { incoming: 3, added: 1, identical: 1, keptExisting: 1, upgraded: 0, conflicts: 0, withinLimits: true }, backup: { count: 3 }, live: { count: 2 } } });
    expect(h.calls.merge).toBe(0);
    expect(h.live).toHaveLength(2);
  });

  it('restores into a wiped profile, verifies the result against the journal and counts the restored file as verified', async () => {
    const text = await backupOf(liveRecords());
    const wiped = harness();
    await wiped.service.start();
    const preview = await wiped.service.previewRestore(text, PASS);
    if (!preview.ok) throw new Error('preview failed');
    const result = await wiped.service.restore(preview.plan, PASS);
    expect(result).toMatchObject({ ok: true, journalCoversBackup: true, backupIsCurrent: true });
    expect(wiped.live.map((a) => a.id).sort()).toEqual(liveRecords().map((a) => a.id).sort());
    expect(statusOf(wiped.service.snapshot().backup)).toBe('verified');
    expect(wiped.service.snapshot().backup.verified?.via).toBe('file');
    expect(readMarker(() => wiped.local)).toMatchObject({ status: 'present', verified: { via: 'file', count: 2 } });
  });

  it('merges idempotently: a second restore changes nothing', async () => {
    const text = await backupOf(liveRecords());
    const h = harness();
    for (let i = 0; i < 2; i += 1) {
      const preview = await h.service.previewRestore(text, PASS);
      if (!preview.ok) throw new Error('preview failed');
      expect(await h.service.restore(preview.plan, PASS)).toMatchObject({ ok: true });
    }
    expect(h.live).toHaveLength(2);
    const again = await h.service.previewRestore(text, PASS);
    expect(again).toMatchObject({ ok: true, plan: { merge: { identical: 2, added: 0 }, relation: 'equal' } });
  });

  it('never overwrites newer journal state with an older backup, and says the backup is not current', async () => {
    const text = await backupOf([unknownAttempt(1), unknownAttempt(2)]);
    const h = harness({ live: [submittedAttempt(1), submittedAttempt(2), unknownAttempt(3)] });
    const preview = await h.service.previewRestore(text, PASS);
    if (!preview.ok) throw new Error('preview failed');
    expect(preview.plan.merge).toMatchObject({ keptExisting: 2, upgraded: 0, conflicts: 0 });
    expect(await h.service.restore(preview.plan, PASS)).toMatchObject({ ok: true, journalCoversBackup: true, backupIsCurrent: false });
    expect(h.live.find((a) => a.id === unknownAttempt(1).id)?.status).toBe('submitted');
    expect(h.live).toHaveLength(3);
    expect(statusOf(h.service.snapshot().backup)).toBe('none');
  });

  it('refuses a conflicting backup and leaves the journal untouched', async () => {
    const text = await backupOf([submittedAttempt(1)]);
    const h = harness({ live: [submittedAttempt(1, { hash: hash(99) })] });
    const preview = await h.service.previewRestore(text, PASS);
    expect(preview).toMatchObject({ ok: true, plan: { merge: { conflicts: 1, withinLimits: false } } });
    if (!preview.ok) throw new Error('preview failed');
    expect(await h.service.restore(preview.plan, PASS)).toEqual({ ok: false, code: 'merge-conflict' });
    expect(h.calls.merge).toBe(0);
  });

  it('refuses a restore that would exceed the journal bound', async () => {
    const text = await backupOf(Array.from({ length: 30 }, (_, i) => unknownAttempt(500 + i)));
    const h = harness({ live: Array.from({ length: 100 }, (_, i) => unknownAttempt(i + 1)) });
    const preview = await h.service.previewRestore(text, PASS);
    if (!preview.ok) throw new Error('preview failed');
    expect(await h.service.restore(preview.plan, PASS)).toEqual({ ok: false, code: 'capacity' });
    expect(h.live).toHaveLength(100);
  });

  it('fails closed on an unreadable or unavailable current journal, before any key derivation', async () => {
    const text = await backupOf(liveRecords());
    for (const health of ['unreadable', 'unavailable'] as const) {
      const h = harness();
      h.health = health;
      expect(await h.service.previewRestore(text, PASS)).toEqual({ ok: false, code: health === 'unreadable' ? 'journal-unreadable' : 'journal-unavailable' });
      expect(h.calls.open).toBe(0);
    }
  });

  it('classifies a wrong passphrase, a damaged file, a version mismatch and a non-journal without touching the journal', async () => {
    const text = await backupOf(liveRecords());
    const h = harness();
    expect(await h.service.previewRestore(text, 'another passphrase')).toEqual({ ok: false, code: 'wrong-passphrase-or-modified' });
    expect(await h.service.previewRestore(text.slice(0, -1), PASS)).toEqual({ ok: false, code: 'incomplete-or-damaged' });
    expect(await h.service.previewRestore(text.replace('.v1.', '.v2.'), PASS)).toEqual({ ok: false, code: 'unsupported-version' });
    expect(await h.service.previewRestore('not a journal', PASS)).toEqual({ ok: false, code: 'not-a-journal' });
    expect(await h.service.previewRestore(undefined, PASS)).toEqual({ ok: false, code: 'not-a-journal' });
    expect(h.calls.merge).toBe(0);
    expect(h.live).toEqual([]);
  });

  it('reports contents that decrypt but are not a valid journal', async () => {
    const h = harness();
    (h.ports as { parse: BackupPorts['parse'] }).parse = () => { throw new Error('invalid'); };
    const text = await backupOf(liveRecords());
    expect(await h.service.previewRestore(text, PASS)).toEqual({ ok: false, code: 'invalid-contents' });
  });

  it('rejects a backup that conflicts with itself', async () => {
    const h = harness();
    (h.ports as { parse: BackupPorts['parse'] }).parse = () => ({ active: [submittedAttempt(1)], dismissed: [submittedAttempt(1, { hash: hash(99) })] });
    const text = await backupOf(liveRecords());
    expect(await h.service.previewRestore(text, PASS)).toEqual({ ok: false, code: 'invalid-contents' });
  });

  it('reports the journal refusing the import after the preview, and does not mark anything verified', async () => {
    const text = await backupOf(liveRecords());
    const h = harness();
    const preview = await h.service.previewRestore(text, PASS);
    if (!preview.ok) throw new Error('preview failed');
    (h.ports as { merge: BackupPorts['merge'] }).merge = () => Promise.reject(new UserFacingError('refused'));
    expect(await h.service.restore(preview.plan, PASS)).toEqual({ ok: false, code: 'journal-rejected' });
    expect(statusOf(h.service.snapshot().backup)).toBe('none');
  });

  it('flags a restore whose result the journal does not cover as unverified', async () => {
    const text = await backupOf(liveRecords());
    const h = harness();
    const preview = await h.service.previewRestore(text, PASS);
    if (!preview.ok) throw new Error('preview failed');
    (h.ports as { merge: BackupPorts['merge'] }).merge = () => Promise.resolve();
    expect(await h.service.restore(preview.plan, PASS)).toMatchObject({ ok: true, journalCoversBackup: false });
    expect(statusOf(h.service.snapshot().backup)).toBe('none');
  });

  it('keeps a file confirmation separate: an identical file confirms the backup, a different file does not', async () => {
    const text = await backupOf(liveRecords());
    const same = harness({ live: liveRecords() });
    const preview = await same.service.previewRestore(text, PASS);
    expect(preview).toMatchObject({ ok: true, plan: { relation: 'equal' } });
    if (!preview.ok) throw new Error('preview failed');
    expect(await same.service.confirmFile(preview.plan)).toBe('verified');
    expect(same.service.snapshot().backup.verified?.via).toBe('file');
    const different = harness({ live: [...liveRecords(), unknownAttempt(7)] });
    const other = await different.service.previewRestore(text, PASS);
    if (!other.ok) throw new Error('preview failed');
    expect(await different.service.confirmFile(other.plan)).toBe('not-current');
    expect(statusOf(different.service.snapshot().backup)).toBe('none');
  });
});

describe('journal fingerprint', () => {
  it('matches the fingerprint of the evidence the marker stored', async () => {
    const h = harness({ live: liveRecords() });
    await h.service.exportBackup(PASS);
    const marker = readMarker(() => h.local);
    expect(marker.status === 'present' && marker.verified.fingerprint).toBe(await fingerprint(liveRecords()));
  });
});
