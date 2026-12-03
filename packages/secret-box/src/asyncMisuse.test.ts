import { describe, expect, it } from 'vitest';
import { SecretBox, SecretBoxError } from './secretBox.js';
import { withScope } from './scope.js';

/** Runs `body`, then collects every 'unhandledRejection' raised while it and its follow-up ticks ran. */
async function collectUnhandled(body: () => void): Promise<unknown[]> {
  const seen: unknown[] = [];
  const saved = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  const onRej = (reason: unknown): void => {
    seen.push(reason);
  };
  process.on('unhandledRejection', onRej);
  try {
    body();
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 10));
  } finally {
    process.off('unhandledRejection', onRej);
    for (const l of saved) process.on('unhandledRejection', l as (...a: unknown[]) => void);
  }
  return seen;
}

const codeOf = (e: unknown): unknown => (e instanceof SecretBoxError ? e.code : e);

describe('withScope async misuse (R2-2)', () => {
  it('control: SecretBox.use(async ...) that rejects late leaves no unhandled rejection', async () => {
    const box = SecretBox.copyOf(Uint8Array.of(1, 2, 3), { label: 'k' });
    let syncErr: unknown;
    const unhandled = await collectUnhandled(() => {
      try {
        void box.use(async () => {
          await Promise.resolve();
          throw new Error('late');
        });
      } catch (e) {
        syncErr = e;
      }
    });
    expect(codeOf(syncErr)).toBe('ASYNC_IN_SYNC_USE');
    expect(unhandled.map(codeOf)).toEqual([]);
  });

  it('withScope(async ...) throws ASYNC_IN_SYNC_USE and leaves no unhandled rejection', async () => {
    let syncErr: unknown;
    const unhandled = await collectUnhandled(() => {
      try {
        void withScope(async (s) => {
          s.track(Uint8Array.of(1));
          await Promise.resolve();
          s.track(Uint8Array.of(2)); // scope already closed -> DISPOSED
        });
      } catch (e) {
        syncErr = e;
      }
    });
    expect(codeOf(syncErr)).toBe('ASYNC_IN_SYNC_USE');
    expect(unhandled.map(codeOf)).toEqual([]);
  });

  it('withScope detects a callable thenable like SecretBox.use does', () => {
    const callableThenable = Object.assign(() => 0, { then: (): void => undefined });
    let useErr: unknown;
    try {
      SecretBox.copyOf(Uint8Array.of(7)).use(() => callableThenable);
    } catch (e) {
      useErr = e;
    }
    expect(codeOf(useErr)).toBe('ASYNC_IN_SYNC_USE');
    let scopeErr: unknown;
    try {
      withScope(() => callableThenable);
    } catch (e) {
      scopeErr = e;
    }
    expect(codeOf(scopeErr)).toBe('ASYNC_IN_SYNC_USE');
  });

  it('a throwing then() still yields ASYNC_IN_SYNC_USE', () => {
    const bad = { then(): never { throw new Error('boom'); } };
    let err: unknown;
    try {
      withScope(() => bad);
    } catch (e) {
      err = e;
    }
    expect(codeOf(err)).toBe('ASYNC_IN_SYNC_USE');
  });

  it('does not start a lazy non-promise thenable (#7): then() is never called', () => {
    let called = 0;
    const lazy = { then(): void { called++; } };
    expect(() => withScope(() => lazy)).toThrow(SecretBoxError);
    expect(() => SecretBox.copyOf(Uint8Array.of(1)).use(() => lazy)).toThrow(SecretBoxError);
    expect(called).toBe(0);
  });
});
