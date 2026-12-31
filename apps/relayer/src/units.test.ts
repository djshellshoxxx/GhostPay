import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  createWebhookAlerts,
  isPublicIp,
  nullAlerts,
  publicOnlyLookup,
  validateWebhookUrl,
} from './alerts.js';
import { Metrics } from './metrics.js';
import { DailyBudget } from './budget.js';
import { parseAddress, parseHex, parseInt53, parseObject, parseUint } from './codec.js';
import { RelayerError, SimulationRevert, invalid } from './errors.js';
import { ChainLane, NonceManager } from './lane.js';
import { KeyHasher, LruMap, RateLimiter } from './limiter.js';
import { createLogger, nullLogger, sanitizeFields } from './log.js';
import { allowAllPolicy } from './policy.js';
import { FixedStablePriceSource, RpcGasPriceSource, parseUsdMicro, type AllowedToken } from './pricing.js';
import { makeKeyring, signQuote, verifyQuote, type QuoteClaims } from './quoteToken.js';
import { revertToError } from './service.js';
import { CHAIN_ID, DEST, FEE_TO, FakeChain, OWNER, USDC } from './harness.testutil.js';

describe('codec', () => {
  it('parseObject enforces shape', () => {
    expect(parseObject({ a: 1 }, 'x', ['a'])).toEqual({ a: 1 });
    expect(() => parseObject(Object.create({ a: 1 }) as object, 'x', [])).toThrow(RelayerError);
    expect(() => parseObject([], 'x', [])).toThrow();
    expect(() => parseObject({ a: 1, b: 2 }, 'x', ['a'])).toThrow();
    expect(() => parseObject({}, 'x', ['a'])).toThrow();
    expect(parseObject(Object.create(null) as object, 'x', [])).toEqual({});
  });
  it('parses uints, ints, hex, addresses', () => {
    expect(parseUint('0', 'f')).toBe(0n);
    expect(parseUint('7', 'f', 1n, 7n)).toBe(7n);
    expect(() => parseUint('8', 'f', 1n, 7n)).toThrow();
    expect(() => parseUint('0', 'f', 1n)).toThrow();
    expect(parseInt53(5, 'f', 1, 5)).toBe(5);
    expect(() => parseInt53(NaN, 'f', 1, 5)).toThrow();
    expect(parseHex(`0x${'AB'.repeat(2)}`, 'f', 2)).toBe('0xabab');
    expect(() => parseHex('0xabab', 'f', 3)).toThrow();
    expect(parseAddress(USDC.toLowerCase(), 'f')).toBe(USDC);
    expect(() => parseAddress('0xZZ', 'f')).toThrow();
    expect(invalid('x').code).toBe('invalid_x');
  });
});

describe('quote token', () => {
  const secret = new Uint8Array(32).fill(1);
  const claims: QuoteClaims = {
    chainId: 1,
    token: USDC,
    owner: OWNER,
    destination: DEST,
    amount: 10n,
    fee: 2n,
    feeTo: FEE_TO,
    expiresAt: 1234,
  };
  const binding = {
    chainId: claims.chainId,
    token: claims.token,
    owner: claims.owner,
    destination: claims.destination,
    amount: claims.amount,
    feeTo: claims.feeTo,
  };
  it('round-trips and binds every field', () => {
    const t = signQuote(secret, claims);
    expect(verifyQuote(secret, t, binding)).toEqual({ fee: 2n, expiresAt: 1234 });
    for (const k of Object.keys(binding) as (keyof typeof binding)[]) {
      const other = k === 'chainId' ? 2 : k === 'amount' ? 11n : OWNER === binding[k] ? DEST : OWNER;
      expect(verifyQuote(secret, t, { ...binding, [k]: other })).toBeNull();
    }
    expect(verifyQuote(new Uint8Array(32).fill(2), t, binding)).toBeNull();
  });
  it('rejects malformed, tampered and unsafe-expiry tokens', () => {
    const t = signQuote(secret, claims);
    expect(verifyQuote(secret, 'nope', binding)).toBeNull();
    expect(verifyQuote(secret, t.replace('.1234.', '.1235.'), binding)).toBeNull();
    expect(verifyQuote(secret, t.replace('.2.', '.1.'), binding)).toBeNull();
    expect(verifyQuote(secret, `v1.${'9'.repeat(12)}.2.${'0'.repeat(64)}`, binding)).toBeNull();
    const huge = signQuote(secret, { ...claims, expiresAt: 10 ** 12 });
    expect(verifyQuote(secret, huge, binding)).toBeNull(); // 13 digits: outside the token pattern
  });
  it('rotates quote keys while accepting tokens signed by the previous key', () => {
    const oldSecret = new Uint8Array(32).fill(3);
    const nextSecret = new Uint8Array(32).fill(4);
    const oldToken = signQuote(oldSecret, claims);
    const rotation = makeKeyring(nextSecret, oldSecret);
    expect(signQuote(rotation.primary, claims)).not.toBe(oldToken);
    expect(verifyQuote(rotation, oldToken, binding)).toEqual({ fee: 2n, expiresAt: 1234 });
    expect(verifyQuote(makeKeyring(nextSecret), oldToken, binding)).toBeNull();
    expect(() => makeKeyring(nextSecret, nextSecret)).toThrow(/must differ/);
  });
});

