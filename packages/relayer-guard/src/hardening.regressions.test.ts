import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChallengeService,
  GuardedBreaker,
  GuardError,
  LossBudget,
  MemoryAttemptLimiter,
  MemoryReplayStore,
  OVERFLOW_KEY,
  TokenBucketLimiter,
  TrustedProxies,
  bucketKey,
  cidrContains,
  classifyRelayOutcome,
  createChallengeService,
  groupKey,
  groupOfBucketKey,
  parseCidr,
  parseIp,
  resolveClientIp,
  type AcquireOptions,
  type BucketPrefixes,
  type Cidr,
  type ChallengeOptions,
  type GuardedBreakerOptions,
  type LossBudgetOptions,
  type LossSource,
  type MemoryStoreOptions,
  type Outcome,
  type ParsedIp,
  type RelayResultClass,
  type ResolveInput,
  type TokenBucketOptions,
  type VerifyInput,
} from './index.js';
import { ConfigError, loadOptionalSecret, loadSecret, type Env, type SecretSource } from './secrets.js';

const as = <T>(v: unknown): T => v as T;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempFile(name: string, content: string, mode = 0o600): string {
  const dir = mkdtempSync(join(tmpdir(), 'gp-guard-hardening-'));
  dirs.push(dir);
  const p = join(dir, name);
  writeFileSync(p, content);
  chmodSync(p, mode);
  return p;
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeDetachedUint8Array(bytes: readonly number[]): Uint8Array {
  const ab = new ArrayBuffer(bytes.length);
  new Uint8Array(ab).set(bytes);
  const view = new Uint8Array(ab);
  (ab as ArrayBuffer & { transfer(): ArrayBuffer }).transfer();
  return view;
}

const VALID_KEY = '11'.repeat(32);
const HOT_SOURCE: SecretSource = {
  fileVar: 'RELAYER_KEY_FILE',
  valueVar: 'RELAYER_KEY',
  minBytes: 32,
  maxBytes: 32,
};

describe('secrets.ts hardening regressions', () => {
  it('rejects null, non-object, array, typed-array, and revoked-Proxy env/src with ConfigError', () => {
    const badObjects: unknown[] = [
      null,
      undefined,
      'str',
      123,
      true,
      [],
      new Uint8Array(4),
      makeRevokedProxy({ RELAYER_KEY: VALID_KEY }),
    ];
    for (const badEnv of badObjects) {
      expect(() => loadSecret(as<Env>(badEnv), HOT_SOURCE)).toThrow(ConfigError);
      expect(() => loadOptionalSecret(as<Env>(badEnv), HOT_SOURCE)).toThrow(ConfigError);
    }

    const badSources: unknown[] = [
      null,
      undefined,
      'src',
      42,
      [],
      new Uint8Array(4),
      makeRevokedProxy(HOT_SOURCE),
    ];
    for (const badSrc of badSources) {
      expect(() => loadSecret({ RELAYER_KEY: VALID_KEY }, as<SecretSource>(badSrc))).toThrow(ConfigError);
      expect(() => loadOptionalSecret({}, as<SecretSource>(badSrc))).toThrow(ConfigError);
    }
  });

  it('validates SecretSource fileVar, valueVar, minBytes, and maxBytes strictly', () => {
    const badSources: unknown[] = [
      { ...HOT_SOURCE, fileVar: '' },
      { ...HOT_SOURCE, fileVar: '   ' },
      { ...HOT_SOURCE, fileVar: 'A\0B' },
      { ...HOT_SOURCE, fileVar: 123 },
      { ...HOT_SOURCE, fileVar: '__proto__' },
      { ...HOT_SOURCE, fileVar: 'x'.repeat(129) },
      { ...HOT_SOURCE, valueVar: '' },
      { ...HOT_SOURCE, valueVar: '   ' },
      { ...HOT_SOURCE, valueVar: 'A\0B' },
      { ...HOT_SOURCE, valueVar: null },
      { ...HOT_SOURCE, valueVar: 'constructor' },
      { ...HOT_SOURCE, minBytes: Number.NaN, maxBytes: Number.NaN },
      { ...HOT_SOURCE, minBytes: -1, maxBytes: 32 },
      { ...HOT_SOURCE, minBytes: 1.5, maxBytes: 32 },
      { ...HOT_SOURCE, minBytes: 64, maxBytes: 32 },
      { ...HOT_SOURCE, minBytes: 32, maxBytes: Number.NaN },
      { ...HOT_SOURCE, minBytes: 32, maxBytes: Number.POSITIVE_INFINITY },
      { ...HOT_SOURCE, minBytes: 32, maxBytes: 4097 },
      { ...HOT_SOURCE, minBytes: '32', maxBytes: '32' },
    ];
    for (const badSrc of badSources) {
      expect(() => loadSecret({ RELAYER_KEY: VALID_KEY }, as<SecretSource>(badSrc))).toThrow(ConfigError);
      expect(() => loadOptionalSecret({}, as<SecretSource>(badSrc))).toThrow(ConfigError);
    }

    // minBytes: 0 is valid, though empty secret string still fails format check
    const flexSrc: SecretSource = { fileVar: 'K_FILE', valueVar: 'K_VAL', minBytes: 0, maxBytes: 32 };
    expect(loadSecret({ K_VAL: 'ab' }, flexSrc)).toEqual(Uint8Array.of(0xab));
    expect(() => loadSecret({ K_VAL: '0x' }, flexSrc)).toThrow(ConfigError);
  });

  it('rejects throwing getters and non-string env entries with ConfigError', () => {
    const throwingSrc = as<SecretSource>({
      get fileVar(): string {
        throw new Error('getter boom');
      },
      valueVar: 'RELAYER_KEY',
      minBytes: 32,
      maxBytes: 32,
    });
    expect(() => loadSecret({ RELAYER_KEY: VALID_KEY }, throwingSrc)).toThrow(ConfigError);

    const throwingEnv = as<Env>({
      get RELAYER_KEY(): string {
        throw new Error('env boom');
      },
    });
    expect(() => loadSecret(throwingEnv, HOT_SOURCE)).toThrow(ConfigError);
    expect(() => loadOptionalSecret(throwingEnv, HOT_SOURCE)).toThrow(ConfigError);

    expect(() => loadSecret(as<Env>({ RELAYER_KEY: 123 }), HOT_SOURCE)).toThrow(ConfigError);
    expect(() => loadSecret(as<Env>({ RELAYER_KEY: null }), HOT_SOURCE)).toThrow(ConfigError);
    expect(() => loadSecret(as<Env>({ RELAYER_KEY_FILE: 123 }), HOT_SOURCE)).toThrow(ConfigError);
    expect(() => loadSecret(as<Env>({ RELAYER_KEY: VALID_KEY, NODE_ENV: 123 }), HOT_SOURCE)).toThrow(ConfigError);
    expect(() =>
      loadSecret(as<Env>({ RELAYER_KEY: VALID_KEY, NODE_ENV: 'production', ALLOW_SECRET_ENV: 1 }), HOT_SOURCE),
    ).toThrow(ConfigError);
  });

  it('snapshots env and src fields ONCE in loadOptionalSecret and loadSecret (no double-read TOCTOU)', () => {
    let fileReads = 0;
    let valueReads = 0;
    let srcFileVarReads = 0;
    let srcValueVarReads = 0;
    let srcMinReads = 0;
    let srcMaxReads = 0;

    const env = as<Env>({
      get RELAYER_KEY_FILE(): string | undefined {
        fileReads++;
        return undefined;
      },
      get RELAYER_KEY(): string | undefined {
        valueReads++;
        return valueReads === 1 ? VALID_KEY : undefined;
      },
    });
    const src = as<SecretSource>({
      get fileVar(): string {
        srcFileVarReads++;
        return 'RELAYER_KEY_FILE';
      },
      get valueVar(): string {
        srcValueVarReads++;
        return 'RELAYER_KEY';
      },
      get minBytes(): number {
        srcMinReads++;
        return 32;
      },
      get maxBytes(): number {
        srcMaxReads++;
        return 32;
      },
    });

    const out = loadOptionalSecret(env, src);
    expect(out).toHaveLength(32);
    expect(fileReads).toBe(1);
    expect(valueReads).toBe(1);
    expect(srcFileVarReads).toBe(1);
    expect(srcValueVarReads).toBe(1);
    expect(srcMinReads).toBe(1);
    expect(srcMaxReads).toBe(1);
  });

  it('rejects NUL byte in file path before fs access and bounds hex length before regex scan without leaking secret', () => {
    const secretPath = '/tmp/secret\0leaked-marker';
    let caughtPathErr: unknown;
    try {
      loadSecret({ RELAYER_KEY_FILE: secretPath }, HOT_SOURCE);
    } catch (e) {
      caughtPathErr = e;
    }
    expect(caughtPathErr).toBeInstanceOf(ConfigError);
    expect((caughtPathErr as Error).message).not.toContain('leaked-marker');

    const cases = [
      'a'.repeat(1_000_000),
      '11'.repeat(100_000),
      `${' '.repeat(10_000)}${VALID_KEY}`,
      `${VALID_KEY}00`,
      'abc',
      '0x',
    ];
    for (const bad of cases) {
      const regexSpy = vi.spyOn(RegExp.prototype, 'test');
      let err: unknown;
      let regexCalls: number;
      try {
        loadSecret({ RELAYER_KEY: bad }, HOT_SOURCE);
      } catch (e) {
        err = e;
      } finally {
        regexCalls = regexSpy.mock.calls.length;
        regexSpy.mockRestore();
      }
      expect(err).toBeInstanceOf(ConfigError);
      expect(regexCalls).toBe(0);
      expect((err as Error).message).not.toContain(bad.slice(0, 32));
    }

    const validFile = makeTempFile('valid-hex', `  0x${VALID_KEY}\n`, 0o600);
    expect(loadSecret({ RELAYER_KEY_FILE: validFile }, HOT_SOURCE)).toHaveLength(32);
  });

  it('ignores polluted Object.prototype entries for env vars, NODE_ENV, ALLOW_SECRET_ENV, and SecretSource', () => {
    const pollutedKeys = ['ALLOW_SECRET_ENV', 'NODE_ENV', 'RELAYER_KEY', 'RELAYER_KEY_FILE', 'fileVar', 'valueVar'] as const;
    Object.defineProperty(Object.prototype, 'ALLOW_SECRET_ENV', { value: '1', configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'NODE_ENV', { value: 'development', configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'RELAYER_KEY', { value: VALID_KEY, configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'RELAYER_KEY_FILE', { value: '/tmp/nonexistent', configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'fileVar', { value: 'RELAYER_KEY_FILE', configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'valueVar', { value: 'RELAYER_KEY', configurable: true, writable: true });
    try {
      // Production env without own ALLOW_SECRET_ENV=1 must still refuse inline secret
      expect(() => loadSecret({ RELAYER_KEY: VALID_KEY, NODE_ENV: 'production' }, HOT_SOURCE)).toThrow(ConfigError);
      // Empty env must not inherit polluted RELAYER_KEY / RELAYER_KEY_FILE
      expect(() => loadSecret({}, HOT_SOURCE)).toThrow(ConfigError);
      expect(loadOptionalSecret({}, HOT_SOURCE)).toBeUndefined();
      // SecretSource missing own fileVar/valueVar must be rejected
      expect(() => loadSecret({ RELAYER_KEY: VALID_KEY }, as<SecretSource>({ minBytes: 32, maxBytes: 32 }))).toThrow(ConfigError);
    } finally {
      for (const k of pollutedKeys) {
        Reflect.deleteProperty(Object.prototype, k);
      }
    }
  });
});

describe('ip.ts hardening regressions', () => {
  it('parseIp returns null on non-string and revoked-Proxy inputs without throwing TypeError', () => {
    for (const bad of [null, undefined, 123, {}, [], new Uint8Array(4), makeRevokedProxy({ length: 7 })]) {
      expect(parseIp(as<string>(bad))).toBeNull();
    }
  });

  it('parseCidr throws GuardError(INVALID_ADDRESS) on non-string, revoked-Proxy, or oversized input', () => {
    for (const bad of [null, undefined, 123, {}, [], makeRevokedProxy({}), '1'.repeat(100_000)]) {
      let caught: unknown;
      try {
        parseCidr(as<string>(bad));
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(GuardError);
      expect((caught as GuardError).code).toBe('INVALID_ADDRESS');
    }
  });

  it('bucketKey validates ParsedIp and BucketPrefixes with single-read snapshots', () => {
    const validV4 = parseIp('203.0.113.7') as ParsedIp;
    const validV6 = parseIp('2001:db8:1:2::9') as ParsedIp;
    expect(groupKey(validV4)).toBe('4:203.0.113.0/24');
    expect(groupKey(validV6)).toBe('6:2001:db8:1:0:0:0:0:0/48');

    const badIps: unknown[] = [
      null,
      undefined,
      '203.0.113.7',
      [],
      new Uint8Array(4),
      makeRevokedProxy(validV4),
      { family: 5, bytes: new Uint8Array(4) },
      { family: 4, bytes: [203, 0, 113, 7] },
      { family: 4, bytes: new Uint8Array(16) },
      { family: 6, bytes: new Uint8Array(4) },
      { family: 4, bytes: makeDetachedUint8Array([203, 0, 113, 7]) },
      { family: 4, bytes: new Proxy(new Uint8Array([203, 0, 113, 7]), {}) },
      {
        get family(): 4 {
          throw new Error('family boom');
        },
        bytes: new Uint8Array(4),
      },
    ];
    for (const badIp of badIps) {
      expect(() => bucketKey(as<ParsedIp>(badIp))).toThrow(GuardError);
    }

    let familyReads = 0;
    let bytesReads = 0;
    const toctouIp = as<ParsedIp>({
      get family(): 4 {
        familyReads++;
        if (familyReads > 1) throw new Error('family double-read');
        return 4;
      },
      get bytes(): Uint8Array {
        bytesReads++;
        if (bytesReads > 1) throw new Error('bytes double-read');
        return Uint8Array.from([203, 0, 113, 7]);
      },
    });
    expect(bucketKey(toctouIp)).toBe('4:203.0.113.7/32');
    expect(familyReads).toBe(1);
    expect(bytesReads).toBe(1);

    const badPrefixes: unknown[] = [
      null,
      '32',
      [],
      new Uint8Array(1),
      makeRevokedProxy({ v4: 24 }),
      { v4: null },
      { v4: Number.NaN },
      { v6: '64' },
      {
        get v4(): number {
          throw new Error('v4 boom');
        },
      },
    ];
    for (const badPfx of badPrefixes) {
      expect(() => bucketKey(validV4, as<BucketPrefixes>(badPfx))).toThrow(GuardError);
    }

    let v4Reads = 0;
    let v6Reads = 0;
    const toctouPrefixes: BucketPrefixes = {
      get v4(): number {
        v4Reads++;
        return v4Reads === 1 ? 24 : 0;
      },
      get v6(): number {
        v6Reads++;
        return v6Reads === 1 ? 48 : 0;
      },
    };
    expect(bucketKey(validV4, toctouPrefixes)).toBe('4:203.0.113.0/24');
    expect(v4Reads).toBe(1);
    expect(v6Reads).toBe(1);
  });

  it('cidrContains validates block and ip safely in a single read without throwing TypeError', () => {
    const validBlock = parseCidr('10.0.0.0/8');
    const validIp = parseIp('10.1.2.3') as ParsedIp;

    for (const bad of [
      null,
      undefined,
      '10.0.0.0/8',
      [],
      makeRevokedProxy(validBlock),
      { family: 4, bytes: new Uint8Array([10, 0, 0, 0]), prefix: Number.NaN },
      { family: 4, bytes: new Uint8Array([10, 0, 0, 0]), prefix: 33 },
      { family: 4, bytes: new Uint8Array([10, 0, 0, 0]), prefix: -1 },
      { family: 4, bytes: new Uint8Array([10, 0, 0, 0]), prefix: 1.5 },
      { family: 4, bytes: [10, 0, 0, 0], prefix: 8 },
      { family: 4, bytes: makeDetachedUint8Array([10, 0, 0, 0]), prefix: 8 },
    ]) {
      expect(cidrContains(as<Cidr>(bad), validIp)).toBe(false);
    }

    for (const badIp of [
      null,
      undefined,
      [],
      makeRevokedProxy(validIp),
      { family: 4, bytes: new Uint8Array(16) },
      { family: 4, bytes: makeDetachedUint8Array([10, 1, 2, 3]) },
    ]) {
      expect(cidrContains(validBlock, as<ParsedIp>(badIp))).toBe(false);
    }

    let blockReads = 0;
    const toctouBlock = as<Cidr>({
      get family(): 4 {
        blockReads++;
        if (blockReads > 1) throw new Error('double read');
        return 4;
      },
      bytes: Uint8Array.from([10, 0, 0, 0]),
      prefix: 8,
    });
    expect(cidrContains(toctouBlock, validIp)).toBe(true);
    expect(blockReads).toBe(1);
  });

  it('groupOfBucketKey rejects non-strings with GuardError and handles canonical/opaque/huge keys safely', () => {
    for (const bad of [null, undefined, 123, {}, [], makeRevokedProxy({})]) {
      expect(() => groupOfBucketKey(as<string>(bad))).toThrow(GuardError);
    }
    expect(groupOfBucketKey('4:203.0.113.7/32')).toBe('4:203.0.113.0/24');
    expect(groupOfBucketKey('4:203.0.113.7')).toBe('4:203.0.113.0/24');
    expect(groupOfBucketKey('6:2001:db8:1:2:aaaa::1/64')).toBe('6:2001:db8:1:0:0:0:0:0/48');
    expect(groupOfBucketKey('opaque-bucket-id')).toBe('opaque-bucket-id');

    const huge = 'a'.repeat(200_000);
    const sliceSpy = vi.spyOn(String.prototype, 'slice');
    try {
      expect(groupOfBucketKey(huge)).toBe(huge);
      expect(sliceSpy).not.toHaveBeenCalled();
    } finally {
      sliceSpy.mockRestore();
    }
  });

  it('rejects SharedArrayBuffer-backed Uint8Array in bucketKey/cidrContains and ignores Object.prototype.v4/v6', () => {
    const sabV4 = new Uint8Array(new SharedArrayBuffer(4));
    sabV4.set([203, 0, 113, 7]);
    const sabV6 = new Uint8Array(new SharedArrayBuffer(16));
    sabV6.set([0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
    const block = parseCidr('203.0.113.0/24');
    const validIp = parseIp('203.0.113.7') as ParsedIp;

    expect(() => bucketKey(as<ParsedIp>({ family: 4, bytes: sabV4 }))).toThrow(GuardError);
    expect(() => bucketKey(as<ParsedIp>({ family: 6, bytes: sabV6 }))).toThrow(GuardError);
    expect(cidrContains(block, as<ParsedIp>({ family: 4, bytes: sabV4 }))).toBe(false);
    expect(cidrContains(as<Cidr>({ family: 4, bytes: sabV4, prefix: 24 }), validIp)).toBe(false);

    Object.defineProperty(Object.prototype, 'v4', { value: 16, configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'v6', { value: 32, configurable: true, writable: true });
    try {
      expect(bucketKey(validIp, {})).toBe('4:203.0.113.7/32');
      expect(bucketKey(parseIp('2001:db8:1:2::9') as ParsedIp, {})).toBe('6:2001:db8:1:2:0:0:0:0/64');
    } finally {
      Reflect.deleteProperty(Object.prototype, 'v4');
      Reflect.deleteProperty(Object.prototype, 'v6');
    }
  });
});

describe('client.ts hardening regressions', () => {
  it('TrustedProxies rejects non-array, sparse, non-string, throwing, and revoked-Proxy cidrs', () => {
    const sparse = new Array<string>(2);
    sparse[1] = '127.0.0.1';
    const badCidrs: unknown[] = [
      null,
      undefined,
      '127.0.0.1',
      { 0: '127.0.0.1', length: 1 },
      makeRevokedProxy(['127.0.0.1']),
      sparse,
      [123],
      [null],
      Object.defineProperty([], 0, {
        enumerable: true,
        get() {
          throw new Error('element boom');
        },
      }),
    ];
    for (const bad of badCidrs) {
      expect(() => new TrustedProxies(as<readonly string[]>(bad))).toThrow(GuardError);
    }

    const tp = new TrustedProxies(['127.0.0.1', '10.0.0.0/8', '::1']);
    let ipReads = 0;
    const singleReadIp = as<ParsedIp>({
      get family(): 4 {
        ipReads++;
        return 4;
      },
      bytes: Uint8Array.from([10, 0, 0, 1]),
    });
    expect(tp.has(singleReadIp)).toBe(true);
    expect(ipReads).toBe(1);
    expect(tp.has(as<ParsedIp>(null))).toBe(false);
  });

  it('resolveClientIp guards input, snapshots fields once, validates trusted safely, and avoids split DoS', () => {
    const trusted = new TrustedProxies(['127.0.0.1', '10.0.0.0/8']);

    for (const badInput of [null, undefined, 'x', 1, [], new Uint8Array(1), makeRevokedProxy({ peer: '127.0.0.1', trusted })]) {
      expect(() => resolveClientIp(as<ResolveInput>(badInput))).toThrow(GuardError);
    }

    // Invalid trusted / maxEntries / throwing getters fail with GuardError even if peer is undefined
    const badTrusted: unknown[] = [
      null,
      undefined,
      { has: () => true },
      Object.create(TrustedProxies.prototype),
      makeRevokedProxy(trusted),
    ];
    for (const t of badTrusted) {
      expect(() => resolveClientIp(as<ResolveInput>({ peer: undefined, forwardedFor: '1.1.1.1', trusted: t }))).toThrow(
        GuardError,
      );
    }
    for (const maxEntries of [null, Number.NaN, 0, 257, 1.5, '16']) {
      expect(() =>
        resolveClientIp(as<ResolveInput>({ peer: undefined, forwardedFor: undefined, trusted, maxEntries })),
      ).toThrow(GuardError);
    }
    expect(() =>
      resolveClientIp({
        get peer(): string | undefined {
          throw new Error('peer boom');
        },
        forwardedFor: undefined,
        trusted,
      }),
    ).toThrow(GuardError);

    // Single-read snapshot of input.trusted (and peer/forwardedFor/maxEntries)
    let trustedReads = 0;
    const toctouInput: ResolveInput = {
      peer: '127.0.0.1',
      forwardedFor: '10.0.0.1, 198.51.100.9',
      get trusted(): TrustedProxies {
        trustedReads++;
        if (trustedReads > 1) throw new Error('trusted read more than once');
        return trusted;
      },
    };
    const resolved = resolveClientIp(toctouInput);
    expect(resolved?.source).toBe('forwarded');
    expect(Array.from(resolved?.ip.bytes ?? [])).toEqual([198, 51, 100, 9]);
    expect(trustedReads).toBe(1);

    // Bad peer -> null
    expect(resolveClientIp(as<ResolveInput>({ peer: null, forwardedFor: '1.1.1.1', trusted }))).toBeNull();
    expect(resolveClientIp(as<ResolveInput>({ peer: 123, forwardedFor: '1.1.1.1', trusted }))).toBeNull();

    // Malformed forwardedFor types/arrays -> null without crashing v.split
    const sparseFff = new Array<string>(2);
    sparseFff[1] = '198.51.100.9';
    const oversizedArr = new Array<string>(5000).fill('10.0.0.1');
    for (const badFff of [
      null,
      123,
      {},
      makeRevokedProxy(['198.51.100.9']),
      [123],
      [123, '198.51.100.9'],
      ['198.51.100.9', null],
      sparseFff,
      oversizedArr,
      Object.defineProperty([], 0, {
        enumerable: true,
        get() {
          throw new Error('arr boom');
        },
      }),
      'a'.repeat(500_000),
      ','.repeat(200_000),
      ' '.repeat(200_000),
    ]) {
      expect(resolveClientIp(as<ResolveInput>({ peer: '127.0.0.1', forwardedFor: badFff, trusted }))).toBeNull();
    }

    // Huge chain with spoofed left entries resolves right-to-left without calling String.prototype.split
    const hugeChain = `${'9.9.9.9,'.repeat(100_000)}198.51.100.9`;
    const splitSpy = vi.spyOn(String.prototype, 'split');
    try {
      const r = resolveClientIp({ peer: '127.0.0.1', forwardedFor: hugeChain, trusted });
      expect(r?.source).toBe('forwarded');
      expect(Array.from(r?.ip.bytes ?? [])).toEqual([198, 51, 100, 9]);
      expect(splitSpy).not.toHaveBeenCalledWith(',');
    } finally {
      splitSpy.mockRestore();
    }
  });

  it('TrustedProxies rejects Proxy arrays with invalid length and resolveClientIp ignores Object.prototype pollution', () => {
    for (const badLen of [-1, 1.5, Number.NaN, 4097, Number.POSITIVE_INFINITY]) {
      const badProxy = new Proxy(['127.0.0.1'], {
        get(target, prop, receiver): unknown {
          if (prop === 'length') return badLen;
          return Reflect.get(target, prop, receiver) as unknown;
        },
      });
      let caught: unknown;
      try {
        new TrustedProxies(badProxy);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(GuardError);
      expect((caught as GuardError).code).toBe('INVALID_CONFIG');
    }

    const trusted = new TrustedProxies(['127.0.0.1', '10.0.0.0/8']);
    Object.defineProperty(Object.prototype, 'maxEntries', { value: 1, configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'forwardedFor', {
      value: '198.51.100.77',
      configurable: true,
      writable: true,
    });
    try {
      // Missing own forwardedFor falls back to socket, not polluted '198.51.100.77'
      const noHeader = resolveClientIp(as<ResolveInput>({ peer: '127.0.0.1', trusted }));
      expect(noHeader?.source).toBe('socket');
      expect(Array.from(noHeader?.ip.bytes ?? [])).toEqual([127, 0, 0, 1]);

      // Missing own maxEntries uses default 16 (not polluted 1), so 2-hop chain reaches 198.51.100.9
      const twoHop = resolveClientIp({
        peer: '127.0.0.1',
        forwardedFor: '198.51.100.9, 10.0.0.1',
        trusted,
      });
      expect(twoHop?.source).toBe('forwarded');
      expect(Array.from(twoHop?.ip.bytes ?? [])).toEqual([198, 51, 100, 9]);
    } finally {
      Reflect.deleteProperty(Object.prototype, 'maxEntries');
      Reflect.deleteProperty(Object.prototype, 'forwardedFor');
    }
  });
});

describe('breaker.ts hardening regressions', () => {
  const validOpts: GuardedBreakerOptions = {
    windowSize: 4,
    minSamples: 2,
    failureRatio: 0.5,
    cooldownMs: 1000,
    probeTimeoutMs: 500,
    maxNeutralProbes: 2,
  };

  it('rejects null, non-object, array, revoked Proxy, throwing getters, and bad clocks with GuardError', () => {
    for (const bad of [null, undefined, 'x', 1, [], new Uint8Array(1), makeRevokedProxy(validOpts)]) {
      expect(() => new GuardedBreaker(as<GuardedBreakerOptions>(bad))).toThrow(GuardError);
    }
    expect(() => new GuardedBreaker(validOpts, as<() => number>(null))).toThrow(GuardError);
    expect(() =>
      new GuardedBreaker({
        ...validOpts,
        get windowSize(): number {
          throw new Error('opts boom');
        },
      }),
    ).toThrow(GuardError);
    expect(() => new GuardedBreaker(as<GuardedBreakerOptions>({ ...validOpts, minSamples: null }))).toThrow(GuardError);
    expect(() => new GuardedBreaker({ ...validOpts, failureRatio: Number.NaN })).toThrow(GuardError);
  });

  it('snapshots GuardedBreaker options once in constructor (immune to post-construction mutation/getters)', () => {
    let reads = 0;
    const mutable = {
      get windowSize(): number {
        reads++;
        return reads === 1 ? 4 : 1000;
      },
      get minSamples(): number {
        return 2;
      },
      get failureRatio(): number {
        return 0.5;
      },
      get cooldownMs(): number {
        return 1000;
      },
      get probeTimeoutMs(): number {
        return 500;
      },
      get maxNeutralProbes(): number {
        return 1;
      },
    };
    const clock = { t: 0 };
    const b = new GuardedBreaker(mutable, () => clock.t);
    expect(reads).toBe(1);

    Object.defineProperty(mutable, 'failureRatio', { get: () => Number.NaN });
    Object.defineProperty(mutable, 'cooldownMs', { get: () => 0 });
    Object.defineProperty(mutable, 'probeTimeoutMs', { get: () => 1 });
    Object.defineProperty(mutable, 'maxNeutralProbes', { get: () => 999 });

    b.tryAcquire()?.settle('failure');
    b.tryAcquire()?.settle('failure');
    expect(b.state).toBe('open');
    expect(b.health()).toBe('unhealthy');
    expect(b.retryAfterMs()).toBe(1000);
    clock.t += 1000;
    const p1 = b.tryAcquire();
    expect(p1?.probe).toBe(true);
    p1?.settle('neutral');
    // maxNeutralProbes was snapshotted as 1, so unvalidated caller is blocked now
    expect(b.tryAcquire()).toBeNull();
    expect(reads).toBe(1);
  });

  it('tryAcquire validates AcquireOptions and snapshots validated once across all breaker states', () => {
    const clock = { t: 0 };
    const b = new GuardedBreaker(validOpts, () => clock.t);

    for (const bad of [null, 'x', 1, [], makeRevokedProxy({ validated: true }), { validated: 'true' }]) {
      expect(() => b.tryAcquire(as<AcquireOptions>(bad))).toThrow(GuardError);
    }
    expect(() =>
      b.tryAcquire({
        get validated(): boolean {
          throw new Error('acquire boom');
        },
      }),
    ).toThrow(GuardError);

    b.trip();
    clock.t += 1000;
    let validatedReads = 0;
    const onceValidated: AcquireOptions = {
      get validated(): boolean {
        validatedReads++;
        return validatedReads === 1;
      },
    };
    const p = b.tryAcquire(onceValidated);
    expect(p?.probe).toBe(true);
    expect(validatedReads).toBe(1);
    p?.settle('success');

    // Broken NaN clock & invalid settle outcome / unknown relay class fail closed
    const badClock = { t: 0 };
    const nanClockBreaker = new GuardedBreaker(validOpts, () => badClock.t);
    nanClockBreaker.trip();
    badClock.t = 1000;
    expect(nanClockBreaker.tryAcquire()?.probe).toBe(true);
    badClock.t = Number.NaN;
    expect(() => nanClockBreaker.state).toThrow(GuardError);
    expect(() => nanClockBreaker.retryAfterMs()).toThrow(GuardError);
    expect(() => nanClockBreaker.trip()).toThrow(GuardError);
    expect(() => b.tryAcquire()?.settle(as<Outcome>('bogus'))).toThrow(GuardError);
    expect(() => classifyRelayOutcome(as<RelayResultClass>('__proto__'))).toThrow(GuardError);
    expect(() => classifyRelayOutcome(as<RelayResultClass>('toString'))).toThrow(GuardError);
  });

  it('ignores polluted Object.prototype.validated and maxNeutralProbes', () => {
    Object.defineProperty(Object.prototype, 'validated', { value: true, configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'maxNeutralProbes', { value: 99, configurable: true, writable: true });
    try {
      const clock = { t: 0 };
      const b = new GuardedBreaker(
        { windowSize: 2, minSamples: 1, failureRatio: 1, cooldownMs: 1000, probeTimeoutMs: 500 },
        () => clock.t,
      );
      b.trip();
      clock.t += 1000;
      // Default maxNeutralProbes is 5 (not polluted 99)
      for (let i = 0; i < 5; i++) {
        const p = b.tryAcquire();
        expect(p?.probe).toBe(true);
        p?.settle('neutral');
      }
      // After 5 neutral probes, unvalidated caller ({} or omitted) must NOT inherit Object.prototype.validated=true
      expect(b.tryAcquire()).toBeNull();
      expect(b.tryAcquire({})).toBeNull();
      // Explicit own { validated: true } is still accepted
      expect(b.tryAcquire({ validated: true })?.probe).toBe(true);
    } finally {
      Reflect.deleteProperty(Object.prototype, 'validated');
      Reflect.deleteProperty(Object.prototype, 'maxNeutralProbes');
    }
  });
});

describe('limiter.ts hardening regressions', () => {
  it('TokenBucketLimiter rejects bad opts, snapshots once, and guards key/cost/abuseGroup/clock', () => {
    const base: TokenBucketOptions = { ratePerSecond: 1, burst: 2, maxKeys: 4 };
    for (const bad of [null, undefined, 'x', 1, [], makeRevokedProxy(base)]) {
      expect(() => new TokenBucketLimiter(as<TokenBucketOptions>(bad))).toThrow(GuardError);
    }
    expect(() => new TokenBucketLimiter(base, as<() => number>(null))).toThrow(GuardError);
    expect(() => new TokenBucketLimiter(as<TokenBucketOptions>({ ...base, groupOf: 'bad' }))).toThrow(GuardError);
    expect(() => new TokenBucketLimiter(base, () => Number.NaN)).toThrow(GuardError);

    let burstReads = 0;
    let rateReads = 0;
    let groupOfCalls = 0;
    const mutableOpts: TokenBucketOptions = {
      get ratePerSecond(): number {
        rateReads++;
        return rateReads === 1 ? 1 : Number.POSITIVE_INFINITY;
      },
      get burst(): number {
        burstReads++;
        return burstReads === 1 ? 2 : 1000;
      },
      maxKeys: 2,
      get groupOf(): (k: string) => string {
        return (k: string) => {
          groupOfCalls++;
          return k;
        };
      },
    };
    const clock = { t: 0 };
    const limiter = new TokenBucketLimiter(mutableOpts, () => clock.t);
    expect(burstReads).toBe(1);
    expect(rateReads).toBe(1);

    Object.defineProperty(mutableOpts, 'groupOf', {
      get() {
        return () => 'poisoned';
      },
    });
    expect(limiter.take('k1').ok).toBe(true);
    expect(limiter.take('k1').ok).toBe(true);
    expect(limiter.take('k1').ok).toBe(false);
    expect(groupOfCalls).toBe(3);

    // Valid special key OVERFLOW_KEY still works
    expect(limiter.take(OVERFLOW_KEY).ok).toBe(true);

    // Invalid keys, costs, and abuseGroups rejected cleanly
    for (const badKey of [null, undefined, 123, '', 'k'.repeat(257)]) {
      expect(() => limiter.take(as<string>(badKey), 1, 'grp')).toThrow(GuardError);
    }
    for (const badGroup of [null, 123, ['a'], { length: 1 }, '', 'g'.repeat(257)]) {
      expect(() => limiter.take('k1', 1, as<string>(badGroup))).toThrow(GuardError);
    }
    expect(() => limiter.take('k1', Number.NaN)).toThrow(GuardError);
    expect(() => limiter.take('k1', as<number>(null))).toThrow(GuardError);

    clock.t = Number.NaN;
    expect(() => limiter.take('k1')).toThrow(GuardError);
  });

  it('LossBudget rejects bad opts/non-bigints, blocks TOCTOU, and snapshots sources on reserveAll', () => {
    const base: LossBudgetOptions = { windowMs: 1000, perKeyLimit: 100n, globalLimit: 200n, maxKeys: 4 };
    for (const bad of [null, undefined, 'x', [], makeRevokedProxy(base)]) {
      expect(() => new LossBudget(as<LossBudgetOptions>(bad))).toThrow(GuardError);
    }
    for (const badBig of [null, 0, 100, '100', Number.NaN, {}]) {
      expect(() => new LossBudget(as<LossBudgetOptions>({ ...base, perKeyLimit: badBig }))).toThrow(GuardError);
      expect(() => new LossBudget(as<LossBudgetOptions>({ ...base, globalLimit: badBig }))).toThrow(GuardError);
      expect(() => new LossBudget(as<LossBudgetOptions>({ ...base, cleanReserve: badBig }))).toThrow(GuardError);
    }

    let limitReads = 0;
    const mutableOpts: LossBudgetOptions = {
      windowMs: 1000,
      get perKeyLimit(): bigint {
        limitReads++;
        return limitReads === 1 ? 50n : 999_999n;
      },
      globalLimit: 100n,
      maxKeys: 4,
    };
    const clock = { t: 0 };
    const budget = new LossBudget(mutableOpts, () => clock.t);
    expect(limitReads).toBe(1);
    expect(budget.charge('a', 50n)).toBe(50n);
    expect(budget.allows('a')).toBe(false);

    // Non-bigint / bad key / bad sources throw GuardError (never TypeError: Cannot mix BigInt...)
    expect(() => budget.charge('b', as<bigint>(10))).toThrow(GuardError);
    expect(() => budget.charge('b', as<bigint>(null))).toThrow(GuardError);
    expect(() => budget.allows(as<string>(null))).toThrow(GuardError);
    expect(() => budget.allows('', 'g')).toThrow(GuardError);
    expect(() => budget.allows('a', as<string>(null))).toThrow(GuardError);
    expect(() => budget.allowsAll(as<LossSource[]>(null))).toThrow(GuardError);
    expect(() => budget.allowsAll([])).toThrow(GuardError);
    expect(() => budget.reserveAll([as<LossSource>(null)], 1n)).toThrow(GuardError);
    expect(() => budget.reserveAll([{ key: 'k', kind: as<string>(123) }], 1n)).toThrow(GuardError);

    const r = budget.reserve('b', 10n);
    expect(() => r?.settle(as<bigint>(5))).toThrow(GuardError);

    // Sources array getter mutation cannot change late settlement target
    let lateCalls = 0;
    const srcArr: LossSource[] = [
      {
        get key(): string {
          lateCalls++;
          return lateCalls === 1 ? 'c' : 'c-mutated';
        },
      },
    ];
    const r2 = budget.reserveAll(srcArr, 10n);
    expect(lateCalls).toBe(1);
    clock.t += 1000;
    expect(r2?.settle(40n)).toBe(true);
    expect(lateCalls).toBe(1);
    expect(budget.charge('c', 10n)).toBe(50n);
    expect(budget.allows('c')).toBe(false);
  });

  it('snapshots windowIndex once per allowsAll, charge, and reserveAll across windowMs boundaries', () => {
    // Clock ticks across windowMs=1000 mid-call if windowIndex() is called more than once
    let calls = 0;
    const tickingBudget = new LossBudget(
      { windowMs: 1000, perKeyLimit: 100n, globalLimit: 100n, maxKeys: 2 },
      () => {
        calls++;
        return calls === 1 ? 999 : 1000;
      },
    );
    const r = tickingBudget.reserveAll([{ key: 'a' }], 60n);
    expect(r).not.toBeNull();
    expect(calls).toBe(1);
    expect(r?.window).toBe(0);
    // At t=1000 (window 1), releasing must work consistently with r.window or window 0 must not leak into window 1
    // Specifically: if t=999 at entry, everything inside reserveAll used window 0, so window 1 has 0 spent!
    expect(tickingBudget.reserve('b', 100n)).not.toBeNull();

    // Before fix: reserveAll read 999 (r.window=0) then resolve/add read t=1000 (spent put in window 1),
    // leaving 60n leaked in window 1 when reserve('b', 100n) runs at t=1000 or when r.release() runs.
    let phase: 'reserve' | 'window0' | 'window1' = 'reserve';
    let reserveReads = 0;
    const boundaryBudget = new LossBudget(
      { windowMs: 1000, perKeyLimit: 100n, globalLimit: 100n, maxKeys: 2 },
      () => {
        if (phase === 'reserve') {
          reserveReads++;
          return reserveReads === 1 ? 999 : 1000;
        }
        return phase === 'window0' ? 999 : 1000;
      },
    );
    const rBoundary = boundaryBudget.reserveAll([{ key: 'a' }], 60n);
    expect(rBoundary?.window).toBe(0);
    expect(reserveReads).toBe(1);
    phase = 'window1';
    expect(boundaryBudget.reserve('b', 100n)).not.toBeNull();
    phase = 'window0';
    expect(rBoundary?.release()).toBe(true);
    expect(boundaryBudget.reserve('c', 100n)).not.toBeNull();

    // allowsAll snapshots window once too
    let allowsCalls = 0;
    const flipClockBudget = new LossBudget(
      { windowMs: 1000, perKeyLimit: 100n, globalLimit: 100n, maxKeys: 2 },
      () => {
        allowsCalls++;
        return allowsCalls <= 1 ? 500 : 1500;
      },
    );
    flipClockBudget.charge('x', 100n);
    allowsCalls = 0;
    expect(flipClockBudget.allowsAll([{ key: 'x' }])).toBe(false);
    expect(allowsCalls).toBe(1);

    // settle and release snapshot window once even if clock ticks across boundary mid-call
    let settleReads = 0;
    const settleBudget = new LossBudget(
      { windowMs: 1000, perKeyLimit: 100n, globalLimit: 100n, maxKeys: 2 },
      () => {
        settleReads++;
        return settleReads <= 2 ? 999 : 1000;
      },
    );
    const rSettle = settleBudget.reserve('s', 60n);
    expect(rSettle?.window).toBe(0);
    // settleReads === 1 here; call 2 returns 999 (window 0), call 3 would return 1000 (window 1)
    expect(rSettle?.settle(10n)).toBe(true);
    expect(settleReads).toBe(2);
    // Back in window 0, only 10n was settled (so 90n remains)
    settleReads = 0;
    expect(settleBudget.reserve('s2', 90n)).not.toBeNull();

    // charge snapshots window once
    let chargeCalls = 0;
    const chargeBudget = new LossBudget(
      { windowMs: 1000, perKeyLimit: 100n, globalLimit: 100n, maxKeys: 2 },
      () => {
        chargeCalls++;
        return chargeCalls === 1 ? 999 : 1000;
      },
    );
    expect(chargeBudget.charge('k', 25n)).toBe(25n);
    expect(chargeCalls).toBe(1);
  });

  it('resolve and allowsAll remain read-only and atomic on MAX_LOSS_KINDS failure (no partial keys/groups/overflow leak)', () => {
    const b1 = new LossBudget(
      { windowMs: 1000, perKeyLimit: 100n, globalLimit: 1000n, maxKeys: 1 },
      () => 0,
    );
    // Read-only allowsAll probes must never consume overflow kind slots (even past MAX_LOSS_KINDS).
    for (let i = 0; i < 12; i++) {
      expect(b1.allowsAll([{ key: `probe${i}`, kind: `p${i}` }])).toBe(true);
    }
    // Occupy the single keys slot with 'slot0', then register 7 distinct overflow kinds via reserveAll (0n).
    expect(b1.reserve('slot0', 1n)).not.toBeNull();
    for (let i = 0; i < 7; i++) {
      expect(
        b1.reserveAll([{ key: `ov${i}`, kind: i === 0 ? '' : `k${i}` }], 0n),
      ).not.toBeNull();
    }
    // Source 0 uses new kind k7 (8th); source 1 exceeds MAX_LOSS_KINDS with k8 (9th).
    expect(() =>
      b1.reserveAll(
        [
          { key: 'src1', kind: 'k7' },
          { key: 'src2', kind: 'k8' },
        ],
        10n,
      ),
    ).toThrow(GuardError);
    // k7 must NOT have been leaked into overflowKeys/overflowGroups, so an 8th kind still fits.
    expect(b1.reserveAll([{ key: 'valid8', kind: 'k_valid_8th' }], 1n)).not.toBeNull();
    // With 8 overflow kinds live, read-only allowsAll still enforces MAX_LOSS_KINDS on a 9th kind.
    expect(() => b1.allowsAll([{ key: 'ov9', kind: 'k_9th' }])).toThrow(GuardError);

    // Non-overflowing reserveAll with 2 slots left must not consume overflow slots either.
    const b2 = new LossBudget(
      { windowMs: 1000, perKeyLimit: 100n, globalLimit: 1000n, maxKeys: 2 },
      () => 0,
    );
    expect(b2.allowsAll([{ key: 'a', kind: 'k7' }, { key: 'b', kind: 'k8' }])).toBe(true);
    expect(b2.reserveAll([{ key: 'a', kind: 'k_valid_8th' }], 1n)).not.toBeNull();
  });

  it('readSources reads sources.length once and rejects invalid Proxy array lengths cleanly', () => {
    const b = new LossBudget({ windowMs: 1000, perKeyLimit: 100n, globalLimit: 1000n, maxKeys: 4 }, () => 0);
    let lenReads = 0;
    const expandingProxy = new Proxy([{ key: 'a' }, { key: 'b' }] as LossSource[], {
      get(target, prop, receiver): unknown {
        if (prop === 'length') {
          lenReads++;
          return lenReads <= 2 ? 1 : 2;
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    expect(b.reserveAll(expandingProxy, 10n)).not.toBeNull();
    expect(lenReads).toBe(1);
    expect(b.charge('b', 100n)).toBe(100n); // 'b' was NOT touched by expandingProxy

    for (const badLen of [-1, 1.5, Number.NaN, 257, Number.POSITIVE_INFINITY]) {
      const badProxy = new Proxy([{ key: 'a' }] as LossSource[], {
        get(target, prop, receiver): unknown {
          if (prop === 'length') return badLen;
          return Reflect.get(target, prop, receiver) as unknown;
        },
      });
      expect(() => b.reserveAll(badProxy, 10n)).toThrow(GuardError);
      expect(() => b.allowsAll(badProxy)).toThrow(GuardError);
    }
  });

  it('ignores polluted Object.prototype options on TokenBucketLimiter and LossBudget', () => {
    const polluted = [
      'overflowBurst',
      'maxPerGroup',
      'maxOverflowGroups',
      'groupOf',
      'cleanReserve',
      'group',
      'kind',
    ] as const;
    Object.defineProperty(Object.prototype, 'overflowBurst', { value: 100, configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'maxPerGroup', { value: 100, configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'maxOverflowGroups', { value: 100, configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'groupOf', {
      value: () => 'polluted-group-fn',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'cleanReserve', { value: 50n, configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'group', { value: 'polluted-group', configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'kind', { value: 'polluted-kind', configurable: true, writable: true });
    try {
      const tb = new TokenBucketLimiter({ ratePerSecond: 1, burst: 1, maxKeys: 1 }, () => 0);
      expect(tb.take('4:198.51.100.1/32').ok).toBe(true);
      // Overflow bucket must default to burst=1 (not polluted 100) and maxOverflowGroups=0
      expect(tb.take('4:198.51.100.2/32')).toEqual({ ok: true, retryAfterMs: 0, overflow: true });
      expect(tb.take('4:198.51.100.3/32').ok).toBe(false);

      const lb = new LossBudget({ windowMs: 1000, perKeyLimit: 200n, globalLimit: 100n, maxKeys: 4 }, () => 0);
      expect(lb.charge('dirty', 50n)).toBe(50n);
      // cleanReserve defaults to 0n (not polluted 50n), so dirty key can still reserve remaining 50n up to globalLimit 100n
      const r = lb.reserveAll([{ key: 'dirty' }], 50n);
      expect(r).not.toBeNull();
      r?.release();
      // group defaults to key (not polluted 'polluted-group'), so 'other' has independent group limit
      const lb2 = new LossBudget({ windowMs: 1000, perKeyLimit: 50n, globalLimit: 200n, maxKeys: 4 }, () => 0);
      expect(lb2.reserveAll([{ key: 'k1' }], 50n)).not.toBeNull();
      expect(lb2.reserveAll([{ key: 'k2' }], 50n)).not.toBeNull();
    } finally {
      for (const k of polluted) Reflect.deleteProperty(Object.prototype, k);
    }
  });

  it('enforces perKeyLimit on entries from a prior window and on overflow entries', () => {
    const clock = { t: 0 };
    const b = new LossBudget(
      { windowMs: 1000, perKeyLimit: 50n, globalLimit: 200n, maxKeys: 1 },
      () => clock.t,
    );
    expect(b.reserve('a', 10n)?.settle(0n)).toBe(true);
    // Overflow entry in window 0 (window === -1 initially) must still enforce perKeyLimit=50n
    expect(b.reserve('overflow1', 60n)).toBeNull();
    // Stale entry 'a' from window 0 in window 1 must still enforce perKeyLimit=50n
    clock.t = 1000;
    expect(b.reserve('a', 60n)).toBeNull();
    expect(b.reserve('a', 50n)).not.toBeNull();
  });
});

describe('challenge.ts hardening regressions', () => {
  const SECRET = new Uint8Array(32).fill(7);

  it('ChallengeService constructor snapshots opts and secrets once and rejects malformed options', () => {
    for (const bad of [null, undefined, 'x', [], makeRevokedProxy({ secrets: [SECRET] })]) {
      expect(() => createChallengeService(as<ChallengeOptions>(bad))).toThrow(GuardError);
    }

    let secretsReads = 0;
    const toctouOpts: ChallengeOptions = {
      get secrets(): readonly Uint8Array[] {
        secretsReads++;
        if (secretsReads > 1) return [];
        return [SECRET];
      },
      now: () => 1_000_000,
    };
    const svc = createChallengeService(toctouOpts);
    expect(secretsReads).toBe(1);
    expect(svc.issue('1:0xabc').token.length).toBeGreaterThan(10);

    const sparseSecrets = new Array<Uint8Array>(2);
    sparseSecrets[1] = SECRET;
    expect(() => createChallengeService({ secrets: sparseSecrets })).toThrow(GuardError);
    expect(() => createChallengeService({ secrets: [makeDetachedUint8Array(Array.from(SECRET))] })).toThrow(GuardError);
    expect(() => createChallengeService({ secrets: [new Proxy(SECRET, {})] })).toThrow(GuardError);
    expect(() => createChallengeService({ secrets: [SECRET], now: as<() => number>(123) })).toThrow(GuardError);
    expect(() => createChallengeService({ secrets: [SECRET], randomBytes: as<(n: number) => Uint8Array>(null) })).toThrow(
      GuardError,
    );
    expect(() =>
      createChallengeService({ secrets: [SECRET], replayStore: as<MemoryReplayStore>({}) }),
    ).toThrow(GuardError);
    expect(() =>
      createChallengeService({ secrets: [SECRET], attemptLimiter: as<MemoryAttemptLimiter>(null) }),
    ).toThrow(GuardError);

    // Faulty randomBytes returning null throws GuardError (not TypeError)
    const badRandSvc = new ChallengeService({
      secrets: [SECRET],
      randomBytes: () => as<Uint8Array>(null),
    });
    expect(() => badRandSvc.issue('1:0xabc')).toThrow(GuardError);
  });

  it('ChallengeService.verify fails closed on null/revoked input, NaN clock, invalid attempt count, and non-boolean replay', async () => {
    let t = 1_000_000;
    const svc = createChallengeService({
      secrets: [SECRET],
      now: () => t,
    });
    const issued = svc.issue('1:0xabc');

    for (const badInput of [null, undefined, 'x', [], makeRevokedProxy({ token: '', answer: '', context: '' })]) {
      expect(await svc.verify(as<VerifyInput>(badInput))).toEqual({ ok: false, reason: 'malformed' });
    }

    // Broken NaN clock must fail closed rather than letting NaN >= expiresAt evaluate false
    t = Number.NaN;
    expect(await svc.verify({ token: issued.token, answer: '1', context: '1:0xabc' })).toEqual({
      ok: false,
      reason: 'malformed',
    });

    // Attempt limiter returning 0 / NaN must fail closed as too_many_attempts
    const weirdAttempts = createChallengeService({
      secrets: [SECRET],
      now: () => 1_000_000,
      attemptLimiter: { increment: () => 0 },
    });
    const c2 = weirdAttempts.issue('1:0xabc');
    expect(await weirdAttempts.verify({ token: c2.token, answer: '1', context: '1:0xabc' })).toEqual({
      ok: false,
      reason: 'too_many_attempts',
    });

    // Replay store returning truthy non-boolean 1 must fail closed as replayed
    const weirdReplay = createChallengeService({
      secrets: [SECRET],
      now: () => 1_000_000,
      replayStore: { markUsed: () => as<boolean>(1) },
    });
    const c3 = weirdReplay.issue('1:0xabc');
    const solveD1 = (q: string): string => {
      const arith = /^What is (\d+) ([+\-*]) (\d+)\?$/u.exec(q);
      if (arith) {
        const a = Number(arith[1]);
        const b = Number(arith[3]);
        return String(arith[2] === '+' ? a + b : arith[2] === '-' ? a - b : a * b);
      }
      const nth = /^Counting from 1, which letter is number (\d+) of the word "(\w+)"\?$/u.exec(q);
      if (nth) return (nth[2] as string)[Number(nth[1]) - 1] as string;
      const seq = /^What number comes next: (\d+), (\d+), (\d+), (\d+), \?$/u.exec(q);
      if (seq) {
        const nums = seq.slice(1, 5).map(Number) as [number, number, number, number];
        return String(nums[3] + (nums[1] - nums[0]));
      }
      throw new Error(`unexpected d1 question: ${q}`);
    };
    expect(await weirdReplay.verify({ token: c3.token, answer: solveD1(c3.question), context: '1:0xabc' })).toEqual({
      ok: false,
      reason: 'replayed',
    });
  });

  it('MemoryReplayStore and MemoryAttemptLimiter reject null/revoked opts, invalid now, bad id, and NaN expiresAt', () => {
    for (const bad of [null, 'x', [], makeRevokedProxy({})]) {
      expect(() => new MemoryReplayStore(as<MemoryStoreOptions>(bad))).toThrow(GuardError);
      expect(() => new MemoryAttemptLimiter(as<MemoryStoreOptions>(bad))).toThrow(GuardError);
    }
    expect(() => new MemoryReplayStore({ now: as<() => number>(123) })).toThrow(GuardError);

    const replay = new MemoryReplayStore({ now: () => 100 });
    expect(() => replay.markUsed('', 200)).toThrow(GuardError);
    expect(() => replay.markUsed('id', Number.NaN)).toThrow(GuardError);

    const limiter = new MemoryAttemptLimiter({ now: () => 100 });
    expect(() => limiter.increment(as<string>(null), 200)).toThrow(GuardError);
    expect(() => limiter.increment('id', Number.POSITIVE_INFINITY)).toThrow(GuardError);
  });

  it('rejects SharedArrayBuffer secrets/nonces cleanly with GuardError and ignores Object.prototype pollution', async () => {
    const sabSecret = new Uint8Array(new SharedArrayBuffer(32)).fill(9);
    let caught: unknown;
    try {
      createChallengeService({ secrets: [sabSecret] });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(GuardError);
    expect((caught as GuardError).code).toBe('INVALID_CONFIG');

    const sabRandSvc = createChallengeService({
      secrets: [SECRET],
      randomBytes: () => new Uint8Array(new SharedArrayBuffer(16)).fill(3),
    });
    expect(() => sabRandSvc.issue('1:0xabc')).toThrow(GuardError);

    const polluted = ['ttlMs', 'difficulty', 'maxAttempts', 'partition', 'maxEntries', 'maxPerPartition'] as const;
    Object.defineProperty(Object.prototype, 'ttlMs', { value: 1, configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'difficulty', { value: 3, configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'maxAttempts', { value: 1, configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'partition', { value: 'polluted-part', configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'maxEntries', { value: 1, configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'maxPerPartition', { value: 1, configurable: true, writable: true });
    try {
      const clock = { t: 1_000_000 };
      const svc = createChallengeService({ secrets: [SECRET], now: () => clock.t });
      const issued = svc.issue('1:0xabc');
      // Default ttlMs is 120_000, not polluted 1ms
      expect(issued.expiresAt).toBe(1_000_000 + 120_000);
      // Default difficulty is 1, not polluted 3; default maxAttempts is 3, not polluted 1
      clock.t += 10;
      expect(await svc.verify({ token: issued.token, answer: 'wrong', context: '1:0xabc' })).toEqual({
        ok: false,
        reason: 'wrong_answer',
      });
      // 2nd wrong attempt still wrong_answer (not too_many_attempts from polluted maxAttempts=1)
      expect(await svc.verify({ token: issued.token, answer: 'wrong', context: '1:0xabc' })).toEqual({
        ok: false,
        reason: 'wrong_answer',
      });
      // Default MemoryReplayStore ignores polluted maxEntries=1 and maxPerPartition=1
      const store = new MemoryReplayStore({ now: () => clock.t });
      expect(store.markUsed('id1', clock.t + 1000)).toBe(true);
      expect(store.markUsed('id2', clock.t + 1000)).toBe(true);
      // verify without own partition must not collide with explicit 'polluted-part' quota
      const replayOnly = new MemoryReplayStore({ maxEntries: 4, maxPerPartition: 1, now: () => clock.t });
      expect(replayOnly.markUsed('explicit', clock.t + 1000, 'polluted-part')).toBe(true);
      const svc2 = createChallengeService({ secrets: [SECRET], now: () => clock.t, replayStore: replayOnly });
      const c2 = svc2.issue('1:0xabc');
      const solveSimple = (q: string): string => {
        const arith = /^What is (\d+) ([+\-*]) (\d+)\?$/u.exec(q);
        if (arith) {
          const a = Number(arith[1]);
          const b = Number(arith[3]);
          return String(arith[2] === '+' ? a + b : arith[2] === '-' ? a - b : a * b);
        }
        const nth = /^Counting from 1, which letter is number (\d+) of the word "(\w+)"\?$/u.exec(q);
        if (nth) return (nth[2] as string)[Number(nth[1]) - 1] as string;
        const seq = /^What number comes next: (\d+), (\d+), (\d+), (\d+), \?$/u.exec(q);
        if (seq) {
          const nums = seq.slice(1, 5).map(Number) as [number, number, number, number];
          return String(nums[3] + (nums[1] - nums[0]));
        }
        throw new Error(`unexpected d1 question: ${q}`);
      };
      expect(await svc2.verify({ token: c2.token, answer: solveSimple(c2.question), context: '1:0xabc' })).toEqual({
        ok: true,
      });
    } finally {
      for (const k of polluted) Reflect.deleteProperty(Object.prototype, k);
    }
  });
});
