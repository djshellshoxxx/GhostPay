import { describe, expect, it, vi } from 'vitest';
import vm from 'node:vm';

// Round 3 of the independent verification. Each test loads a fresh copy of the module (vi.resetModules + dynamic
// import) because the property under test is what the module captures or reads at load time.

type Mod = typeof import('./secretBox.js');
type ScopeMod = typeof import('./scope.js');
const load = async (): Promise<{ sb: Mod; sc: ScopeMod }> => {
  vi.resetModules();
  return { sb: await import('./secretBox.js'), sc: await import('./scope.js') };
};
const TA = Object.getPrototypeOf(Uint8Array.prototype) as object;

describe('issue 1: wipe fills first and never reads .buffer of a live view', () => {
  it('reads %TypedArray%.prototype.buffer zero times for wipe, a SecretBox cycle and a scope (and still zeroes)', async () => {
    const orig = Object.getOwnPropertyDescriptor(TA, 'buffer')!;
    let reads = 0;
    Object.defineProperty(TA, 'buffer', { ...orig, get(this: Uint8Array) { reads++; return (orig.get as (this: Uint8Array) => unknown).call(this); } });
    try {
      const { sb, sc } = await load();
      reads = 0;
      const k = new Uint8Array(32).fill(7);
      sb.wipe(k);
      expect([...k].every((x) => x === 0)).toBe(true);
      const box = sb.SecretBox.copyOf(new Uint8Array(32).fill(5));
      box.use(() => 0);
      box.dispose();
      const live = new Uint8Array(32).fill(3);
      sc.withScope((s) => { s.track(live); return 1; });
      expect([...live].every((x) => x === 0)).toBe(true);
      expect(reads).toBe(0);
    } finally {
      Object.defineProperty(TA, 'buffer', orig);
      vi.resetModules();
    }
  });
});

describe('issue 2: a later rejection is swallowed for genuine promises of any realm; foreign then() is never called', () => {
  async function unhandledDuring(body: () => void): Promise<unknown[]> {
    const seen: unknown[] = [];
    const saved = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    const on = (r: unknown): void => { seen.push(r); };
    process.on('unhandledRejection', on);
    try {
      body();
      for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 12));
    } finally {
      process.off('unhandledRejection', on);
      for (const l of saved) process.on('unhandledRejection', l as (...a: unknown[]) => void);
    }
    return seen;
  }
  const xrealm = (): unknown => vm.runInNewContext('(async()=>{await 0; throw new Error("late-xrealm")})()');
  const codeOf = (e: unknown): unknown => (typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : e);

  it('(a) use(): a cross-realm promise rejecting late leaves no unhandled rejection', async () => {
    const { sb } = await load();
    const box = sb.SecretBox.copyOf(Uint8Array.of(1, 2, 3));
    let err: unknown;
    const seen = await unhandledDuring(() => { try { box.use(() => xrealm()); } catch (e) { err = e; } });
    expect(codeOf(err)).toBe('ASYNC_IN_SYNC_USE');
    expect(seen).toEqual([]);
  });

  it('(b) withScope(): a cross-realm promise rejecting late leaves no unhandled rejection', async () => {
    const { sc } = await load();
    let err: unknown;
    const seen = await unhandledDuring(() => { try { sc.withScope(() => xrealm()); } catch (e) { err = e; } });
    expect(codeOf(err)).toBe('ASYNC_IN_SYNC_USE');
    expect(seen).toEqual([]);
  });

  it('(c) a genuine promise whose own then is replaced: that then is never called, and nothing is unhandled', async () => {
    const { sb, sc } = await load();
    for (const run of [
      (p: unknown) => { sb.SecretBox.copyOf(Uint8Array.of(1)).use(() => p); },
      (p: unknown) => { sc.withScope(() => p); },
    ]) {
      const spy = vi.fn();
      const p = new Promise<void>((_resolve, reject) => { setTimeout(() => { reject(new Error('late')); }, 0); });
      void Object.defineProperty(p, 'then', { value: spy });
      let err: unknown;
      const seen = await unhandledDuring(() => { try { run(p); } catch (e) { err = e; } });
      expect(codeOf(err)).toBe('ASYNC_IN_SYNC_USE');
      expect(spy).not.toHaveBeenCalled();
      expect(seen).toEqual([]);
    }
  });
});

describe('issue 4: the detached check without ArrayBuffer.prototype.detached', () => {
  it('skips a transferred view, zeroes a sibling, and still reports an out-of-bounds resizable view', async () => {
    const desc = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')!;
    Reflect.deleteProperty(ArrayBuffer.prototype, 'detached');
    try {
      const { sb } = await load();
      const buf = new ArrayBuffer(8) as ArrayBuffer & { transfer(): ArrayBuffer }; // ES2024, not in the ES2022 lib
      const dead = new Uint8Array(buf);
      buf.transfer();
      const sibling = new Uint8Array(4).fill(9);
      expect(() => { sb.wipe(dead, sibling); }).not.toThrow();
      expect([...sibling]).toEqual([0, 0, 0, 0]);
      const Rab = ArrayBuffer as unknown as new (n: number, o: { maxByteLength: number }) => ArrayBuffer & { resize(n: number): void };
      const rab = new Rab(32, { maxByteLength: 64 });
      const v = new Uint8Array(rab, 0, 32).fill(1);
      rab.resize(16);
      expect(() => { sb.wipe(v); }).toThrow(TypeError);
    } finally {
      Object.defineProperty(ArrayBuffer.prototype, 'detached', desc);
      vi.resetModules();
    }
  });
});

describe('issue 5: surviving-mutant pins', () => {
  it('MB4: the detached check uses the captured intrinsic, not a "detached" property planted on the buffer', async () => {
    const { sb } = await load();
    const Rab = ArrayBuffer as unknown as new (n: number, o: { maxByteLength: number }) => ArrayBuffer & { resize(n: number): void };
    const rab = new Rab(32, { maxByteLength: 64 });
    const v = new Uint8Array(rab, 0, 32);
    rab.resize(16);
    Object.defineProperty(rab, 'detached', { get: () => true });
    expect(() => { sb.wipe(v); }).toThrow(TypeError);
  });

  it('MB7: with several bad entries the FIRST error is the one rethrown, and good entries are still zeroed', async () => {
    const { sb } = await load();
    const Rab = ArrayBuffer as unknown as new (n: number, o: { maxByteLength: number }) => ArrayBuffer & { resize(n: number): void };
    const rab = new Rab(32, { maxByteLength: 64 });
    const oob = new Uint8Array(rab, 0, 32);
    rab.resize(16);
    let expected = '';
    try { Uint8Array.prototype.fill.call({} as unknown as Uint8Array, 0); } catch (e) { expected = (e as Error).message; }
    let oobMessage = '';
    try { Uint8Array.prototype.fill.call(oob, 0); } catch (e) { oobMessage = (e as Error).message; }
    expect(expected).not.toBe(oobMessage);
    const good = Uint8Array.of(4, 4);
    let thrown: Error | undefined;
    try { sb.wipe({} as unknown as Uint8Array, good, oob); } catch (e) { thrown = e as Error; }
    expect(thrown?.message).toBe(expected);
    expect([...good]).toEqual([0, 0]);
  });
});

describe('random() without Web Crypto', () => {
  it('fails closed with a typed INVALID_INPUT instead of a raw TypeError', async () => {
    const { sb } = await load();
    vi.stubGlobal('crypto', undefined);
    try {
      let err: unknown;
      try { sb.SecretBox.random(8); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(sb.SecretBoxError);
      expect((err as { code: string }).code).toBe('INVALID_INPUT');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