describe('limiter primitives', () => {
  it('LruMap evicts the least recently used entry and validates its bound', () => {
    expect(() => new LruMap<string, number>(0)).toThrow();
    const m = new LruMap<string, number>(2);
    m.set('a', 1);
    m.set('b', 2);
    expect(m.get('a')).toBe(1);
    m.set('c', 3);
    expect(m.get('b')).toBeUndefined();
    expect(m.get('a')).toBe(1);
    expect(m.size).toBe(2);
    m.clear();
    expect(m.size).toBe(0);
  });
  it('LruMap.peek reads without promoting recency and LruMap.delete deletes keys', () => {
    const m = new LruMap<string, number>(2);
    m.set('a', 1);
    m.set('b', 2);
    expect(m.peek('a')).toBe(1);
    m.set('c', 3); // 'a' stays least recently used so 'a' is evicted, not 'b'
    expect(m.peek('a')).toBeUndefined();
    expect(m.peek('b')).toBe(2);
    expect(m.delete('b')).toBe(true);
    expect(m.delete('b')).toBe(false);
    expect(m.peek('b')).toBeUndefined();
    expect(m.size).toBe(1);
  });
  it('KeyHasher is keyed, never echoes input, and rotates', () => {
    let t = 0;
    const h = new KeyHasher(1000, () => t);
    const a = h.hash('203.0.113.9');
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toContain('203.0.113.9');
    expect(h.hash('203.0.113.8')).not.toBe(a);
    expect(new KeyHasher(1000, () => t).hash('203.0.113.9')).not.toBe(a);
    expect(h.hash('203.0.113.9')).toBe(a);
    expect(h.epoch).toBe(0);
    t = 1000;
    expect(h.epoch).toBe(1);
    expect(h.hash('203.0.113.9')).not.toBe(a);
    const cleared = vi.fn();
    h.onRotate(cleared);
    t = 2000;
    expect(h.epoch).toBe(2);
    expect(cleared).toHaveBeenCalledTimes(1);
  });
  it('RateLimiter bounds memory, refills, and resets on rotation', () => {
    let t = 0;
    const hasher = new KeyHasher(10_000, () => t);
    const rl = new RateLimiter({ perMinute: 60, burst: 2, maxKeys: 3 }, hasher, () => t);
    expect(rl.take('a').ok).toBe(true);
    expect(rl.take('a').ok).toBe(true);
    const denied = rl.take('a');
    expect(denied.ok).toBe(false);
    expect(denied.retryAfterSeconds).toBe(1);
    t += 1000;
    expect(rl.take('a').ok).toBe(true);
    for (const k of ['b', 'c', 'd', 'e']) rl.take(k);
    // flood-proof: the key flood cannot evict (and thereby refill) the drained bucket of 'a'
    expect(rl.take('a').ok).toBe(false);
    expect(rl.take('e').overflow).toBe(true);
    t = 10_000; // salt rotation drops all state
    expect(rl.take('a').ok && rl.take('a').ok).toBe(true);
  });
  it('RateLimiter hashes a shared abuse group alongside distinct client buckets', () => {
    const t = 0;
    const hasher = new KeyHasher(10_000, () => t);
    const rl = new RateLimiter({ perMinute: 60, burst: 2, maxKeys: 8 }, hasher, () => t);
    expect(rl.take('client-one', 'network-group').ok).toBe(true);
    expect(rl.take('client-one', 'network-group').ok).toBe(true);
    expect(rl.take('client-two', 'network-group').ok).toBe(true);
    expect(rl.take('client-two', 'network-group').ok).toBe(true);
    expect(rl.take('client-three', 'network-group').ok).toBe(false);
  });
});

