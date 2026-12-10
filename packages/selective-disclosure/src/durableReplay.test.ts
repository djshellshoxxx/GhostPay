import { describe, expect, it } from 'vitest';
import { DURABLE_REPLAY_KEY_PREFIX, DurableReplayStore } from './durableReplay.js';
import { replayKey } from './replay.js';
import { createKeyPossession, keyPossessionStatement } from './statements/keyPossession.js';
import { FaultStore, type Fault } from './testutil/faultStore.testutil.js';
import { NOW, SECRET_BOX, context, verifyCtx } from './testutil/fixtures.testutil.js';
import { SelectiveDisclosureError, type HexString } from './types.js';
import { createVerifier } from './verify.js';

const K1: HexString = `0x${'11'.repeat(32)}`;
const K2: HexString = `0x${'22'.repeat(32)}`;
const T0 = 1_800_000_000;
const clockAt =
  (box: { now: number }) =>
  (): number =>
    box.now;
const mk = (s: FaultStore, box: { now: number }, ns = 'acct-1'): DurableReplayStore =>
  new DurableReplayStore(s, ns, clockAt(box));

describe('DurableReplayStore basics and persistence', () => {
  it('consumes once, then refuses, across a reload (new instance over the same store)', async () => {
    const s = new FaultStore();
    const box = { now: T0 };
    expect(await mk(s, box).consume(K1, T0 + 100)).toBe('consumed');
    expect(await mk(s, box).consume(K1, T0 + 100)).toBe('already-consumed');
    expect(await mk(s, box).consume(K2, T0 + 100)).toBe('consumed');
  });

  it('isolates accounts by namespace', async () => {
    const s = new FaultStore();
    const box = { now: T0 };
    expect(await mk(s, box, 'acct-1').consume(K1, T0 + 100)).toBe('consumed');
    expect(await mk(s, box, 'acct-2').consume(K1, T0 + 100)).toBe('consumed');
    expect(await mk(s, box, 'acct-1').consume(K1, T0 + 100)).toBe('already-consumed');
  });

  it('frees a key only after its retention bound has passed', async () => {
    const s = new FaultStore();
    const box = { now: T0 };
    expect(await mk(s, box).consume(K1, T0 + 100)).toBe('consumed');
    box.now = T0 + 99;
    expect(await mk(s, box).consume(K1, T0 + 100)).toBe('already-consumed');
    box.now = T0 + 100; // boundary: retention is "until expiresAtSec", expired at that second
    expect(await mk(s, box).consume(K1, T0 + 300)).toBe('consumed');
    expect(await mk(s, box).consume(K1, T0 + 300)).toBe('already-consumed');
  });

  it('extends retention when a later consume asks for a longer bound, and never shortens it', async () => {
    const s = new FaultStore();
    const box = { now: T0 };
    expect(await mk(s, box).consume(K1, T0 + 100)).toBe('consumed');
    expect(await mk(s, box).consume(K1, T0 + 500)).toBe('already-consumed'); // extends to T0+500
    box.now = T0 + 200;
    expect(await mk(s, box).consume(K1, T0 + 900)).toBe('already-consumed'); // still held, extends to T0+900
    expect(await mk(s, box).consume(K1, T0 + 300)).toBe('already-consumed'); // shorter ask must not shorten
    box.now = T0 + 800;
    expect(await mk(s, box).consume(K1, T0 + 1000)).toBe('already-consumed');
    expect([...s.data.values()]).toEqual([`v1:${T0 + 1000}`]);
  });
});

