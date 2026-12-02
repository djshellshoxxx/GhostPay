// @vitest-environment jsdom
// REV-I6 seeded model-based fuzzing: three stored copies of the journal (the committed IndexedDB snapshot, the localStorage
// mirror and a tab's legacy sessionStorage copy) with random overlaps and statuses. A union within the stored limits keeps
// every record of every copy; a union beyond them refuses with the combined-limit error and leaves every copy byte-for-byte
// unchanged; a new admission succeeds exactly when the specified admission limits allow it. The union and its contents come
// from an independent model, never from a production read; the admission side checks the specified rule (96 records,
// 75,000 characters with outstanding hashes counted), restated here. Fixed seeds keep every run reproducible.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ATTEMPT_JOURNAL_KEY, JOURNAL_LIMITS, beginAttempt, readAttempts, withAttemptJournal, type WalletAttempt,
} from './duplicateAttemptJournal';
import { updateJournalSnapshot } from './attemptJournalStorage';
import { UserFacingError } from './errors';
import { memoryIndexedDb } from '../test/memoryIndexedDb';
import { createTestLocks } from '../test/locks';

const hex64 = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;
const account = `0x${'1'.repeat(40)}`;
/** One pool record: its unknown and its submitted form share id, action and creation time, so any mix merges cleanly. */
function poolRecord(n: number, heavy: boolean, submitted: boolean): WalletAttempt {
  const base: WalletAttempt = {
    id: `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`, key: hex64(0xa0000 + n), chainId: 84532, account,
    kind: 'payment', createdAt: 1_700_000_000_000 + n, status: 'unknown', ...(heavy ? { txDigest: hex64(0xd0000 + n) } : {}),
  };
  if (!submitted) return base;
  return {
    ...base, status: 'submitted', hash: hex64(0xb0000 + n),
    ...(heavy ? { nonce: n, replacements: Array.from({ length: 8 }, (_, i) => hex64(0xc00000 + n * 8 + i)) } : {}),
  };
}
const key = (e: unknown): string | undefined => e instanceof UserFacingError ? e.translation?.key : undefined;
const completedLength = (rows: readonly WalletAttempt[]): number =>
  JSON.stringify(rows.map((r) => r.status === 'unknown' ? { ...r, status: 'submitted', hash: hex64(0) } : r)).length;

interface Entry { readonly n: number; readonly heavy: boolean; readonly inSnapshot: 0 | 1 | 2; readonly inMirror: 0 | 1 | 2; readonly inLegacy: 0 | 1 | 2 }
// 0: absent from that copy; 1: present as unknown; 2: present as submitted.
const presence = fc.constantFrom<0 | 1 | 2>(0, 0, 1, 2);
const entries = fc.uniqueArray(
  fc.record({ n: fc.nat(1_000), heavy: fc.boolean(), inSnapshot: presence, inMirror: presence, inLegacy: presence }),
  // Large enough to reach both sides of every limit: unions below, at and beyond the admission and stored limits.
  { minLength: 40, maxLength: 230, size: 'max', selector: (e) => e.n },
);

async function run(list: readonly Entry[]): Promise<void> {
  const copy = (pick: (e: Entry) => 0 | 1 | 2): WalletAttempt[] =>
    list.filter((e) => pick(e) !== 0).map((e) => poolRecord(e.n, e.heavy, pick(e) === 2));
  const sources = { snapshot: copy((e) => e.inSnapshot), mirror: copy((e) => e.inMirror), legacy: copy((e) => e.inLegacy) };
  // A single copy beyond the stored limits is not a union case (it is refused as invalid); keep each copy valid.
  const valid = (rows: readonly WalletAttempt[]): boolean =>
    rows.length <= JOURNAL_LIMITS.storedAttempts && JSON.stringify(rows).length <= JOURNAL_LIMITS.storedBytes;
  fc.pre(valid(sources.snapshot) && valid(sources.mirror) && valid(sources.legacy));
  const model = list.filter((e) => e.inSnapshot + e.inMirror + e.inLegacy > 0)
    .map((e) => poolRecord(e.n, e.heavy, Math.max(e.inSnapshot, e.inMirror, e.inLegacy) === 2));
  const fits = model.length <= JOURNAL_LIMITS.storedAttempts && JSON.stringify(model).length <= JOURNAL_LIMITS.storedBytes;

  window.localStorage.clear();
  window.sessionStorage.clear();
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: memoryIndexedDb() });
  const raw = { snapshot: JSON.stringify(sources.snapshot), mirror: JSON.stringify(sources.mirror), legacy: JSON.stringify(sources.legacy) };
  await updateJournalSnapshot(() => ({ result: undefined, snapshot: raw.snapshot }));
  window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, raw.mirror);
  window.sessionStorage.setItem(ATTEMPT_JOURNAL_KEY, raw.legacy);
  const lockManager = createTestLocks();

  const outcome = await withAttemptJournal(() => undefined, { lockManager }).then(() => undefined, (e: unknown) => e);
  if (!fits) {
    expect(key(outcome)).toBe('error.duplicateAttemptJournal.combinedOverLimit');
    expect(window.localStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(raw.mirror);
    expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBe(raw.legacy);
    expect((await updateJournalSnapshot((s) => ({ result: s, snapshot: s as string }))).result).toBe(raw.snapshot);
    return;
  }
  expect(outcome).toBeUndefined();
  const stored = readAttempts();
  expect(new Set(stored.map((r) => r.id))).toEqual(new Set(model.map((r) => r.id)));
  for (const record of model) expect(stored).toContainEqual(record);
  expect(window.sessionStorage.getItem(ATTEMPT_JOURNAL_KEY)).toBeNull();
  const mirror = window.localStorage.getItem(ATTEMPT_JOURNAL_KEY) ?? '[]';
  expect((JSON.parse(mirror) as unknown[]).length).toBeLessThanOrEqual(JOURNAL_LIMITS.storedAttempts);
  expect(mirror.length).toBeLessThanOrEqual(JOURNAL_LIMITS.storedBytes);

  const fresh = { key: hex64(0xeeeee), chainId: 84532, account, kind: 'payment' as const, txDigest: hex64(0xfffff) };
  const probe: WalletAttempt = { ...fresh, id: '00000000-0000-4000-8000-ffffffffffff', createdAt: Date.now(), status: 'unknown' };
  const admits = model.length < JOURNAL_LIMITS.admissionAttempts && completedLength([...model, probe]) <= JOURNAL_LIMITS.admissionBytes;
  const admitted = await withAttemptJournal((store) => beginAttempt(fresh, store), { lockManager }).then(() => true, (e: unknown) => key(e));
  expect(admitted).toBe(admits ? true : 'error.duplicateAttemptJournal.theWalletAttemptJournalReachedItsSafetyLimitReviewAnd');
}

describe('REV-I6: seeded unions of three journal copies', () => {
  it.each([0x5eed1, 0x5eed2, 0x5eed3])('keeps every record or refuses without change (seed %i)', async (seed) => {
    await fc.assert(fc.asyncProperty(entries, run), { seed, numRuns: 40, endOnFailure: true });
  }, 120_000);
});