describe('ChainLane and NonceManager', () => {
  it('validates its bound and serializes jobs', async () => {
    expect(() => new ChainLane(0)).toThrow();
    const lane = new ChainLane(3);
    const order: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const a = lane.submit(() => {
      order.push('a-start');
      return Promise.resolve({ value: 'A', settled: gate.then(() => void order.push('a-settled')) });
    });
    const b = lane.submit(() => {
      order.push('b-start');
      return Promise.resolve({ value: 'B', settled: Promise.resolve() });
    });
    expect(await a).toBe('A');
    expect(lane.pending).toBe(2);
    release();
    expect(await b).toBe('B');
    await lane.drain();
    expect(order).toEqual(['a-start', 'a-settled', 'b-start']);
    expect(lane.pending).toBe(0);
  });
  it('propagates job failures, keeps the lane alive, and wraps non-errors', async () => {
    const lane = new ChainLane(2);
    await expect(lane.submit(() => Promise.reject(new Error('x')))).rejects.toThrow('x');
    await expect(lane.submit(() => Promise.reject(new Error('str')))).rejects.toThrow('str');
    expect(await lane.submit(() => Promise.resolve({ value: 1, settled: Promise.resolve() }))).toBe(1);
  });
  it('rejects when full or closed', async () => {
    const lane = new ChainLane(1);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const first = lane.submit(() => Promise.resolve({ value: 1, settled: gate }));
    await expect(
      lane.submit(() => Promise.resolve({ value: 2, settled: Promise.resolve() })),
    ).rejects.toMatchObject({ code: 'queue_full' });
    release();
    await first;
    lane.close();
    await expect(
      lane.submit(() => Promise.resolve({ value: 3, settled: Promise.resolve() })),
    ).rejects.toMatchObject({ code: 'shutting_down' });
  });
  it('NonceManager hands out sequential nonces and re-syncs on invalidate', async () => {
    const fetchPending = vi.fn(() => Promise.resolve(5));
    const n = new NonceManager(fetchPending);
    expect(await n.acquire()).toBe(5);
    expect(await n.acquire()).toBe(6);
    expect(fetchPending).toHaveBeenCalledTimes(1);
    n.invalidate();
    expect(await n.acquire()).toBe(5);
    expect(fetchPending).toHaveBeenCalledTimes(2);
  });
});

