import { describe, expect, it } from 'vitest';
import { SecretBox, SecretBoxError } from './secretBox.js';
import { SecretScope, withScope, withScopeAsync } from './scope.js';

const zero = (b: Uint8Array): boolean => b.every((x) => x === 0);

function syncCode(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error instanceof SecretBoxError ? error.code : `other:${error instanceof Error ? error.name : String(error)}`;
  }
}

async function asyncCode(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn();
    return undefined;
  } catch (error) {
    return error instanceof SecretBoxError ? error.code : `other:${error instanceof Error ? error.name : String(error)}`;
  }
}

describe('C03 secret-box boundary hardening', () => {
  it('withScope rejects function-thenables with ASYNC_IN_SYNC_USE and wipes tracked secrets', () => {
    let buf: Uint8Array | undefined;
    const fnThenable = Object.assign(() => undefined, {
      then: () => undefined,
    });
    expect(
      syncCode(() =>
        withScope((s) => {
          buf = s.track(Uint8Array.of(9, 8, 7));
          return fnThenable;
        }),
      ),
    ).toBe('ASYNC_IN_SYNC_USE');
    expect(zero(buf ?? Uint8Array.of(1))).toBe(true);
  });

  it('withScope swallows rejecting async return values so no unhandled rejection escapes', async () => {
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    let buf: Uint8Array | undefined;
    try {
      expect(
        syncCode(() =>
          withScope((s) => {
            buf = s.track(Uint8Array.of(4, 2));
            return Promise.reject(new Error('boom'));
          }),
        ),
      ).toBe('ASYNC_IN_SYNC_USE');
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(zero(buf ?? Uint8Array.of(1))).toBe(true);
      expect(rejections).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('withScope and SecretBox.use fail closed with INVALID_INPUT on throwing .then getters and wipe copies', () => {
    let tracked: Uint8Array | undefined;
    const poisoned: Record<string, unknown> = {};
    Object.defineProperty(poisoned, 'then', {
      get() {
        throw new Error('hostile getter');
      },
    });
    expect(
      syncCode(() =>
        withScope((s) => {
          tracked = s.track(Uint8Array.of(1, 3, 5));
          return poisoned;
        }),
      ),
    ).toBe('INVALID_INPUT');
    expect(zero(tracked ?? Uint8Array.of(1))).toBe(true);

    const box = SecretBox.copyOf(Uint8Array.of(7, 7, 7), { label: 'use-getter' });
    let lent: Uint8Array | undefined;
    expect(
      syncCode(() =>
        box.use((copy) => {
          lent = copy;
          return poisoned;
        }),
      ),
    ).toBe('INVALID_INPUT');
    expect(zero(lent ?? Uint8Array.of(1))).toBe(true);
    expect(box.disposed).toBe(false);
    expect(box.equals(Uint8Array.of(7, 7, 7))).toBe(true);
    box.dispose();
  });

  it('rejects non-function callbacks on withScope, withScopeAsync, SecretBox.use, and SecretBox.useAsync cleanly', async () => {
    const box = SecretBox.copyOf(Uint8Array.of(5, 6), { label: 'cb-check' });
    expect(syncCode(() => withScope(null as unknown as () => void))).toBe('INVALID_INPUT');
    expect(await asyncCode(() => withScopeAsync(123 as unknown as () => Promise<void>))).toBe('INVALID_INPUT');
    expect(syncCode(() => box.use('bad' as unknown as (b: Uint8Array) => void))).toBe('INVALID_INPUT');
    expect(await asyncCode(() => box.useAsync(undefined as unknown as (b: Uint8Array) => Promise<void>))).toBe('INVALID_INPUT');
    expect(box.disposed).toBe(false);
    expect(box.equals(Uint8Array.of(5, 6))).toBe(true);
    box.dispose();
  });

  it('SecretScope.keep refuses non-boxes, foreign boxes, duplicate keep, and closed scopes', () => {
    const foreign = SecretBox.copyOf(Uint8Array.of(1, 2), { label: 'foreign' });
    const scope = new SecretScope();
    const owned = scope.box(Uint8Array.of(3, 4), 'owned');

    expect(syncCode(() => scope.keep({} as unknown as SecretBox))).toBe('INVALID_INPUT');
    expect(syncCode(() => scope.keep(foreign))).toBe('INVALID_INPUT');
    expect(foreign.disposed).toBe(false);

    expect(scope.keep(owned)).toBe(owned);
    expect(syncCode(() => scope.keep(owned))).toBe('INVALID_INPUT');

    scope.close();
    expect(owned.disposed).toBe(false);
    expect(syncCode(() => scope.keep(owned))).toBe('DISPOSED');

    owned.dispose();
    foreign.dispose();
  });

  it('wipes source secrets even when label or opts validation fails and rejects null options with INVALID_INPUT', () => {
    const srcBadLabel = Uint8Array.of(9, 8, 7, 6);
    expect(syncCode(() => SecretBox.copyOf(srcBadLabel, { label: 'bad label!' }))).toBe('INVALID_INPUT');
    expect(zero(srcBadLabel)).toBe(true);

    const srcKeep = Uint8Array.of(9, 8, 7, 6);
    expect(syncCode(() => SecretBox.copyOf(srcKeep, { label: 'bad label!', wipeSource: false }))).toBe('INVALID_INPUT');
    expect(srcKeep).toEqual(Uint8Array.of(9, 8, 7, 6));

    const srcScope = Uint8Array.of(1, 2, 3, 4);
    const scope = new SecretScope();
    expect(syncCode(() => scope.box(srcScope, 'bad label!'))).toBe('INVALID_INPUT');
    expect(zero(srcScope)).toBe(true);
    scope.close();

    const srcNullOpts = Uint8Array.of(5, 5, 5);
    expect(syncCode(() => SecretBox.copyOf(srcNullOpts, null as unknown as { label?: string }))).toBe('INVALID_INPUT');
    expect(zero(srcNullOpts)).toBe(true);

    const srcThrowGetter = Uint8Array.of(8, 6, 7);
    const hostileOpts = Object.defineProperty({}, 'wipeSource', {
      get() {
        throw new Error('boom');
      },
    }) as { wipeSource?: boolean };
    expect(() => SecretBox.copyOf(srcThrowGetter, hostileOpts)).toThrow('boom');
    expect(zero(srcThrowGetter)).toBe(true);

    expect(syncCode(() => SecretBox.random(16, null as unknown as { label?: string }))).toBe('INVALID_INPUT');
  });

  it('reads returned .then getter exactly once in SecretBox.use and withScope', () => {
    const makeOneShot = () => {
      let reads = 0;
      const obj: Record<string, unknown> = {};
      Object.defineProperty(obj, 'then', {
        get() {
          reads += 1;
          return reads === 1 ? () => undefined : undefined;
        },
      });
      return { obj, reads: () => reads };
    };

    const probeA = makeOneShot();
    const box = SecretBox.copyOf(Uint8Array.of(3, 1, 4), { label: 'once' });
    expect(syncCode(() => box.use(() => probeA.obj))).toBe('ASYNC_IN_SYNC_USE');
    expect(probeA.reads()).toBe(1);
    box.dispose();

    const probeB = makeOneShot();
    expect(syncCode(() => withScope(() => probeB.obj))).toBe('ASYNC_IN_SYNC_USE');
    expect(probeB.reads()).toBe(1);
  });
});
