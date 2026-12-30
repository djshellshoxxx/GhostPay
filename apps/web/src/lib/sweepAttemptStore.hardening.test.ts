import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SweepLock } from './sweep';
import { SWEEP_JOURNAL_KEY } from './sweepAttemptJournal';
import { createSweepOrigin, type SweepOrigin } from '../test/sweepTabs';

const CHAIN = 84532;
const OWNER = '0x5555555555555555555555555555555555555555' as const;
const H1 = `0x${'a1'.repeat(32)}` as const;
const H2 = `0x${'b2'.repeat(32)}` as const;
const H_FAKE = `0x${'c3'.repeat(32)}` as const;

let origin: SweepOrigin;

beforeEach(() => {
  origin = createSweepOrigin();
  vi.stubGlobal('indexedDB', origin.indexedDB);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sweepAttemptStore hardening regressions', () => {
  it('does not regress submitted status or drop otherHashes in memory on a stale mirror event', async () => {
    const tab = origin.openTab();
    const initial: SweepLock = { chainId: CHAIN, owner: OWNER, nonce: 5, expectedHash: H1, status: 'unknown-after-handoff' };
    await tab.store.begin(initial);
    const replaced: SweepLock = { chainId: CHAIN, owner: OWNER, nonce: 5, expectedHash: H2, status: 'submitted' };
    const committed = await tab.store.begin(replaced, initial);
    expect(committed).toMatchObject({ status: 'submitted', expectedHash: H2, otherHashes: [H1] });

    // Simulate a lagging localStorage mirror carrying the same nonce/expectedHash but stale status and missing otherHashes.
    const staleMirror: SweepLock = { chainId: CHAIN, owner: OWNER, nonce: 5, expectedHash: H2, status: 'unknown-after-handoff' };
    origin.shared.set(SWEEP_JOURNAL_KEY, JSON.stringify([staleMirror]));
    tab.store.handleStorageEvent(SWEEP_JOURNAL_KEY);

    // Memory keeps the authoritative submitted lock and replacement history immediately, and refresh reconciles from IndexedDB.
    expect(tab.store.get(CHAIN, OWNER)).toMatchObject({ status: 'submitted', expectedHash: H2, otherHashes: [H1] });
    await tab.store.waitForRefresh();
    expect(tab.store.get(CHAIN, OWNER)).toMatchObject({ status: 'submitted', expectedHash: H2, otherHashes: [H1] });
  });

  it('ignores caller-supplied proposed.otherHashes during same-nonce replacement when derived otherHashes is empty', async () => {
    const tab = origin.openTab();
    const existing: SweepLock = { chainId: CHAIN, owner: OWNER, nonce: 7, expectedHash: H1, status: 'unknown-after-handoff' };
    await tab.store.begin(existing);

    const proposed: SweepLock = {
      chainId: CHAIN,
      owner: OWNER,
      nonce: 7,
      expectedHash: H1,
      otherHashes: [H_FAKE],
      status: 'submitted',
    };
    const committed = await tab.store.begin(proposed, existing);
    expect(committed.otherHashes).toBeUndefined();
    expect(tab.store.get(CHAIN, OWNER)?.otherHashes).toBeUndefined();
  });

  it('never downgrades awaitingRecheck from submitted to unknown-after-handoff on a later unsaved rollback', async () => {
    let blocked = false;
    const tab = origin.openTab({
      locks: () => {
        if (blocked) throw new Error('temporary lock loss');
        return origin.locks;
      },
    });
    const included: SweepLock = { chainId: CHAIN, owner: OWNER, nonce: 9, expectedHash: H1, status: 'included' };
    await tab.store.begin(included);

    blocked = true;
    expect(await tab.store.resolve(included, { ...included, status: 'submitted' })).toBe('unavailable');
    expect(tab.store.get(CHAIN, OWNER)?.awaitingRecheck).toBe('submitted');

    expect(await tab.store.resolve(included, { ...included, status: 'unknown-after-handoff' })).toBe('unavailable');
    expect(tab.store.get(CHAIN, OWNER)?.awaitingRecheck).toBe('submitted');

    blocked = false;
    await tab.store.discard();
    expect(tab.store.get(CHAIN, OWNER)).toMatchObject({ nonce: 9, expectedHash: H1, status: 'submitted' });
  });
});