describe('DailyBudget', () => {
  it('reserves, releases, resets daily', () => {
    let t = 0;
    const b = new DailyBudget(100n, () => t);
    expect(b.reserve(60n)).toBe(true);
    expect(b.reserve(41n)).toBe(false);
    b.release(10n);
    expect(b.used).toBe(50n);
    b.release(1000n);
    expect(b.used).toBe(0n);
    expect(b.reserve(100n)).toBe(true);
    expect(b.secondsToReset()).toBe(86_400);
    t = 86_400_000;
    expect(b.used).toBe(0n);
    expect(b.reserve(100n)).toBe(true);
  });

  it('does not let a prior-day settlement release the new day reserve', () => {
    let t = 0;
    const b = new DailyBudget(100n, () => t);
    expect(b.reserve(80n)).toBe(true);
    const yesterday = b.currentDay;

    t = 86_400_000;
    expect(b.reserve(80n)).toBe(true);
    b.release(80n, yesterday);

    expect(b.used).toBe(80n);
    expect(b.remaining).toBe(20n);
    expect(b.reserve(21n)).toBe(false);
  });
  it('charges an excess settled after UTC midnight to the new day (money leaves the hot key at inclusion)', () => {
    let t = 86_400_000 * 10 - 60_000; // 23:59 UTC on day D
    const b = new DailyBudget(100_000n, () => t);
    const dayD = b.currentDay;
    expect(b.reserve(1000n)).toBe(true);
    t += 120_000; // 00:01 on day D+1
    b.release(0n, dayD);
    b.charge(9000n);
    expect(b.currentDay).toBe(dayD + 1);
    expect(b.used).toBe(9000n);
  });

  it('charge takes only the amount: the day it lands on is the day it settles (guarded end to end by extrafee.service.test)', () => {
    expect(DailyBudget.prototype.charge.length).toBe(1);
  });

  it('saturates at the largest wei the state journal can store instead of growing without bound', () => {
    const b = new DailyBudget(100n, () => 0);
    b.charge(2n ** 256n);
    b.charge(2n ** 256n);
    expect(b.used).toBe(2n ** 256n - 1n);
    expect(b.used.toString().length).toBeLessThanOrEqual(78);
  });

  it('a wall clock stepped back across midnight keeps today\'s spending (no budget reset)', () => {
    let t = 86_400_000 * 10 + 1000;
    const b = new DailyBudget(100n, () => t);
    expect(b.reserve(90n)).toBe(true);
    t -= 2000; // NTP step back into the previous UTC day
    expect(b.used).toBe(90n);
    expect(b.reserve(20n)).toBe(false);
    t += 86_400_000 + 2000;
    expect(b.used).toBe(0n);
  });

  it('review A3/B5: a far-future saved day keeps its spending on today and resets at the next real midnight', () => {
    let t = 86_400_000 * 10;
    const restored = new DailyBudget(100n, () => t, { day: 375, spentWei: 70n }); // a year ahead
    expect(restored.snapshot()).toEqual({ day: 10, spentWei: 70n });
    expect(restored.secondsToReset()).toBeLessThanOrEqual(86_400);
    t += 86_400_000;
    expect(restored.used).toBe(0n);
  });

  it('re-review M2: wall-clock steps or flapping grant no fresh budget while real time has not passed midnight', () => {
    let wall = 86_400_000 * 10 + 3_600_000;
    let mono = 0;
    const b = new DailyBudget(10n, () => wall, undefined, () => mono);
    for (let flap = 0; flap < 5; flap += 1) {
      expect(b.reserve(10n)).toBe(flap === 0); // only the first full budget is ever granted
      wall += 2 * 86_400_000; // step two days ahead
      mono += 1000;
      expect(b.used).toBe(10n);
      wall -= 2 * 86_400_000; // corrected
      mono += 1000;
    }
    expect(b.currentDay).toBe(10);
    // Real time passes midnight on both clocks: the next day starts as usual.
    wall += 86_400_000;
    mono += 86_400_000;
    expect(b.used).toBe(0n);
    expect(b.currentDay).toBe(11);
  });

  it('a wall clock stepped forward is followed only once the monotonic clock catches up; slow slew re-anchors', () => {
    let wall = 86_400_000 * 10 + 1000;
    let mono = 5_000;
    const b = new DailyBudget(10n, () => wall, undefined, () => mono);
    expect(b.reserve(10n)).toBe(true);
    wall += 3 * 86_400_000; // a three-day step forward (e.g. VM resume with a wrong RTC)
    expect(b.used).toBe(10n);
    mono += 86_400_000; // one real day: one reset, to the monotonic-derived day
    expect(b.used).toBe(0n);
    expect(b.currentDay).toBe(11);
    // Drift within the slew tolerance re-anchors the clocks.
    const b2 = new DailyBudget(10n, () => wall, undefined, () => mono);
    wall += 300_000;
    expect(b2.used).toBe(0n);
  });

  it('restores a snapshot from today or a later day, and ignores one from an earlier day', () => {
    const t = 86_400_000 * 10;
    expect(new DailyBudget(100n, () => t, { day: 10, spentWei: 70n }).snapshot()).toEqual({ day: 10, spentWei: 70n });
    const ahead = new DailyBudget(100n, () => t, { day: 11, spentWei: 70n }); // clock behind the last run
    expect(ahead.remaining).toBe(30n);
    expect(ahead.currentDay).toBe(11);
    expect(new DailyBudget(100n, () => t, { day: 9, spentWei: 70n }).snapshot()).toEqual({ day: 10, spentWei: 0n });
  });

  it('reserveDay captures the reservation day atomically in a single clock roll', () => {
    const DAY_MS = 86_400_000;
    let wall = DAY_MS * 10 - 1;
    let mono = DAY_MS * 10 - 1;
    let calls = 0;
    const bTick = new DailyBudget(
      100n,
      () => {
        calls += 1;
        const cur = wall;
        // Call 1 = constructor (day 9); Call 2 = first reserveDay().roll() -> ticks to midnight right after reading wall.
        if (calls === 2) {
          wall = DAY_MS * 10;
          mono = DAY_MS * 10;
        }
        return cur;
      },
      undefined,
      () => mono,
    );
    expect(bTick.reserveDay(60n)).toEqual({ ok: true, day: 9 });
    // Now on day 10: prior-day release(day=9) must not alter day 10, while reserveDay(60n) + reserveDay(60n) respects day 10 cap.
    expect(bTick.reserveDay(60n)).toEqual({ ok: true, day: 10 });
    bTick.release(20n, 9);
    expect(bTick.reserveDay(60n)).toEqual({ ok: false, day: 10 });
  });
});

