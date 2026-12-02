// @vitest-environment jsdom
/**
 * QA-I1 (unreadable localStorage mirror) and REV-I6 (merging copies near the journal limit) policy regressions.
 *
 * Ported from PR #800 (`test/journal-qa-i1-rev-i6-boundaries-20261129`, head 0ce1a90f), whose author never ran it: run
 * unchanged on main 0934ea09 it failed 43 of 73 cases, nearly all because it targets #800's own unmerged journal API
 * (`assertAttemptAdmission`, `inspectAttemptJournalMirror`, call-digest enrichment). The baseline cases that apply to
 * main are kept below (marked "#800"); the rest are recorded in docs/handoffs/JOURNAL_CHECKPOINT_20261202.md.
 *
 * Never interpret an invalid or over-limit journal as empty, and never treat "missing from the journal" as "never sent".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ATTEMPT_JOURNAL_KEY, JOURNAL_LIMITS, addReplacement, beginAttempt, diagnoseAttemptJournal, readAttempts, withAttemptJournal,
  type AttemptStorage, type WalletAttempt,
} from './duplicateAttemptJournal';
import { updateJournalSnapshot } from './attemptJournalStorage';
import { createTestLocks } from '../test/locks';
import { MockWallet } from '../test/mockWallet';
import { connectWallet, sendViaWallet } from './wallet';

const keyOf = (n: number): `0x${string}` => `0x${(n + 1).toString(16).padStart(64, '0')}`;
const account: `0x${string}` = `0x${'1'.repeat(40)}`;
const input = (n: number) => ({ key: keyOf(n), chainId: 84532, account, kind: 'payment' as const });
const NOW = 1_700_000_000_000;
const record = (n: number, over: Partial<WalletAttempt> = {}): WalletAttempt => ({
  ...input(n), id: `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`, createdAt: NOW + n, status: 'unknown', ...over,
});
const submitted = (n: number, over: Partial<WalletAttempt> = {}): WalletAttempt =>
  record(n, { status: 'submitted', hash: keyOf(50_000 + n), ...over });
function memory(raw: string | null = null): AttemptStorage & { raw: () => string | null } {
  let current = raw;
  return {
    getItem: (key) => key === ATTEMPT_JOURNAL_KEY ? current : null,
    setItem: (key, value) => { if (key === ATTEMPT_JOURNAL_KEY) current = value; },
    raw: () => current,
  };
}
const SAFETY_LIMIT = /reached its safety limit/;
const COMBINED_LIMIT = /exceed the journal's safety limit when combined/;
const INVALID = /unavailable or invalid/;
const range = (from: number, to: number): number[] => Array.from({ length: to - from }, (_, i) => from + i);
const snapshotRaw = async (): Promise<unknown> =>
  (await updateJournalSnapshot((saved) => ({ result: saved, snapshot: saved as string }))).result;

beforeEach(() => { window.localStorage.clear(); window.sessionStorage.clear(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); window.localStorage.clear(); window.sessionStorage.clear(); });

describe('journal policy safety baselines (#800, QA-I1 / REV-I6)', () => {
  it.each([['truncated array', '['], ['truncated object', '{'], ['invalid record', '[{}]'], ['oversized bytes', 'x'.repeat(100_001)]])(
    '#800 QA-I1: an unreadable mirror remains byte-for-byte unchanged after refused new admission (%s)',
    (_case, corrupt) => {
      const store = memory(corrupt);
      expect(() => readAttempts(store)).toThrow();
      expect(() => beginAttempt(input(0), store)).toThrow();
      expect(store.raw()).toBe(corrupt);
    },
  );

  it('#800 REV-I6: a legacy reader refuses 129 stored records, without rewriting or truncating them', () => {
    const oversized = JSON.stringify(range(0, 129).map((n) => record(n)));
    const store = memory(oversized);
    expect(() => readAttempts(store)).toThrow(INVALID);
    expect(() => beginAttempt(input(200), store)).toThrow();
    expect(store.raw()).toBe(oversized);
  });

  it('#800 QA-I1: a valid older-build-only submitted attempt remains a duplicate blocker', () => {
    const store = memory(JSON.stringify([submitted(10)]));
    expect(readAttempts(store)).toMatchObject([{ key: keyOf(10), status: 'submitted' }]);
    const before = store.raw();
    expect(() => beginAttempt(input(10), store)).toThrow(/previous wallet attempt/i);
    expect(store.raw()).toBe(before);
  });
});

describe('REV-I6: new admissions stop below the stored limit', () => {
  it('keeps the stored limits unchanged, so a tab of an older build reads every journal this build writes', () => {
    expect(JOURNAL_LIMITS.storedAttempts).toBe(128);
    expect(JOURNAL_LIMITS.storedBytes).toBe(100_000);
    expect(JOURNAL_LIMITS.admissionAttempts).toBeLessThan(JOURNAL_LIMITS.storedAttempts);
    expect(JOURNAL_LIMITS.admissionBytes).toBeLessThan(JOURNAL_LIMITS.storedBytes);
  });

  it('measures the headroom against the largest valid record (MAX_BYTES review)', () => {
    // Largest schema-valid record: 16-digit integers, every optional field, eight replacements.
    const worst = submitted(1, {
      chainId: Number.MAX_SAFE_INTEGER, createdAt: Number.MAX_SAFE_INTEGER, kind: 'transaction', nonce: Number.MAX_SAFE_INTEGER,
      txDigest: keyOf(9), replacements: range(0, 8).map((i) => keyOf(70_000 + i)),
    });
    expect(readAttempts(memory(JSON.stringify([worst])))).toHaveLength(1);
    const worstBytes = JSON.stringify([worst, worst]).length - JSON.stringify([worst]).length; // with its comma
    const typical = submitted(2, { txDigest: keyOf(9), nonce: 12 });
    const typicalBytes = JSON.stringify([typical, typical]).length - JSON.stringify([typical]).length;
    expect(worstBytes).toBe(1024);
    expect(typicalBytes).toBe(423);
    // At the byte cap, worst-case records hit MAX_BYTES (97 of them) before the count cap of 128.
    expect(Math.floor(JOURNAL_LIMITS.storedBytes / worstBytes)).toBe(97);
    const headroom = JOURNAL_LIMITS.storedBytes - JOURNAL_LIMITS.admissionBytes;
    expect(Math.floor(headroom / worstBytes)).toBeGreaterThanOrEqual(24);
    expect(Math.floor(headroom / typicalBytes)).toBeGreaterThanOrEqual(JOURNAL_LIMITS.storedAttempts - JOURNAL_LIMITS.admissionAttempts);
    // A full journal of typical records stays within the admission byte budget, so the count limit binds first for them.
    expect(JOURNAL_LIMITS.admissionAttempts * typicalBytes).toBeLessThan(JOURNAL_LIMITS.admissionBytes);
  });

  it.each([
    [JOURNAL_LIMITS.admissionAttempts - 1, true],
    [JOURNAL_LIMITS.admissionAttempts, false],
    [JOURNAL_LIMITS.admissionAttempts + 1, false],
    [JOURNAL_LIMITS.storedAttempts - 1, false],
    [JOURNAL_LIMITS.storedAttempts, false],
  ])('with %i stored records, a new admission is allowed: %s, and nothing is evicted', (count, allowed) => {
    const raw = JSON.stringify(range(0, count).map((n) => submitted(n)));
    const store = memory(raw);
    expect(readAttempts(store)).toHaveLength(count);
    if (allowed) {
      beginAttempt(input(500), store);
      expect(readAttempts(store)).toHaveLength(count + 1);
    } else {
      expect(() => beginAttempt(input(500), store)).toThrow(SAFETY_LIMIT);
      expect(store.raw()).toBe(raw);
    }
    // Every stored record still blocks its own action.
    expect(() => beginAttempt(input(0), store)).toThrow(/previous wallet attempt/i);
  });

  it('a journal at the admission limit refuses a payment with zero wallet send or sign requests', async () => {
    const raw = JSON.stringify(range(0, JOURNAL_LIMITS.admissionAttempts).map((n) => submitted(n)));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, raw);
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: raw }));
    const wallet = new MockWallet({ account, chainId: 84532 });
    const session = await connectWallet({ id: 'mock', name: 'Mock', kind: 'injected', provider: wallet }, 84532);
    await expect(sendViaWallet(session, { to: account, data: '0x', value: 1n }, undefined, { kind: 'payment', scope: keyOf(4_242), lockManager: createTestLocks() }))
      .rejects.toThrow(SAFETY_LIMIT);
    expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction' || call.method.startsWith('eth_sign'))).toEqual([]);
    expect(wallet.sent).toBeUndefined();
    expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(raw);
  });

  it.each([[129], [256], [257]])('a stored journal of %i records is refused whole and left byte-for-byte unchanged', (count) => {
    const raw = JSON.stringify(range(0, count).map((n) => record(n)));
    const store = memory(raw);
    expect(() => readAttempts(store)).toThrow(INVALID);
    expect(() => beginAttempt(input(900), store)).toThrow();
    expect(store.raw()).toBe(raw);
  });

  /** Appends submitted records, then lengthens nonces, until the serialized journal is exactly `target` characters. */
  function padTo(rows: WalletAttempt[], target: number, from = 10_000): WalletAttempt[] {
    const out = [...rows];
    const size = (): number => JSON.stringify(out).length;
    let n = from;
    // Heavy records first (eight replacements, about 1 KB), so the count stays below the admission limit.
    while (size() + 1_100 <= target) { out.push(submitted(n, { nonce: 1, replacements: range(0, 8).map((i) => keyOf(200_000 + n * 8 + i)) })); n += 1; }
    while (size() + 400 <= target) { out.push(submitted(n, { nonce: 1 })); n += 1; }
    for (let i = out.length - 1; i >= rows.length && size() < target; i -= 1) {
      const add = Math.min(15, target - size());
      out[i] = { ...out[i]!, nonce: 10 ** add };
    }
    expect(size()).toBe(target);
    return out;
  }

  it('reserves the returned hash of every outstanding attempt: an admission whose completion would not fit is refused', () => {
    const outstanding = range(0, 10).map((n) => record(n, { txDigest: keyOf(30_000 + n) }));
    const next = record(9_999, { txDigest: keyOf(1) });
    const added = JSON.stringify([next, next]).length - JSON.stringify([next]).length;
    // As stored, the new unknown record fits the admission budget exactly; completing the eleven outstanding hashes does not.
    const rows = padTo(outstanding, JOURNAL_LIMITS.admissionBytes - added);
    expect(rows.length).toBeLessThan(JOURNAL_LIMITS.admissionAttempts);
    const store = memory(JSON.stringify(rows));
    const raw = store.raw();
    expect(() => beginAttempt({ ...input(9_999), txDigest: keyOf(1) }, store)).toThrow(SAFETY_LIMIT);
    expect(store.raw()).toBe(raw);
    // With the outstanding attempts submitted, the same admission is accepted.
    const settled = memory(JSON.stringify(padTo(range(0, 10).map((n) => submitted(n, { txDigest: keyOf(30_000 + n) })), JOURNAL_LIMITS.admissionBytes - added - 900)));
    expect(beginAttempt({ ...input(9_999), txDigest: keyOf(1) }, settled).status).toBe('unknown');
  });

  it('refuses a linked replacement that would leave no room to save an outstanding attempt\'s returned hash', () => {
    const outstanding = record(0);
    const growth = JSON.stringify([submitted(0)]).length - JSON.stringify([outstanding]).length;
    const linked = submitted(1, { nonce: 1 });
    const withReplacement = { ...linked, replacements: [keyOf(99_999)] };
    const r = JSON.stringify([withReplacement]).length - JSON.stringify([linked]).length;
    // After the replacement the stored journal fits MAX_BYTES, but completing the outstanding attempt would exceed it.
    const rows = padTo([outstanding, linked], JOURNAL_LIMITS.storedBytes - growth + 1 - r);
    const store = memory(JSON.stringify(rows));
    const raw = store.raw();
    expect(raw!.length + r).toBeLessThanOrEqual(JOURNAL_LIMITS.storedBytes);
    expect(() => addReplacement(linked.id, linked.hash!, 1, keyOf(99_999), store)).toThrow(SAFETY_LIMIT);
    expect(store.raw()).toBe(raw);
  });
});

