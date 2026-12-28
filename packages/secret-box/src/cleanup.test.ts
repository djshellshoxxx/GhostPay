import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { SecretBox, SecretBoxError, wipe, withScope } from './index.js';

// Resizable buffers are available in the test runtime, beyond the package's ES2022 library types.
const ResizableBuffer = ArrayBuffer as unknown as new (
  length: number, options: { maxByteLength: number },
) => ArrayBuffer & { resize(length: number): void };

function failure(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a synchronous failure');
}

async function loadLegacyWipe(): Promise<typeof wipe> {
  const descriptor = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached');
  vi.resetModules();
  try {
    Reflect.deleteProperty(ArrayBuffer.prototype, 'detached');
    return (await import('./secretBox.js')).wipe;
  } finally {
    if (descriptor) Object.defineProperty(ArrayBuffer.prototype, 'detached', descriptor);
    vi.resetModules();
  }
}

describe('wipe cleanup', () => {
  it('fills a live view without reading its backing buffer', async () => {
    const live = Uint8Array.of(1, 2);
    const proto = Reflect.getPrototypeOf(Uint8Array.prototype) as Uint8Array;
    vi.resetModules();
    const reads = vi.spyOn(proto, 'buffer', 'get');
    try {
      const fresh = await import('./secretBox.js');
      reads.mockClear();
      fresh.wipe(live);
      expect(reads).not.toHaveBeenCalled();
      expect([...live]).toEqual([0, 0]);
    } finally {
      reads.mockRestore();
      vi.resetModules();
    }
  });

  it('clears every valid sibling and reports the first of two different fill errors', () => {
    const invalid = {} as Uint8Array;
    const buffer = new ResizableBuffer(4, { maxByteLength: 8 });
    const outOfBounds = new Uint8Array(buffer, 0, 4);
    buffer.resize(2);
    const first = failure(() => Uint8Array.prototype.fill.call(invalid, 0));
    expect(first).not.toEqual(failure(() => outOfBounds.fill(0)));
    const middle = Uint8Array.of(1);
    const last = Uint8Array.of(2);
    expect(failure(() => wipe(invalid, middle, null, outOfBounds, undefined, last))).toEqual(first);
    expect([...middle, ...last]).toEqual([0, 0]);
  });

  describe.each(['native', 'legacy'] as const)('%s detachment check', (mode) => {
    it('skips a transferred view, leaves the moved bytes alone and wipes the next view', async () => {
      const clear = mode === 'legacy' ? await loadLegacyWipe() : wipe;
      const view = Uint8Array.of(7, 8);
      const moved = structuredClone(view, { transfer: [view.buffer] });
      const next = Uint8Array.of(3);
      clear(view, next);
      expect([...moved]).toEqual([7, 8]);
      expect([...next]).toEqual([0]);
    });

    it.each([0, 2])('reports an attached fixed view after shrinking to %i bytes without reading own getters', async (size) => {
      const clear = mode === 'legacy' ? await loadLegacyWipe() : wipe;
      const buffer = new ResizableBuffer(4, { maxByteLength: 8 });
      const view = new Uint8Array(buffer, 0, 4);
      buffer.resize(size);
      const getter = vi.fn(() => { throw new Error('unexpected property read'); });
      Object.defineProperty(view, 'buffer', { get: getter });
      Object.defineProperty(buffer, 'detached', { get: getter });
      Object.defineProperty(buffer, 'byteLength', { get: getter });
      const next = Uint8Array.of(4);
      expect(() => clear(view, next)).toThrow(TypeError);
      expect(getter).not.toHaveBeenCalled();
      expect([...next]).toEqual([0]);
    });
  });
});

describe.each(['use', 'withScope'] as const)('%s synchronous callback cleanup', (api) => {
  function rejectResult(value: unknown, code: 'ASYNC_IN_SYNC_USE' | 'INVALID_INPUT'): void {
    const box = SecretBox.copyOf(Uint8Array.of(1));
    try {
      const error = failure(() => api === 'use' ? box.use(() => value) : withScope(() => value));
      expect(error).toBeInstanceOf(SecretBoxError);
      expect(error).toMatchObject({ code });
    } finally {
      box.dispose();
    }
  }

  it('reads then once and never starts a lazy thenable', () => {
    const start = vi.fn();
    const read = vi.fn(() => start);
    rejectResult(Object.defineProperty({}, 'then', { get: read }), 'ASYNC_IN_SYNC_USE');
    expect(read).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
  });

  it.each([
    { kind: 'original method', code: 'ASYNC_IN_SYNC_USE' },
    { kind: 'replacement method', code: 'ASYNC_IN_SYNC_USE' },
    { kind: 'throwing getter', code: 'INVALID_INPUT' },
  ] as const)('handles a late cross-realm rejection with a $kind for then', async ({ kind, code }) => {
    const { promise, reject } = runInNewContext('Promise.withResolvers()') as {
      promise: Promise<void>;
      reject: (reason: Error) => void;
    };
    expect(promise).not.toBeInstanceOf(Promise);
    const replacement = vi.fn();
    const read = vi.fn(() => {
      if (kind === 'throwing getter') throw new Error('cannot read then');
      return replacement;
    });
    if (kind !== 'original method') void Object.defineProperty(promise, 'then', { get: read });
    rejectResult(promise, code);
    expect(read).toHaveBeenCalledTimes(kind === 'original method' ? 0 : 1);
    expect(replacement).not.toHaveBeenCalled();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      reject(new Error('late callback failure'));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('SecretBox.random input errors', () => {
  it.each([undefined, {}])('reports INVALID_INPUT when getRandomValues is unavailable on %s', (source) => {
    vi.stubGlobal('crypto', source);
    try {
      const error = failure(() => SecretBox.random(4));
      expect(error).toBeInstanceOf(SecretBoxError);
      expect(error).toMatchObject({ code: 'INVALID_INPUT' });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
