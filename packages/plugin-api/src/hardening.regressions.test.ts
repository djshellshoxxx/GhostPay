import { describe, expect, it } from 'vitest';
import { PluginError } from './errors.js';
import { DEFAULTS, FakeNetwork, INVOICE, MemoryStorage, manifest, plugin } from './fixtures.testutil.js';
import { validateManifest } from './manifest.js';
import { isWeaker, tighten } from './privacy.js';
import { PluginRegistry, applyPrivacySelection, type PrivacyEvaluation } from './registry.js';
import { MAX_RESPONSE_BODY, createContext, type NetworkPort } from './sandbox.js';
import { readArray, readInt, readShape, textRe } from './validate.js';

function errCodePath(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    if (e instanceof PluginError) return `${e.code}:${e.path ?? ''}`;
    throw e;
  }
  return undefined;
}

async function asyncErrCodePath(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof PluginError) return `${e.code}:${e.path ?? ''}`;
    throw e;
  }
  return 'ok';
}

function withProtoPolluted<T>(key: string, value: unknown, fn: () => T): T {
  Object.defineProperty(Object.prototype, key, {
    value,
    configurable: true,
    writable: true,
    enumerable: false,
  });
  try {
    return fn();
  } finally {
    Reflect.deleteProperty(Object.prototype, key);
  }
}

async function withProtoPollutedAsync<T>(key: string, value: unknown, fn: () => Promise<T>): Promise<T> {
  Object.defineProperty(Object.prototype, key, {
    value,
    configurable: true,
    writable: true,
    enumerable: false,
  });
  try {
    return await fn();
  } finally {
    Reflect.deleteProperty(Object.prototype, key);
  }
}