describe('REV-I6: metadata growth keeps the merge headroom', () => {
  it('refuses a linked replacement that would take the journal past the admission byte budget, though the stored limit fits', () => {
    const linked = submitted(1, { nonce: 1 });
    const r = JSON.stringify([{ ...linked, replacements: [keyOf(99_999)] }]).length - JSON.stringify([linked]).length;
    const rows: WalletAttempt[] = [linked];
    let n = 2;
    while (JSON.stringify(rows).length + 1_100 + r <= JOURNAL_LIMITS.admissionBytes) {
      rows.push(submitted(n, { nonce: 1, replacements: range(0, 8).map((i) => keyOf(300_000 + n * 8 + i)) })); n += 1;
    }
    while (JSON.stringify(rows).length + r <= JOURNAL_LIMITS.admissionBytes) { rows.push(submitted(n)); n += 1; }
    const store = memory(JSON.stringify(rows));
    const raw = store.raw();
    expect(raw!.length + r).toBeGreaterThan(JOURNAL_LIMITS.admissionBytes);
    expect(raw!.length + r).toBeLessThan(JOURNAL_LIMITS.storedBytes);
    expect(() => addReplacement(linked.id, linked.hash!, 1, keyOf(99_999), store)).toThrow(SAFETY_LIMIT);
    expect(store.raw()).toBe(raw);
  });
});