describe('logging', () => {
  it('sanitizes by construction', () => {
    expect(
      sanitizeFields({
        requestId: 'abcdef12-1234',
        route: '/v1/sweep',
        status: 200,
        chainId: 1,
        txHash: `0x${'ab'.repeat(32)}`,
        errorClass: 'nonce_used',
      }),
    ).toEqual({
      requestId: 'abcdef12-1234',
      route: '/v1/sweep',
      status: 200,
      chainId: 1,
      errorClass: 'nonce_used',
    });
    expect(
      sanitizeFields({
        requestId: 'has spaces and 0xdeadbeef',
        route: '/v1/sweep?owner=0x1',
        status: 42,
        chainId: -1,
        txHash: '0x1234',
        errorClass: `0x${'1'.repeat(40)}`,
      }),
    ).toEqual({});
    expect(sanitizeFields({ status: 1.5 })).toEqual({});
  });
  it('ignores smuggled extra fields and bad event names', () => {
    const lines: string[] = [];
    const log = createLogger(
      (l) => lines.push(l),
      () => 0,
    );
    const smuggled = {
      requestId: 'abcdef12',
      owner: '0xSECRET',
      destination: '0xSECRET2',
      signature: 'sig',
    } as unknown as Parameters<typeof log.log>[2];
    log.log('info', 'ok_event', smuggled);
    log.log('warn', 'Bad Event 0xabc');
    log.log('error', 'plain', { errorClass: 'x_y' });
    expect(lines.join('')).not.toContain('SECRET');
    expect(lines.join('')).not.toContain('sig"');
    expect(JSON.parse(lines[0] as string)).toEqual({
      ts: '1970-01-01T00:00:00.000Z',
      level: 'info',
      event: 'ok_event',
      requestId: 'abcdef12',
    });
    expect((JSON.parse(lines[1] as string) as { event: string }).event).toBe('invalid_event');
    nullLogger.log('info', 'x');
  });
  it('default clock works', () => {
    const lines: string[] = [];
    createLogger((l) => lines.push(l)).log('info', 'tick');
    expect((JSON.parse(lines[0] as string) as { ts: string }).ts).toMatch(/^\d{4}-/);
  });
});