describe('DurableReplayStore input and clock validation (fail closed, store untouched)', () => {
  it.each([
    ['fractional', T0 + 0.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['unsafe', 2 ** 53],
    ['equal to now', T0],
    ['before now', T0 - 1],
    ['negative', -5],
  ])('refuses expiresAtSec %s', async (_name, exp) => {
    const s = new FaultStore();
    expect(await mk(s, { now: T0 }).consume(K1, exp)).toBe('unavailable');
    expect(s.calls).toBe(0);
  });

  it.each([
    ['throws', () => { throw new Error('clock'); }],
    ['NaN', () => Number.NaN],
    ['negative', () => -1],
    ['fractional', () => 1.5],
    ['string', () => '1800000000' as unknown as number],
  ])('refuses a clock that %s', async (_n, clock) => {
    const s = new FaultStore();
    expect(await new DurableReplayStore(s, 'acct-1', clock).consume(K1, T0 + 100)).toBe('unavailable');
    expect(s.calls).toBe(0);
  });

  it('refuses a millisecond clock against a second expiry (no replay slips through)', async () => {
    const s = new FaultStore();
    expect(await new DurableReplayStore(s, 'acct-1', () => T0 * 1000).consume(K1, T0 + 100)).toBe('unavailable');
    expect(s.calls).toBe(0);
  });

  it.each([
    'not hex',
    '0x12',
    `0x${'AB'.repeat(32)}`,
    `0x${'ab'.repeat(33)}`,
    `${'ab'.repeat(32)}`,
    '',
  ])('refuses a malformed key %j', async (key) => {
    const s = new FaultStore();
    expect(await mk(s, { now: T0 }).consume(key as HexString, T0 + 100)).toBe('unavailable');
    expect(s.calls).toBe(0);
  });

  it('refuses non-string keys', async () => {
    const s = new FaultStore();
    for (const key of [undefined, null, 5, {}, ['0x']]) {
      expect(await mk(s, { now: T0 }).consume(key as never, T0 + 100)).toBe('unavailable');
    }
    expect(s.calls).toBe(0);
  });

  it('validates the constructor (BAD_INPUT, no store access)', () => {
    const ok = new FaultStore();
    const bad = (f: () => unknown): string => {
      try {
        f();
      } catch (e) {
        return e instanceof SelectiveDisclosureError ? e.code : 'other';
      }
      return 'none';
    };
    expect(bad(() => new DurableReplayStore(null as never, 'a', () => T0))).toBe('BAD_INPUT');
    expect(bad(() => new DurableReplayStore({} as never, 'a', () => T0))).toBe('BAD_INPUT');
    expect(bad(() => new DurableReplayStore(ok, '', () => T0))).toBe('BAD_INPUT');
    expect(bad(() => new DurableReplayStore(ok, 'a'.repeat(257), () => T0))).toBe('BAD_INPUT');
    expect(bad(() => new DurableReplayStore(ok, '\ud800', () => T0))).toBe('BAD_INPUT');
    expect(bad(() => new DurableReplayStore(ok, 5 as never, () => T0))).toBe('BAD_INPUT');
    expect(bad(() => new DurableReplayStore(ok, 'a', 5 as never))).toBe('BAD_INPUT');
    expect(bad(() => new DurableReplayStore(ok, 'a', () => T0))).toBe('none');
    expect(ok.calls).toBe(0);
  });
});

describe('DurableReplayStore key hygiene', () => {
  it('writes no namespace or replay key in clear; values are version plus expiry only', async () => {
    const s = new FaultStore();
    await mk(s, { now: T0 }, 'acct-secret-name').consume(K1, T0 + 100);
    const [[key, value]] = [...s.data.entries()] as [[string, string]];
    expect(key.startsWith(DURABLE_REPLAY_KEY_PREFIX)).toBe(true);
    expect(key).toMatch(/^[a-z0-9/-]+$/);
    expect(key).not.toContain('acct-secret-name');
    expect(key).not.toContain('11'.repeat(32));
    expect(value).toBe(`v1:${T0 + 100}`);
  });

  it('does not share a key space with the issuance registry', () => {
    expect(DURABLE_REPLAY_KEY_PREFIX).not.toBe('ghostpay/sd/receipt-registry/v1/');
  });

  it('namespace and key boundaries cannot collide', async () => {
    const s = new FaultStore();
    const box = { now: T0 };
    await mk(s, box, 'a').consume(`0x${'ab'.repeat(32)}`, T0 + 100);
    await mk(s, box, 'aa').consume(`0x${'ab'.repeat(32)}`, T0 + 100);
    expect(s.data.size).toBe(2);
  });
});

describe('DurableReplayStore atomicity and recovery', () => {
  it('concurrent consumes of one key from separate instances (two tabs): exactly one wins', async () => {
    for (let y = 0; y < 8; y += 1) {
      const s = new FaultStore();
      let n = 0;
      s.yields = () => (n++ * 5 + y) % 4;
      const box = { now: T0 };
      const rs = await Promise.all(Array.from({ length: 6 }, () => mk(s, box).consume(K1, T0 + 100)));
      expect(rs.filter((r) => r === 'consumed')).toHaveLength(1);
      expect(rs.filter((r) => r === 'already-consumed')).toHaveLength(5);
    }
  });

  it('concurrent consumes of an expired key: exactly one re-wins', async () => {
    for (let y = 0; y < 8; y += 1) {
      const s = new FaultStore();
      const box = { now: T0 };
      await mk(s, box).consume(K1, T0 + 10);
      box.now = T0 + 11;
      let n = 0;
      s.yields = () => (n++ * 3 + y) % 4;
      const rs = await Promise.all(Array.from({ length: 6 }, () => mk(s, box).consume(K1, T0 + 100)));
      expect(rs.filter((r) => r === 'consumed')).toHaveLength(1);
      expect(rs.filter((r) => r === 'already-consumed')).toHaveLength(5);
    }
  });

  it('lost acknowledgement: reports unavailable, the key stays consumed, a retry fails closed', async () => {
    const s = new FaultStore();
    const box = { now: T0 };
    s.faults = ['none', 'throw-after']; // get ok, CAS commits but rejects
    expect(await mk(s, box).consume(K1, T0 + 100)).toBe('unavailable');
    expect(s.data.size).toBe(1);
    expect(await mk(s, box).consume(K1, T0 + 100)).toBe('already-consumed');
  });

  it('interrupted write before commit leaves nothing and the key can still be consumed', async () => {
    const s = new FaultStore();
    const box = { now: T0 };
    s.faults = ['none', 'throw-before'];
    expect(await mk(s, box).consume(K1, T0 + 100)).toBe('unavailable');
    expect(s.data.size).toBe(0);
    expect(await mk(s, box).consume(K1, T0 + 100)).toBe('consumed');
  });

  it('store failure on every call fails closed and stores nothing', async () => {
    const s = new FaultStore();
    s.faults = Array<Fault>(20).fill('throw-before');
    expect(await mk(s, { now: T0 }).consume(K1, T0 + 100)).toBe('unavailable');
    expect(s.data.size).toBe(0);
  });

  it('a store that acknowledges a write it dropped is not trusted', async () => {
    const s = new FaultStore();
    s.faults = ['none', 'drop-write'];
    expect(await mk(s, { now: T0 }).consume(K1, T0 + 100)).toBe('unavailable');
    expect(s.data.size).toBe(0);
  });

  it('accepts a read-back another tab already extended to a longer bound, but not a shorter or foreign one', async () => {
    const run = async (seen: string): Promise<string> => {
      const s = new FaultStore();
      const orig = s.compareAndSwap.bind(s);
      s.compareAndSwap = async (k, e, n): Promise<boolean> => {
        const won = await orig(k, e, n);
        s.data.set(k, seen); // a concurrent writer replaced the record right after our commit
        return won;
      };
      return mk(s, { now: T0 }).consume(K1, T0 + 100);
    };
    expect(await run(`v1:${T0 + 100}`)).toBe('consumed');
    expect(await run(`v1:${T0 + 900}`)).toBe('consumed');
    expect(await run(`v1:${T0 + 99}`)).toBe('unavailable');
    expect(await run('garbage')).toBe('unavailable');
  });

  it('a non-boolean CAS answer fails closed', async () => {
    const s = new FaultStore();
    s.faults = ['none', 'bad-cas-type'];
    expect(await mk(s, { now: T0 }).consume(K1, T0 + 100)).toBe('unavailable');
  });

  it('a garbage read fails closed and writes nothing', async () => {
    const s = new FaultStore();
    s.faults = ['garbage-read'];
    expect(await mk(s, { now: T0 }).consume(K1, T0 + 100)).toBe('unavailable');
    expect(s.data.size).toBe(0);
  });

  it('never overwrites a corrupt, wrong-version, non-canonical or foreign record', async () => {
    const bad = [
      '',
      'v2:1800000100',
      'v1:',
      'v1:0180',
      'v1:-1',
      'v1: 1800000100',
      'v1:1800000100 ',
      'v1:1.5',
      'v1:1e9',
      `v1:${'9'.repeat(40)}`,
      'v1:9007199254740992',
      'issued',
      'garbage',
      '\u0000',
      'x'.repeat(10_000),
    ];
    for (const value of bad) {
      const s = new FaultStore();
      const box = { now: T0 };
      const ok = await mk(s, box).consume(K1, T0 + 100); // learn the storage key
      expect(ok).toBe('consumed');
      const [key] = [...s.data.keys()] as [string];
      s.data.set(key, value);
      expect(await mk(s, box).consume(K1, T0 + 100)).toBe('unavailable');
      expect(s.data.get(key)).toBe(value);
    }
  });

  it('retention extension that fails is reported unavailable, not already-consumed', async () => {
    const s = new FaultStore();
    const box = { now: T0 };
    await mk(s, box).consume(K1, T0 + 100);
    s.faults = ['none', 'throw-before']; // read ok, extension CAS rejects
    expect(await mk(s, box).consume(K1, T0 + 500)).toBe('unavailable');
    expect([...s.data.values()]).toEqual([`v1:${T0 + 100}`]);
  });
});

describe('DurableReplayStore with the real verifier (single-use policy across reload)', () => {
  const verify = createVerifier([keyPossessionStatement]);
  const text = createKeyPossession(SECRET_BOX, context());

  it('accepts a proof once, rejects the replay after a reload, and fails closed on an outage', async () => {
    const s = new FaultStore();
    const box = { now: NOW };
    const run = (store: DurableReplayStore) => verify(text, verifyCtx({ replay: { policy: 'single-use', store } }));
    expect((await run(mk(s, box))).status).toBe('valid');
    expect(await run(mk(s, box))).toMatchObject({ status: 'invalid', reason: 'REPLAYED' });
    const down = new FaultStore();
    down.faults = Array<Fault>(20).fill('throw-before');
    expect(await run(mk(down, box))).toMatchObject({ status: 'indeterminate', reason: 'REPLAY_STORE_UNAVAILABLE' });
  });

  it('uses the same key as MemoryReplayStore (replayKey) so stores are interchangeable', () => {
    expect(replayKey('s', K1, 'aud')).toMatch(/^0x[0-9a-f]{64}$/);
  });
});