describe('REV-I6: unions of several stored copies', () => {
  const lockManager = createTestLocks();
  async function seed(committed: readonly WalletAttempt[], mirror: readonly WalletAttempt[], legacy: readonly WalletAttempt[]) {
    const sources = { committed: JSON.stringify(committed), mirror: JSON.stringify(mirror), legacy: JSON.stringify(legacy) };
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: sources.committed }));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, sources.mirror);
    window.sessionStorage.setItem(ATTEMPT_JOURNAL_KEY, sources.legacy);
    return sources;
  }

  it('merges a full journal with mirror-only and legacy-only records inside the headroom, losing none', async () => {
    const committed = range(0, JOURNAL_LIMITS.admissionAttempts).map((n) => submitted(n));
    const extra = JOURNAL_LIMITS.storedAttempts - JOURNAL_LIMITS.admissionAttempts;
    const mirrorOnly = range(1_000, 1_000 + extra / 2).map((n) => record(n));
    const legacyOnly = range(2_000, 2_000 + extra / 2).map((n) => submitted(n));
    await seed(committed, [...committed.slice(0, 10), ...mirrorOnly], legacyOnly);
    await withAttemptJournal(() => undefined, { lockManager });
    const all = readAttempts();
    expect(all).toHaveLength(JOURNAL_LIMITS.storedAttempts);
    for (const row of [...committed, ...mirrorOnly, ...legacyOnly]) expect(all).toContainEqual(row);
    // What was written stays readable by an older build's reader (same stored limits).
    const stored = JSON.parse(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)!) as unknown[];
    expect(stored.length).toBeLessThanOrEqual(128);
    expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)!.length).toBeLessThanOrEqual(100_000);
    expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBeNull();
    // At the stored limit, new admissions are refused with the reviewable limit message, not a broken journal.
    await expect(withAttemptJournal((store) => beginAttempt(input(5_000), store), { lockManager })).rejects.toThrow(SAFETY_LIMIT);
  });

  it.each([
    ['the mirror', 1, 0],
    ['the legacy tab copy', 0, 1],
    ['both', 1, 1],
  ])('beyond the stored limit by one record in %s: refused with a recoverable message, every copy kept, no wallet request', async (_label, mirrorExtra, legacyExtra) => {
    const committed = range(0, JOURNAL_LIMITS.storedAttempts - mirrorExtra - legacyExtra).map((n) => submitted(n));
    const sources = await seed(committed, range(3_000, 3_000 + mirrorExtra).map((n) => record(n)), range(4_000, 4_000 + legacyExtra + 1).map((n) => record(n)));
    const wallet = new MockWallet({ account, chainId: 84532 });
    const session = await connectWallet({ id: 'mock', name: 'Mock', kind: 'injected', provider: wallet }, 84532);
    await expect(sendViaWallet(session, { to: account, data: '0x', value: 1n }, undefined, { kind: 'payment', scope: keyOf(6_000), lockManager }))
      .rejects.toThrow(COMBINED_LIMIT);
    expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction' || call.method.startsWith('eth_sign'))).toEqual([]);
    expect(wallet.sent).toBeUndefined();
    expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(sources.mirror);
    expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(sources.legacy);
    expect(await snapshotRaw()).toBe(sources.committed);
  });

  it('a union over the byte limit (within the count limit) is refused the same way', async () => {
    const heavy = (n: number): WalletAttempt => submitted(n, { nonce: 1, txDigest: keyOf(n + 7), replacements: range(0, 8).map((i) => keyOf(90_000 + n * 8 + i)) });
    const committed = range(0, 60).map(heavy);
    const sources = await seed(committed, range(100, 150).map(heavy), []);
    expect(sources.committed.length + sources.mirror.length).toBeGreaterThan(JOURNAL_LIMITS.storedBytes);
    expect(JSON.parse(sources.committed)).toHaveLength(60);
    await expect(withAttemptJournal(() => undefined, { lockManager })).rejects.toThrow(COMBINED_LIMIT);
    expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(sources.mirror);
    expect(await snapshotRaw()).toBe(sources.committed);
  });
});