describe('policy and pricing', () => {
  it('allow-all policy allows', async () => {
    expect(
      await allowAllPolicy.check({ chainId: 1, token: USDC, owner: OWNER, destination: DEST, amount: 1n }),
    ).toEqual({ allow: true });
  });
  it('parseUsdMicro', () => {
    expect(parseUsdMicro('3000')).toBe(3_000_000_000n);
    expect(parseUsdMicro('0.000001')).toBe(1n);
    expect(parseUsdMicro('1.5')).toBe(1_500_000n);
    for (const bad of ['0', '0.0', '-1', '1.1234567', '', 'abc', '1e3'])
      expect(() => parseUsdMicro(bad)).toThrow();
  });
  it('FixedStablePriceSource converts wei to token units rounding up', async () => {
    const tok: AllowedToken = { address: USDC, symbol: 'USDC', decimals: 6, permit: true, usdStable: true };
    const src = new FixedStablePriceSource(new Map([[1, 3_000_000_000n]]));
    // 1e18 wei * $3000 = 3000 USDC
    expect(await src.nativeToTokenUnits(1, tok, 10n ** 18n)).toBe(3_000_000_000n);
    expect(await src.nativeToTokenUnits(1, tok, 1n)).toBe(1n); // ceil
    expect(await src.nativeToTokenUnits(1, { ...tok, decimals: 18 }, 10n ** 18n)).toBe(3000n * 10n ** 18n);
    await expect(src.nativeToTokenUnits(2, tok, 1n)).rejects.toMatchObject({ code: 'chain_not_supported' });
  });
  it('RpcGasPriceSource reads from the chain client', async () => {
    const f = new FakeChain();
    const src = new RpcGasPriceSource(new Map([[CHAIN_ID, f]]));
    expect(await src.getGasPrice(CHAIN_ID)).toBe(1_000_000_000n);
    await expect(src.getGasPrice(5)).rejects.toMatchObject({ code: 'chain_not_supported' });
  });
});

describe('revert mapping', () => {
  it.each([
    ['NonceAlreadyUsed', 409, 'nonce_used'],
    ['Expired', 422, 'expired'],
    ['InvalidSignature', 422, 'invalid_signature'],
    ['ECDSAInvalidSignatureS', 422, 'invalid_signature'],
    ['PermitValueTooLow', 422, 'permit_value_too_low'],
    ['SafeERC20FailedOperation', 422, 'token_transfer_failed'],
    ['UnexpectedBalanceDelta', 422, 'token_transfer_failed'],
    ['ZeroAddress', 422, 'invalid_order'],
    ['SomethingElse', 422, 'simulation_reverted'],
    [undefined, 422, 'simulation_reverted'],
  ])('%s -> %i %s', (name, status, code) => {
    const e = revertToError(new SimulationRevert(name));
    expect([e.status, e.code]).toEqual([status, code]);
  });
});

describe('Metrics', () => {
  it('renders counters and gauges, bounds series and rejects injectable labels', () => {
    const m = new Metrics();
    m.inc('relayer_x_total', { route: '/v1/sweep', status: 200 });
    m.inc('relayer_x_total', { route: '/v1/sweep', status: 200 });
    m.inc('relayer_x_total', { route: 'evil"\n} 1\n#', status: 1 });
    m.inc('Bad Name');
    m.inc('relayer_plain_total');
    m.gauge('relayer_g', 'help', () => [
      { labels: { chain_id: '1' }, value: 2 },
      { labels: {}, value: Number.NaN },
    ]);
    const text = m.render();
    expect(text).toContain('relayer_x_total{route="/v1/sweep",status="200"} 2');
    expect(text).toContain('route="invalid"');
    expect(text).toContain('relayer_plain_total 1');
    expect(text).toContain('relayer_g{chain_id="1"} 2');
    expect(text).toContain('relayer_g 0');
    expect(text).not.toContain('evil');
    expect(text).not.toContain('Bad Name');
    for (let i = 0; i < 600; i++) m.inc('relayer_many_total', { n: i });
    expect(text.split('\n').length).toBeLessThan(40);
    expect(
      m
        .render()
        .split('\n')
        .filter((l) => l.startsWith('relayer_many_total')).length,
    ).toBeLessThanOrEqual(512);
  });
});

