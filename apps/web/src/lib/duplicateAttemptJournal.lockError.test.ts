import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestLocks } from '../test/locks';
import { browserAttemptLocks } from './duplicateAttemptJournal';
import { UserFacingError } from './errors';

const LOCK_NAME = 'ghostpay:durable-wallet-attempts:v1';
const UNAVAILABLE_KEY = 'error.duplicateAttemptJournal.theWalletAttemptJournalIsUnavailableOrInvalidNoNew';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('browserAttemptLocks abort-vs-callback error handling', () => {
  it('maps pre-acquisition abort timeout to the typed journal-unavailable error', async () => {
    const locks = createTestLocks();
    const controller = new AbortController();
    vi.stubGlobal('navigator', { locks });
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);

    let release: () => void = () => undefined;
    const holder = locks.request(LOCK_NAME, () => new Promise<void>((resolve) => { release = resolve; }));
    const waiting = browserAttemptLocks().request(LOCK_NAME, () => Promise.resolve('ok'));
    controller.abort();

    await expect(waiting).rejects.toMatchObject({ translation: { key: UNAVAILABLE_KEY } });
    release();
    await holder;
    expect(locks.isHeld(LOCK_NAME)).toBe(false);
  });

  it.each([
    'error.duplicateAttemptJournal.combinedOverLimit',
    'error.duplicateAttemptJournal.dismissedPaymentsFull',
  ] as const)('preserves post-acquisition error %s when signal aborts after the lock is granted', async (errorKey) => {
    const locks = createTestLocks();
    const controller = new AbortController();
    vi.stubGlobal('navigator', { locks });
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);

    const expected = new UserFacingError({ key: errorKey });
    const caught: unknown = await browserAttemptLocks()
      .request(LOCK_NAME, async () => {
        // Simulate >20 s work (such as scrypt on Tor Browser) completing after the timeout signal fired.
        controller.abort();
        await Promise.resolve();
        throw expected;
      })
      .then(() => undefined, (error: unknown) => error);

    expect(caught).toBe(expected);
    expect(caught).toBeInstanceOf(UserFacingError);
    expect((caught as UserFacingError).translation?.key).toBe(errorKey);
    expect(locks.isHeld(LOCK_NAME)).toBe(false);
  });

  it('preserves a synchronous callback throw even when signal is already aborted inside the granted callback', async () => {
    const controller = new AbortController();
    const expected = new UserFacingError({ key: 'error.duplicateAttemptJournal.combinedOverLimit' });
    const fakeLocks = {
      request: (_name: string, _opts: LockOptions, cb: (lock: Lock | null) => Promise<unknown>): Promise<unknown> => {
        try {
          return Promise.resolve(cb(null));
        } catch (error) {
          return Promise.reject(error instanceof Error ? error : new Error('lock callback failed'));
        }
      },
    };
    vi.stubGlobal('navigator', { locks: fakeLocks });
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);

    const caught: unknown = await browserAttemptLocks()
      .request(LOCK_NAME, () => {
        controller.abort();
        throw expected;
      })
      .then(() => undefined, (error: unknown) => error);

    expect(caught).toBe(expected);
  });

  it('passes no signal when unbounded and propagates callback errors intact', async () => {
    let seenOptions: LockOptions | undefined;
    const expected = new UserFacingError({ key: 'error.duplicateAttemptJournal.dismissedPaymentsFull' });
    const fakeLocks = {
      request: (_name: string, opts: LockOptions, cb: (lock: Lock | null) => Promise<unknown>): Promise<unknown> => {
        seenOptions = opts;
        return Promise.resolve(cb(null));
      },
    };
    vi.stubGlobal('navigator', { locks: fakeLocks });

    const caught: unknown = await browserAttemptLocks(false)
      .request(LOCK_NAME, () => Promise.reject(expected))
      .then(() => undefined, (error: unknown) => error);

    expect(seenOptions).toEqual({ mode: 'exclusive' });
    expect(caught).toBe(expected);
  });
});
