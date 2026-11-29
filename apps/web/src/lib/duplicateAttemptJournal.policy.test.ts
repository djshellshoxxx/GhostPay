/**
 * Regression coverage for the unresolved QA-I1 and REV-I6 journal policy decisions.
 *
 * These are safety baselines, NOT an implementation of the optional recovery/reset flow
 * or a raised capacity.  In particular, never interpret an invalid journal as empty.
 */
import { describe, expect, it } from 'vitest';
import {
  ATTEMPT_JOURNAL_KEY, beginAttempt, readAttempts, type AttemptStorage,
} from './duplicateAttemptJournal';

const keyOf = (n: number): string => `0x${(n + 1).toString(16).padStart(64, '0')}`;
const account = `0x${'1'.repeat(40)}`;
const input = (n: number) => ({
  key: keyOf(n), chainId: 84532, account, kind: 'payment' as const,
});
function memory(raw: string | null = null): AttemptStorage & { raw: () => string | null } {
  let current = raw;
  return {
    getItem: (key) => key === ATTEMPT_JOURNAL_KEY ? current : null,
    setItem: (key, value) => { if (key === ATTEMPT_JOURNAL_KEY) current = value; },
    raw: () => current,
  };
}

describe('journal policy safety baselines (QA-I1 / REV-I6)', () => {
  it.each([['truncated array', '['], ['truncated object', '{'], ['invalid record', '[{}]'], ['oversized bytes', 'x'.repeat(100_001)]])(
    'QA-I1: an unreadable mirror remains byte-for-byte unchanged after refused new admission (%s)',
    (_case, corrupt) => {
      const store = memory(corrupt);
      expect(() => readAttempts(store)).toThrow();
      expect(() => beginAttempt(input(0), store)).toThrow();
      expect(store.raw()).toBe(corrupt);
    },
  );

  it('REV-I6: current admission refuses attempt 129 without evicting any of 128 records', () => {
    const store = memory();
    for (let n = 0; n < 128; n++) beginAttempt(input(n), store);
    const before = store.raw();
    expect(readAttempts(store)).toHaveLength(128);
    expect(() => beginAttempt(input(128), store)).toThrow();
    expect(store.raw()).toBe(before);
    expect(readAttempts(store).map((attempt) => attempt.key)).toEqual(
      Array.from({ length: 128 }, (_, n) => keyOf(n)),
    );
  });

  it('REV-I6: a legacy reader refuses 129 stored records, without rewriting or truncating them', () => {
    const store = memory();
    for (let n = 0; n < 128; n++) beginAttempt(input(n), store);
    const records = JSON.parse(store.raw()!) as unknown[];
    const syntheticExtra = { ...(records[0] as Record<string, unknown>), id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', key: keyOf(128) };
    const oversized = JSON.stringify([...records, syntheticExtra]);
    store.setItem(ATTEMPT_JOURNAL_KEY, oversized);
    expect(() => readAttempts(store)).toThrow();
    expect(() => beginAttempt(input(129), store)).toThrow();
    expect(store.raw()).toBe(oversized);
  });

  it('QA-I1: a valid older-build-only submitted attempt remains a duplicate blocker', () => {
    const store = memory();
    const prior = beginAttempt(input(10), store);
    const submitted = { ...prior, status: 'submitted', hash: `0x${'b'.repeat(64)}` };
    store.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([submitted]));
    expect(readAttempts(store)).toMatchObject([{ key: input(10).key, status: 'submitted', hash: submitted.hash }]);
    const before = store.raw();
    expect(() => beginAttempt(input(10), store)).toThrow();
    expect(store.raw()).toBe(before);
  });
});