describe('webhook alerts', () => {
  it('rejects private webhook destinations and mixed public/private DNS answers', () => {
    for (const ip of [
      '127.0.0.1',
      '10.0.0.1',
      '169.254.1.1',
      '::1',
      'fc00::1',
      '::ffff:192.168.1.2',
      '::ffff:7f00:0001',
      '0:0:0:0:0:ffff:c0a8:0102',
      '::ffff:a9fe:a9fe',
    ]) {
      expect(isPublicIp(ip)).toBe(false);
    }
    expect(isPublicIp('8.8.8.8')).toBe(true);
    expect(() => validateWebhookUrl('http://hooks.example/path')).toThrow(/https/);
    expect(() => validateWebhookUrl('https://127.0.0.1/hook')).toThrow(/private/);
    expect(() => validateWebhookUrl('https://[::ffff:7f00:1]/hook')).toThrow(/private/);
    expect(() => validateWebhookUrl('https://hooks.internal/hook')).toThrow(/public DNS/);
    expect(() => validateWebhookUrl('https://duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion/hook', ['duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion'])).toThrow(/onion/);
    expect(() => validateWebhookUrl('https://hooks.example/hook', ['other.example'])).toThrow(/allowlisted/);

    const lookup = publicOnlyLookup((_host, _options, cb) =>
      cb(null, [
        { address: '8.8.8.8', family: 4 },
        { address: '10.0.0.1', family: 4 },
      ]),
    );
    lookup('hooks.example', { all: true }, (err) => expect(err?.code).toBe('ENOTPUBLIC'));
  });

  it('posts a request-data-free payload, de-duplicates, and survives delivery failure', async () => {
    let t = 0;
    const sent: { url: string; body: string; headers: Record<string, string> }[] = [];
    const logs: string[] = [];
    let fail: 'none' | 'throw' | 'status' = 'none';
    const fetchImpl = ((url: string, init: { body: string; headers: Record<string, string> }) => {
      sent.push({ url, body: init.body, headers: init.headers });
      if (fail === 'throw') return Promise.reject(new Error('net'));
      return Promise.resolve({ ok: fail === 'none' });
    }) as unknown as typeof fetch;
    const sink = createWebhookAlerts({
      url: 'https://hooks.example/x',
      allowedHosts: ['hooks.example'],
      secret: 's'.repeat(40),
      now: () => t,
      fetchImpl,
      logger: createLogger((l) => logs.push(l)),
      minIntervalMs: 1000,
    });
    sink.send({ kind: 'breaker_open', chainId: 5 });
    sink.send({ kind: 'breaker_open', chainId: 5 });
    sink.send({ kind: 'low_balance' });
    expect(sent).toHaveLength(2);
    expect(JSON.parse(sent[0]?.body ?? '{}')).toEqual({
      event: 'breaker_open',
      chainId: 5,
      value: null,
      threshold: null,
      ts: expect.any(Number) as number,
    });
    expect(JSON.parse(sent[1]?.body ?? '{}')).toEqual({
      event: 'low_balance',
      chainId: null,
      value: null,
      threshold: null,
      ts: expect.any(Number) as number,
    });
    const signature = sent[0] === undefined ? '' : createHmac('sha256', 's'.repeat(40)).update(sent[0].body).digest('hex');
    expect(sent[0]?.headers['X-GP-Signature']).toBe(`sha256=${signature}`);
    t = 1000;
    fail = 'throw';
    sink.send({ kind: 'breaker_open', chainId: 5 });
    t = 3000;
    fail = 'status';
    sink.send({ kind: 'breaker_open', chainId: 5 });
    await new Promise((r) => setTimeout(r, 10));
    expect(logs.join('\n')).toContain('"errorClass":"network"');
    expect(logs.join('\n')).toContain('"errorClass":"http_status"');
    expect(logs.join('\n')).not.toContain('s'.repeat(40));
    nullAlerts.send({ kind: 'mined_revert' });
  });

  it('deduplicates each event and chain for 15 minutes by default', () => {
    let t = 0;
    const sent: string[] = [];
    const sink = createWebhookAlerts({
      url: 'https://hooks.example/x', allowedHosts: ['hooks.example'], secret: 's'.repeat(40), now: () => t,
      fetchImpl: ((url: string) => { sent.push(url); return Promise.resolve({ ok: true }); }) as unknown as typeof fetch,
    });
    sink.send({ kind: 'breaker_open', chainId: 1 });
    sink.send({ kind: 'breaker_open', chainId: 1 });
    sink.send({ kind: 'breaker_open', chainId: 2 });
    t = 899_999;
    sink.send({ kind: 'breaker_open', chainId: 1 });
    t = 900_000;
    sink.send({ kind: 'breaker_open', chainId: 1 });
    expect(sent).toHaveLength(3);
  });
});
