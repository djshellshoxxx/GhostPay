// @vitest-environment jsdom
/**
 * Regression coverage for the unresolved QA-I1 and REV-I6 journal policy decisions.
 *
 * These are safety baselines, NOT an implementation of the optional recovery/reset flow
 * or a raised capacity.  In particular, never interpret an invalid journal as empty.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ATTEMPT_JOURNAL_KEY, beginAttempt, inspectAttemptJournalMirror, readAttempts, type AttemptStorage,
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

describe('QA-I1: non-destructive mirror diagnostics', () => {
  it.each([
    ['truncated', '[{"account":"synthetic-private-marker"'],
    ['wrong schema', '[{"account":"synthetic-private-marker"}]'],
    ['duplicate JSON field', '[{"id":"one","id":"two"}]'],
    ['byte limit', 'x'.repeat(100_001)],
  ])('classifies %s without returning raw evidence or changing admission', (_case, raw) => {
    const store = memory(raw);
    const write = vi.spyOn(store, 'setItem');
    expect(inspectAttemptJournalMirror(store)).toBe('invalid');
    expect(() => beginAttempt(input(0), store)).toThrow();
    expect(store.raw()).toBe(raw);
    expect(write).not.toHaveBeenCalled();
  });

  it('rejects a duplicated JSON key even when ordinary JSON parsing would yield a valid record', () => {
    const valid = memory();
    beginAttempt(input(0), valid);
    const raw = valid.raw()!;
    expect(readAttempts(valid)).toHaveLength(1);
    expect(inspectAttemptJournalMirror(valid)).toBe('readable');
    const duplicate = raw.replace('[{', '[{"id":"ffffffff-ffff-4fff-8fff-ffffffffffff",');
    expect(duplicate).not.toBe(raw);
    expect(JSON.parse(duplicate)).toEqual(JSON.parse(raw));
    const store = memory(duplicate);
    const write = vi.spyOn(store, 'setItem');
    expect(inspectAttemptJournalMirror(store)).toBe('invalid');
    expect(() => beginAttempt(input(1), store)).toThrow();
    expect(store.raw()).toBe(duplicate);
    expect(write).not.toHaveBeenCalled();
  });

  it('distinguishes an absent mirror from a readable one without implying journal completeness', () => {
    const store = memory();
    const write = vi.spyOn(store, 'setItem');
    expect(inspectAttemptJournalMirror(store)).toBe('absent');
    expect(write).not.toHaveBeenCalled();
    const attempt = beginAttempt(input(0), store);
    const raw = JSON.stringify([{ ...attempt, status: 'submitted', hash: keyOf(20) }]);
    store.setItem(ATTEMPT_JOURNAL_KEY, raw);
    write.mockClear();
    expect(inspectAttemptJournalMirror(store)).toBe('readable');
    expect(() => beginAttempt(input(0), store)).toThrow();
    expect(store.raw()).toBe(raw);
    expect(write).not.toHaveBeenCalled();
  });

  it('reports inaccessible storage without leaking exception detail or attempting repair', () => {
    const write = vi.fn();
    const store: AttemptStorage = {
      getItem: () => { throw new Error('synthetic-private-marker'); },
      setItem: write,
    };
    expect(inspectAttemptJournalMirror(store)).toBe('unavailable');
    expect(() => beginAttempt(input(0), store)).toThrow();
    expect(write).not.toHaveBeenCalled();
  });

  it('rejects a non-conforming storage value without coercion or writes', () => {
    const write = vi.fn();
    const store: AttemptStorage = {
      getItem: () => 42 as unknown as string,
      setItem: write,
    };
    expect(inspectAttemptJournalMirror(store)).toBe('invalid');
    expect(() => beginAttempt(input(0), store)).toThrow();
    expect(write).not.toHaveBeenCalled();
  });
});

describe('QA-I1: default browser mirror diagnostics', () => {
  const submitted = {
    ...input(0), id: '00000000-0000-4000-8000-000000000001',
    createdAt: 1, status: 'submitted', hash: keyOf(20),
  };
  const validRaw = JSON.stringify([submitted]);

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  // Spies are installed after the fixture is saved. A diagnostic must not even
  // read the legacy store, much less migrate it or open the durable database.
  function observe() {
    const legacyAccess = vi.spyOn(window, 'sessionStorage', 'get');
    const read = vi.spyOn(Storage.prototype, 'getItem');
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const remove = vi.spyOn(Storage.prototype, 'removeItem');
    const clear = vi.spyOn(Storage.prototype, 'clear');
    const open = vi.spyOn(indexedDB, 'open');
    const request = vi.fn();
    vi.stubGlobal('ethereum', { request });
    return { legacyAccess, read, write, remove, clear, open, request };
  }

  function expectNoSideEffects(spies: ReturnType<typeof observe>): void {
    expect(spies.legacyAccess).not.toHaveBeenCalled();
    expect(spies.write).not.toHaveBeenCalled();
    expect(spies.remove).not.toHaveBeenCalled();
    expect(spies.clear).not.toHaveBeenCalled();
    expect(spies.open).not.toHaveBeenCalled();
    expect(spies.request).not.toHaveBeenCalled();
  }

  it.each([
    { raw: null, health: 'absent' },
    { raw: validRaw, health: 'readable' },
    { raw: '[{"id":"synthetic-private-marker"', health: 'invalid' },
  ])('classifies the actual localStorage mirror as $health without mutation', ({ raw, health }) => {
    const local = window.localStorage;
    if (raw !== null) local.setItem(ATTEMPT_JOURNAL_KEY, raw);
    const spies = observe();
    expect(inspectAttemptJournalMirror()).toBe(health);
    expect(spies.read).toHaveBeenCalledTimes(1);
    expect(spies.read).toHaveBeenCalledWith(ATTEMPT_JOURNAL_KEY);
    expectNoSideEffects(spies);
    expect(local.getItem(ATTEMPT_JOURNAL_KEY)).toBe(raw);
  });

  it('classifies an absent localStorage accessor value as unavailable', () => {
    const local = window.localStorage;
    local.setItem(ATTEMPT_JOURNAL_KEY, validRaw);
    const spies = observe();
    vi.spyOn(window, 'localStorage', 'get').mockReturnValue(undefined as unknown as Storage);
    expect(inspectAttemptJournalMirror()).toBe('unavailable');
    expect(spies.read).not.toHaveBeenCalled();
    expectNoSideEffects(spies);
    expect(local.getItem(ATTEMPT_JOURNAL_KEY)).toBe(validRaw);
  });

  it('classifies a throwing localStorage accessor as unavailable', () => {
    const local = window.localStorage;
    local.setItem(ATTEMPT_JOURNAL_KEY, validRaw);
    const spies = observe();
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('synthetic-private-marker', 'SecurityError');
    });
    expect(inspectAttemptJournalMirror()).toBe('unavailable');
    expect(spies.read).not.toHaveBeenCalled();
    expectNoSideEffects(spies);
    expect(local.getItem(ATTEMPT_JOURNAL_KEY)).toBe(validRaw);
  });

  it('classifies a throwing browser getItem as unavailable', () => {
    const local = window.localStorage;
    local.setItem(ATTEMPT_JOURNAL_KEY, validRaw);
    const spies = observe();
    spies.read.mockImplementation(() => {
      throw new DOMException('synthetic-private-marker', 'SecurityError');
    });
    expect(inspectAttemptJournalMirror()).toBe('unavailable');
    expect(spies.read).toHaveBeenCalledTimes(1);
    expectNoSideEffects(spies);
    spies.read.mockRestore();
    expect(local.getItem(ATTEMPT_JOURNAL_KEY)).toBe(validRaw);
  });

  it.each([null, '[]'])('does not migrate legacy-only evidence when local mirror is %s', (raw) => {
    const local = window.localStorage;
    const legacy = window.sessionStorage;
    if (raw !== null) local.setItem(ATTEMPT_JOURNAL_KEY, raw);
    legacy.setItem(ATTEMPT_JOURNAL_KEY, validRaw);
    const spies = observe();
    expect(inspectAttemptJournalMirror()).toBe(raw === null ? 'absent' : 'readable');
    expect(spies.read).toHaveBeenCalledTimes(1);
    expectNoSideEffects(spies);
    expect(local.getItem(ATTEMPT_JOURNAL_KEY)).toBe(raw);
    expect(legacy.getItem(ATTEMPT_JOURNAL_KEY)).toBe(validRaw);
    // A healthy or absent mirror is not a complete journal. The normal
    // read-only path still exposes the prior submitted record for admission.
    expect(readAttempts()).toEqual([submitted]);
    expect(() => beginAttempt(input(0))).toThrow();
    expect(spies.write).not.toHaveBeenCalled();
    expect(spies.remove).not.toHaveBeenCalled();
    expect(spies.open).not.toHaveBeenCalled();
    expect(spies.request).not.toHaveBeenCalled();
    expect(legacy.getItem(ATTEMPT_JOURNAL_KEY)).toBe(validRaw);
  });
});