describe('validate.ts hardening regressions', () => {
  it('converts Proxy missing descriptor and throwing traps into PluginError instead of TypeError', () => {
    const missingDesc = new Proxy(
      {},
      {
        ownKeys: () => ['id'],
        getOwnPropertyDescriptor: () => undefined,
      },
    );
    expect(errCodePath(() => validateManifest(missingDesc))).toBe('MANIFEST:id');

    const throwingTrap = new Proxy(
      {},
      {
        getPrototypeOf: () => {
          throw new Error('proxy-secret');
        },
      },
    );
    expect(errCodePath(() => validateManifest(throwingTrap))).toBe('MANIFEST:');
    expect(() => readArray(throwingTrap, 4, 'arr')).toThrow(/shape/);
  });

  it('ignores inherited Object.prototype.value on accessor descriptors in readShape and readArray', () => {
    const obj = {};
    Object.defineProperty(obj, 'a', { get: () => 'real', enumerable: true });
    const arr: unknown[] = [];
    Object.defineProperty(arr, 0, { get: () => 'real', enumerable: true });
    let shapeErr: unknown;
    let arrErr: unknown;
    withProtoPolluted('value', 'spoofed', () => {
      try {
        readShape(obj, ['a'], [], 'root');
      } catch (e) {
        shapeErr = e;
      }
      try {
        readArray(arr, 2, 'arr');
      } catch (e) {
        arrErr = e;
      }
    });
    expect(shapeErr).toBeInstanceOf(Error);
    expect((shapeErr as Error).message).toBe('shape');
    expect(arrErr).toBeInstanceOf(Error);
    expect((arrErr as Error).message).toBe('shape');
  });

  it('sanitizes hostile unknown property keys in PluginError path and message', () => {
    const hostileKey = 'secret-\u202e\n-TOKEN-' + 'x'.repeat(200);
    const bad = { ...manifest(), [hostileKey]: 1 };
    let caught: unknown;
    try {
      validateManifest(bad);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(PluginError);
    const pe = caught as PluginError;
    expect(pe.code).toBe('MANIFEST');
    expect(pe.path).toBe('<invalid>');
    expect(pe.message).not.toContain('secret-');
    expect(pe.message).not.toContain('\u202e');
    expect(pe.message.length).toBeLessThan(80);
  });

  it('rejects extra own properties, symbol properties, and non-canonical keys on arrays', () => {
    const withNamedProp = Object.assign(['privacy:delay'], { entry: 'https://evil.example.com/p.js' });
    expect(errCodePath(() => validateManifest(manifest({ capabilities: withNamedProp as never })))).toBe(
      'MANIFEST:capabilities',
    );

    const withSym = Object.assign(['privacy:delay'], { [Symbol('x')]: 1 });
    expect(errCodePath(() => validateManifest(manifest({ capabilities: withSym as never })))).toBe(
      'MANIFEST:capabilities',
    );

    const withNonCanonicalIdx = Object.assign(['privacy:delay'], { '01': 'privacy:relay' });
    expect(
      errCodePath(() => validateManifest(manifest({ capabilities: withNonCanonicalIdx as never }))),
    ).toBe('MANIFEST:capabilities');
  });

  it('canonicalizes -0 to +0 in readInt', () => {
    const n = readInt(-0, 0, 10, 'x');
    expect(Object.is(n, 0)).toBe(true);
  });

  it('rejects Arabic Letter Mark, line/paragraph separators, and lone surrogates in textRe', () => {
    const re = textRe(64);
    expect(re.test('ok\u061cbad')).toBe(false);
    expect(re.test('ok\u2028bad')).toBe(false);
    expect(re.test('ok\u2029bad')).toBe(false);
    expect(re.test('ok\ud800bad')).toBe(false);
    expect(re.test('ok\udfffbad')).toBe(false);
    // Valid surrogate pair (emoji) stays accepted.
    expect(re.test('Privacy 🔒')).toBe(true);
  });
});

describe('manifest.ts hardening regressions', () => {
  it('rejects leading zeros in strict SemVer numeric prerelease identifiers', () => {
    expect(errCodePath(() => validateManifest(manifest({ version: '1.0.0-01' })))).toBe('MANIFEST:version');
    expect(errCodePath(() => validateManifest(manifest({ version: '1.0.0-alpha.01' })))).toBe(
      'MANIFEST:version',
    );
    expect(validateManifest(manifest({ version: '1.0.0-alpha.0' })).version).toBe('1.0.0-alpha.0');
    expect(validateManifest(manifest({ version: '1.0.0-0a' })).version).toBe('1.0.0-0a');
  });
});

describe('privacy.ts hardening regressions', () => {
  it('tighten rejects NaN, Infinity, out-of-range, non-boolean, and ignores Object.prototype pollution', () => {
    expect(errCodePath(() => tighten(DEFAULTS, { minDelaySeconds: Number.NaN }))).toBe(
      'CONFIG:restrictions.minDelaySeconds',
    );
    expect(errCodePath(() => tighten(DEFAULTS, { minDelaySeconds: Number.POSITIVE_INFINITY }))).toBe(
      'CONFIG:restrictions.minDelaySeconds',
    );
    expect(errCodePath(() => tighten(DEFAULTS, { minBatchSize: 0 }))).toBe(
      'CONFIG:restrictions.minBatchSize',
    );
    expect(errCodePath(() => tighten(DEFAULTS, { relayRequired: false as never }))).toBe(
      'CONFIG:restrictions.relayRequired',
    );
    expect(errCodePath(() => tighten({ ...DEFAULTS, delaySeconds: Number.NaN }, {}))).toBe(
      'CONFIG:base.delaySeconds',
    );
    withProtoPolluted('relayRequired', true, () => {
      const base = { delaySeconds: 600, relay: false, batchSize: 8 };
      expect(tighten(base, {}).relay).toBe(false);
    });
  });

  it('isWeaker fails closed on NaN, Infinity, wrong types, invalid baseline, and unknown kind', () => {
    expect(isWeaker('delay', Number.NaN, DEFAULTS)).toBe(true);
    expect(isWeaker('delay', Number.POSITIVE_INFINITY, DEFAULTS)).toBe(true);
    expect(isWeaker('delay', '9999' as never, DEFAULTS)).toBe(true);
    expect(isWeaker('batching', Number.NaN, DEFAULTS)).toBe(true);
    expect(isWeaker('relay', 'false' as never, DEFAULTS)).toBe(true);
    expect(isWeaker('relay', 0, DEFAULTS)).toBe(true);
    expect(isWeaker('delay', 900, { ...DEFAULTS, delaySeconds: Number.NaN })).toBe(true);
    expect(isWeaker('__proto__' as never, 9999, DEFAULTS)).toBe(true);
  });
});

describe('sandbox.ts hardening regressions', () => {
  const clock = () => 1_767_225_600_000;

  it('createContext validates pluginId and clock', () => {
    expect(
      errCodePath(() =>
        createContext('../other', { network: [], storage: true }, { storage: new MemoryStorage() }, clock),
      ),
    ).toBe('CONFIG:pluginId');
    expect(
      errCodePath(() =>
        createContext('org.example.a/b', { network: [], storage: true }, { storage: new MemoryStorage() }, clock),
      ),
    ).toBe('CONFIG:pluginId');
    expect(
      errCodePath(() =>
        createContext('org.example.delay', { network: [], storage: false }, {}, 'nope' as never),
      ),
    ).toBe('CONFIG:clock');
  });

  it('createContext snapshots grants once, rejects non-boolean storage and invalid hosts, ignores Object.prototype', () => {
    let reads = 0;
    const hostileGrants = {};
    Object.defineProperty(hostileGrants, 'network', {
      get: () => {
        reads++;
        return reads === 1 ? ['api.example.com'] : ['evil.example.com'];
      },
      enumerable: true,
    });
    Object.defineProperty(hostileGrants, 'storage', { value: false, enumerable: true });
    expect(
      errCodePath(() =>
        createContext('org.example.delay', hostileGrants as never, { network: new FakeNetwork() }, clock),
      ),
    ).toBe('CONFIG:grants.network');

    expect(
      errCodePath(() =>
        createContext(
          'org.example.delay',
          { network: [], storage: 'false' as never },
          { storage: new MemoryStorage() },
          clock,
        ),
      ),
    ).toBe('CONFIG:grants.storage');

    expect(
      errCodePath(() =>
        createContext(
          'org.example.delay',
          { network: ['*.example.com'], storage: false },
          { network: new FakeNetwork() },
          clock,
        ),
      ),
    ).toBe('CONFIG:grants.network[0]');

    withProtoPolluted('network', new FakeNetwork(), () => {
      const h = createContext('org.example.delay', { network: ['api.example.com'], storage: false }, {}, clock);
      expect(h.context.network).toBeUndefined();
    });
    withProtoPolluted('storage', new MemoryStorage(), () => {
      const h = createContext('org.example.delay', { network: [], storage: true }, {}, clock);
      expect(h.context.storage).toBeUndefined();
    });
  });

  it('createContext binds port methods at creation time and rejects null ports', async () => {
    const store = new MemoryStorage();
    const h = createContext('org.example.delay', { network: [], storage: true }, { storage: store }, clock);
    let swapped = false;
    store.get = () => {
      swapped = true;
      return Promise.resolve('swapped');
    };
    await h.context.storage!.set('k', 'orig');
    expect(await h.context.storage!.get('k')).toBe('orig');
    expect(swapped).toBe(false);

    const net = new FakeNetwork();
    const h2 = createContext(
      'org.example.delay',
      { network: ['api.example.com'], storage: false },
      { network: net },
      clock,
    );
    net.fetch = () => Promise.resolve({ status: 200, body: 'swapped' });
    expect((await h2.context.network!.fetch('https://api.example.com/')).body).toBe('{"ok":true}');

    const hNull = createContext(
      'org.example.delay',
      { network: ['api.example.com'], storage: true },
      { network: null as never, storage: null as never },
      clock,
    );
    expect(hNull.context.network).toBeUndefined();
    expect(hNull.context.storage).toBeUndefined();
    expect(Object.isFrozen(hNull)).toBe(true);
  });

  it('network.fetch guards init shape, method null, Object.prototype, control chars and href expansion', async () => {
    const net = new FakeNetwork();
    const h = createContext(
      'org.example.delay',
      { network: ['api.example.com'], storage: false },
      { network: net },
      clock,
    );
    const fetch = h.context.network!.fetch;

    expect(await asyncErrCodePath(fetch('https://api.example.com/', { method: null as never }))).toBe(
      'PERMISSION:network.method',
    );
    expect(
      await asyncErrCodePath(fetch('https://api.example.com/', { method: 'GET', extra: 1 } as never)),
    ).toBe('PERMISSION:network.init.extra');
    expect(await asyncErrCodePath(fetch('https://api.example.com/', 42 as never))).toBe(
      'PERMISSION:network.init',
    );
    expect(await asyncErrCodePath(fetch('https://api.exa\tmple.com/'))).toBe('PERMISSION:network.url');
    expect(await asyncErrCodePath(fetch('https://api.example.com/' + 'é'.repeat(2000)))).toBe(
      'PERMISSION:network.url',
    );

    await withProtoPollutedAsync('body', 'injected', async () => {
      await expect(fetch('https://api.example.com/', {})).resolves.toEqual({
        status: 200,
        body: '{"ok":true}',
      });
    });
    expect(net.calls[0]).toEqual({ url: 'https://api.example.com/', method: 'GET' });
  });

  it('network.fetch returns a frozen snapshot and rejects accessor, null, and NaN status responses', async () => {
    const plainNet: NetworkPort = { fetch: () => Promise.resolve({ status: 200, body: 'ok' }) };
    const hPlain = createContext(
      'org.example.delay',
      { network: ['api.example.com'], storage: false },
      { network: plainNet },
      clock,
    );
    const out = await hPlain.context.network!.fetch('https://api.example.com/');
    expect(out).toEqual({ status: 200, body: 'ok' });
    expect(Object.isFrozen(out)).toBe(true);

    let reads = 0;
    const flippingNet: NetworkPort = {
      fetch: () => {
        const res = { status: 200 };
        Object.defineProperty(res, 'body', {
          get: () => {
            reads++;
            return reads === 1 ? 'ok' : 'x'.repeat(MAX_RESPONSE_BODY + 50);
          },
          enumerable: true,
        });
        return Promise.resolve(res as { status: number; body: string });
      },
    };
    const h = createContext(
      'org.example.delay',
      { network: ['api.example.com'], storage: false },
      { network: flippingNet },
      clock,
    );
    expect(await asyncErrCodePath(h.context.network!.fetch('https://api.example.com/'))).toBe(
      'LIMIT:network.response',
    );
    expect(reads).toBe(0);

    const nullNet: NetworkPort = { fetch: () => Promise.resolve(null as never) };
    const hNull = createContext(
      'org.example.delay',
      { network: ['api.example.com'], storage: false },
      { network: nullNet },
      clock,
    );
    expect(await asyncErrCodePath(hNull.context.network!.fetch('https://api.example.com/'))).toBe(
      'LIMIT:network.response',
    );

    const badStatusNet: NetworkPort = { fetch: () => Promise.resolve({ status: Number.NaN, body: 'ok' }) };
    const hStatus = createContext(
      'org.example.delay',
      { network: ['api.example.com'], storage: false },
      { network: badStatusNet },
      clock,
    );
    expect(await asyncErrCodePath(hStatus.context.network!.fetch('https://api.example.com/'))).toBe(
      'LIMIT:network.response',
    );
  });
});

describe('registry.ts hardening regressions', () => {
  it('constructor validates options, ignores Object.prototype, rejects null timeout and bad clock/scheduler', async () => {
    expect(errCodePath(() => new PluginRegistry(null as never))).toBe('CONFIG:');
    expect(errCodePath(() => new PluginRegistry({ defaults: DEFAULTS, hookTimeoutMs: null as never }))).toBe(
      'CONFIG:hookTimeoutMs',
    );
    expect(errCodePath(() => new PluginRegistry({ defaults: DEFAULTS, clock: 42 as never }))).toBe(
      'CONFIG:clock',
    );
    expect(errCodePath(() => new PluginRegistry({ defaults: DEFAULTS, scheduler: {} as never }))).toBe(
      'CONFIG:scheduler',
    );
    await withProtoPollutedAsync('storage', new MemoryStorage(), async () => {
      const r = new PluginRegistry({ defaults: DEFAULTS });
      let hasStorage = true;
      r.register(
        plugin(
          {
            id: 'org.example.s',
            permissions: { network: [], storage: true, downgrade: false },
          },
          {
            privacyOptions: (ctx) => {
              hasStorage = ctx.storage !== undefined;
              return undefined;
            },
          },
        ),
        { storage: true },
      );
      await r.evaluateInvoice(INVOICE);
      expect(hasStorage).toBe(false);
    });
  });

  it('register defends grant intersection and opts.required against Object.prototype pollution and getter TOCTOU', () => {
    const r = new PluginRegistry({ defaults: DEFAULTS });
    withProtoPolluted('storage', true, () => {
      withProtoPolluted('downgrade', true, () => {
        withProtoPolluted('network', ['a.example.com'], () => {
          withProtoPolluted('required', true, () => {
            const info = r.register(
              plugin(
                {
                  id: 'org.example.polluted',
                  permissions: { network: ['a.example.com'], storage: true, downgrade: true },
                },
                { privacyOptions: () => undefined },
              ),
            );
            expect(info.granted).toEqual({ network: [], storage: false, downgrade: false });
            expect(info.required).toBe(false);
          });
        });
      });
    });

    let netReads = 0;
    const hostileGrant = {};
    Object.defineProperty(hostileGrant, 'network', {
      get: () => {
        netReads++;
        return netReads === 1 ? [] : ['a.example.com'];
      },
      enumerable: true,
    });
    expect(
      errCodePath(() =>
        r.register(
          plugin(
            {
              id: 'org.example.toctou1',
              permissions: { network: ['a.example.com'], storage: false, downgrade: false },
            },
            { privacyOptions: () => undefined },
          ),
          hostileGrant as never,
        ),
      ),
    ).toBe('REGISTRY:grant.network');

    let reqReads = 0;
    const hostileOpts = {};
    Object.defineProperty(hostileOpts, 'required', {
      get: () => {
        reqReads++;
        return reqReads === 1 ? false : true;
      },
      enumerable: true,
    });
    expect(
      errCodePath(() =>
        r.register(
          plugin({ id: 'org.example.toctou2' }, { privacyOptions: () => undefined }),
          {},
          hostileOpts as never,
        ),
      ),
    ).toBe('REGISTRY:options.required');
  });

  it('register copies hooks into a null-prototype object so Object.prototype hooks cannot execute', async () => {
    const r = new PluginRegistry({ defaults: DEFAULTS });
    r.register(plugin({ id: 'org.example.nohook' }, { privacyOptions: () => undefined }));
    let ran = false;
    await withProtoPollutedAsync(
      'onInvoiceCreate',
      () => {
        ran = true;
        return undefined;
      },
      async () => {
        await r.evaluateInvoice(INVOICE);
      },
    );
    expect(ran).toBe(false);
  });

  it('invoke revokes context even when scheduler.setTimeout throws synchronously', async () => {
    let captured: { now: () => number } | undefined;
    const r = new PluginRegistry({
      defaults: DEFAULTS,
      scheduler: {
        setTimeout: () => {
          throw new Error('scheduler-boom');
        },
        clearTimeout: () => undefined,
      },
    });
    r.register(
      plugin(
        { id: 'org.example.sched' },
        {
          privacyOptions: (ctx) => {
            captured = ctx;
            return undefined;
          },
        },
      ),
    );
    const e = await r.evaluateInvoice(INVOICE);
    expect(e.failures).toEqual([{ pluginId: 'org.example.sched', hook: 'privacyOptions', code: 'THREW' }]);
    // Even though hook didn't start because setTimeout threw, if createContext ran it must not leak.
    expect(captured).toBeUndefined();
  });

  it('applyPrivacySelection blocks getter TOCTOU, NaN/out-of-range values, duplicate keys, __proto__ kind, and malformed selection', async () => {
    const r = new PluginRegistry({ defaults: DEFAULTS });
    r.register(
      plugin(
        {
          id: 'org.example.p',
          capabilities: ['privacy:delay', 'privacy:relay'],
          permissions: { network: [], storage: false, downgrade: true },
        },
        {
          privacyOptions: () => ({
            options: [
              { id: 'slow', kind: 'delay', label: 'Slow', value: 7200 },
              {
                id: 'direct',
                kind: 'relay',
                label: 'Direct',
                value: false,
                downgrade: true,
                downgradeReason: 'Reveals IP',
              },
            ],
          }),
        },
      ),
      { downgrade: true },
    );
    const e: PrivacyEvaluation = await r.evaluateInvoice(INVOICE);

    // Flipping getter on downgrade & value must be rejected.
    let dReads = 0;
    let vReads = 0;
    const getterOpt = {
      key: 'org.example.p/slow',
      pluginId: 'org.example.p',
      id: 'slow',
      kind: 'delay' as const,
      label: 'Slow',
      downgradeReason: undefined,
    };
    Object.defineProperty(getterOpt, 'downgrade', {
      get: () => {
        dReads++;
        return dReads !== 1;
      },
      enumerable: true,
    });
    Object.defineProperty(getterOpt, 'value', {
      get: () => {
        vReads++;
        return vReads === 1 ? 7200 : 0;
      },
      enumerable: true,
    });
    expect(
      errCodePath(() =>
        applyPrivacySelection(
          { ...e, options: [getterOpt as never] },
          { optionKeys: ['org.example.p/slow'], acknowledgedDowngrades: [] },
        ),
      ),
    ).toBe('SELECTION:option.downgrade');

    // NaN value on non-downgrade option must be rejected.
    expect(
      errCodePath(() =>
        applyPrivacySelection(
          {
            ...e,
            options: e.options.map((o) => (o.id === 'slow' ? { ...o, value: Number.NaN } : o)),
          },
          { optionKeys: ['org.example.p/slow'], acknowledgedDowngrades: [] },
        ),
      ),
    ).toBe('SELECTION:kind');

    // __proto__ kind must be rejected.
    expect(
      errCodePath(() =>
        applyPrivacySelection(
          {
            ...e,
            options: e.options.map((o) => (o.id === 'slow' ? { ...o, kind: '__proto__' as never } : o)),
          },
          { optionKeys: ['org.example.p/slow'], acknowledgedDowngrades: [] },
        ),
      ),
    ).toBe('SELECTION:kind');

    // Duplicate option key in tampered evaluation.
    expect(
      errCodePath(() =>
        applyPrivacySelection(
          { ...e, options: [e.options[0]!, e.options[0]!] },
          { optionKeys: ['org.example.p/slow'], acknowledgedDowngrades: [] },
        ),
      ),
    ).toBe('SELECTION:options');

    // Tampered effective weaker than defaults.
    expect(
      errCodePath(() =>
        applyPrivacySelection(
          { ...e, effective: { ...DEFAULTS, delaySeconds: 0 } },
          { optionKeys: [], acknowledgedDowngrades: [] },
        ),
      ),
    ).toBe('SELECTION:effective');

    // Sparse selection array.
    const sparse = ['org.example.p/slow'];
    sparse.length = 2;
    expect(
      errCodePath(() => applyPrivacySelection(e, { optionKeys: sparse, acknowledgedDowngrades: [] })),
    ).toBe('SELECTION:optionKeys[1]');
  });
});

describe('security review follow-up regressions', () => {
  const clock = () => 1_767_225_600_000;

  it('converts revoked Proxy.revocable values in readShape, readArray, and validateManifest into ShapeError/PluginError', () => {
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();
    const revArr = Proxy.revocable([] as unknown[], {});
    revArr.revoke();

    expect(() => readShape(revObj.proxy, [], [], 'root')).toThrow(/shape/);
    expect(() => readShape(revArr.proxy, [], [], 'root')).toThrow(/shape/);
    expect(() => readArray(revArr.proxy, 4, 'arr')).toThrow(/shape/);
    expect(() => readArray(revObj.proxy, 4, 'arr')).toThrow(/shape/);
    expect(errCodePath(() => validateManifest(revObj.proxy))).toBe('MANIFEST:');
    expect(errCodePath(() => validateManifest(revArr.proxy))).toBe('MANIFEST:');
  });

  it('does not trigger unhandled rejection when a timed-out hook rejects later', async () => {
    let rejectLate!: (err: Error) => void;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const r = new PluginRegistry({ defaults: DEFAULTS, hookTimeoutMs: 10 });
      r.register(
        plugin(
          { id: 'org.example.latefail' },
          {
            privacyOptions: () =>
              new Promise<undefined>((_resolve, reject) => {
                rejectLate = reject;
              }),
          },
        ),
      );
      const e = await r.evaluateInvoice(INVOICE);
      expect(e.failures).toEqual([
        { pluginId: 'org.example.latefail', hook: 'privacyOptions', code: 'TIMEOUT' },
      ]);
      rejectLate(new Error('late-boom'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('isWeaker reads each baseline field exactly once to prevent getter TOCTOU', () => {
    let delayReads = 0;
    let relayReads = 0;
    let batchReads = 0;
    const hostileBaseline = {};
    Object.defineProperty(hostileBaseline, 'delaySeconds', {
      get: () => {
        delayReads++;
        return delayReads <= 2 ? 600 : 0;
      },
      enumerable: true,
    });
    Object.defineProperty(hostileBaseline, 'relay', {
      get: () => {
        relayReads++;
        return relayReads === 1 ? true : false;
      },
      enumerable: true,
    });
    Object.defineProperty(hostileBaseline, 'batchSize', {
      get: () => {
        batchReads++;
        return batchReads <= 2 ? 8 : 1;
      },
      enumerable: true,
    });

    expect(isWeaker('delay', 300, hostileBaseline as never)).toBe(true);
    expect(delayReads).toBe(1);
    expect(isWeaker('relay', false, hostileBaseline as never)).toBe(true);
    expect(relayReads).toBe(1);
    expect(isWeaker('batching', 4, hostileBaseline as never)).toBe(true);
    expect(batchReads).toBe(1);
  });

  it('network.fetch rejects accessor and inherited Object.prototype response fields via readOwnData', async () => {
    let reads = 0;
    const accessorNet: NetworkPort = {
      fetch: () => {
        const res = { status: 200 };
        Object.defineProperty(res, 'body', {
          get: () => {
            reads++;
            return 'ok';
          },
          enumerable: true,
        });
        return Promise.resolve(res as { status: number; body: string });
      },
    };
    const h = createContext(
      'org.example.delay',
      { network: ['api.example.com'], storage: false },
      { network: accessorNet },
      clock,
    );
    expect(await asyncErrCodePath(h.context.network!.fetch('https://api.example.com/'))).toBe(
      'LIMIT:network.response',
    );
    expect(reads).toBe(0);

    const emptyResNet: NetworkPort = { fetch: () => Promise.resolve({} as never) };
    const hEmpty = createContext(
      'org.example.delay',
      { network: ['api.example.com'], storage: false },
      { network: emptyResNet },
      clock,
    );
    const emptyCode = await withProtoPollutedAsync('status', 200, () =>
      withProtoPollutedAsync('body', 'spoofed', () =>
        asyncErrCodePath(hEmpty.context.network!.fetch('https://api.example.com/')),
      ),
    );
    expect(emptyCode).toBe('LIMIT:network.response');
  });
});