describe('QA-I1: non-destructive journal diagnostic', () => {
  const lockManager = createTestLocks();

  it.each([
    ['truncated', '[{"account":"synthetic-private-marker"', 'invalid'],
    ['wrong schema', '[{"account":"synthetic-private-marker"}]', 'invalid'],
    ['duplicate JSON field', '[{"id":"one","id":"two"}]', 'invalid'],
    ['byte limit, not JSON', 'x'.repeat(100_001), 'invalid'],
    ['valid records over the count limit', JSON.stringify(range(0, 129).map((n) => record(n))), 'over-limit'],
    ['valid records over the byte limit', JSON.stringify(range(0, 110).map((n) => submitted(n, { nonce: 1, txDigest: keyOf(n + 3), replacements: range(0, 8).map((i) => keyOf(60_000 + n * 8 + i)) }))), 'over-limit'],
    ['valid records beyond four times the byte limit (not parsed)', JSON.stringify(range(0, 450).map((n) => submitted(n, { nonce: 1, txDigest: keyOf(n + 3), replacements: range(0, 8).map((i) => keyOf(60_000 + n * 8 + i)) }))), 'invalid'],
  ] as const)('classifies a %s mirror, reveals no record data, writes nothing and never calls the database copy complete', async (_case, raw, expected) => {
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: JSON.stringify([submitted(7)]) }));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, raw);
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const removeItem = vi.spyOn(Storage.prototype, 'removeItem');
    const diagnostic = await diagnoseAttemptJournal();
    expect(diagnostic).toMatchObject({ mirror: expected, mirrorChars: raw.length, snapshot: 'readable', snapshotRecords: 1, complete: false });
    const text = JSON.stringify(diagnostic);
    for (const secret of ['synthetic-private-marker', account.slice(2), keyOf(7).slice(2), submitted(7).hash!.slice(2)]) expect(text).not.toContain(secret);
    expect(setItem).not.toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(raw);
    expect(await snapshotRaw()).toBe(JSON.stringify([submitted(7)]));
  });

  it('reports a readable journal as complete only when both copies parse and their union fits', async () => {
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: JSON.stringify([submitted(1)]) }));
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([submitted(1), record(2)]));
    expect(await diagnoseAttemptJournal()).toEqual({ mirror: 'readable', mirrorChars: expect.any(Number) as number, mirrorRecords: 2, snapshot: 'readable', snapshotRecords: 1, legacy: 'absent', complete: true });
    window.localStorage.removeItem(ATTEMPT_JOURNAL_KEY);
    expect(await diagnoseAttemptJournal()).toMatchObject({ mirror: 'absent', complete: true });
  });

  it('never creates the journal database just to look at it', async () => {
    expect(await diagnoseAttemptJournal()).toMatchObject({ snapshot: 'absent' });
    expect((await indexedDB.databases()).map((db) => db.name)).not.toContain('ghostpay-wallet-attempt-journal');
  });

  it('does not migrate or remove a legacy tab copy', async () => {
    window.sessionStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([record(3)]));
    expect(await diagnoseAttemptJournal()).toMatchObject({ mirror: 'absent', legacy: 'readable', snapshot: 'absent', complete: true });
    expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(JSON.stringify([record(3)]));
  });

  it('reports unavailable storage and an unopenable database without exception detail', async () => {
    vi.stubGlobal('indexedDB', { open: () => { throw new Error('synthetic-private-marker'); } });
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('synthetic-private-marker'); });
    const diagnostic = await diagnoseAttemptJournal();
    expect(diagnostic).toMatchObject({ mirror: 'unavailable', snapshot: 'unavailable', complete: false });
    expect(JSON.stringify(diagnostic)).not.toContain('synthetic-private-marker');
  });

  it('QA-I1: a corrupt mirror beside a valid database copy keeps every wallet request blocked and both copies unchanged', async () => {
    const committed = JSON.stringify([submitted(1), record(2)]);
    await updateJournalSnapshot(() => ({ result: undefined, snapshot: committed }));
    const corrupt = '[{"id":"00000000-0000-4000-8000-000000000003","key":';
    window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, corrupt);
    const wallet = new MockWallet({ account, chainId: 84532 });
    const session = await connectWallet({ id: 'mock', name: 'Mock', kind: 'injected', provider: wallet }, 84532);
    // A fresh invoice that neither copy can be shown to lack: still refused, because the mirror might hold its record.
    await expect(sendViaWallet(session, { to: account, data: '0x', value: 1n }, undefined, { kind: 'payment', scope: keyOf(77), lockManager }))
      .rejects.toThrow(INVALID);
    expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction' || call.method.startsWith('eth_sign'))).toEqual([]);
    expect(wallet.sent).toBeUndefined();
    expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(corrupt);
    expect(await snapshotRaw()).toBe(committed);
    expect(await diagnoseAttemptJournal()).toMatchObject({ mirror: 'invalid', snapshot: 'readable', snapshotRecords: 2, complete: false });
    // Opening the panel's migration and a retry still change nothing.
    await expect(withAttemptJournal(() => undefined, { lockManager })).rejects.toThrow(INVALID);
    expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(corrupt);
    expect(await snapshotRaw()).toBe(committed);
  });
});
