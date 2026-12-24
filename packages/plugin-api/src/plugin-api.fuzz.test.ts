import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PluginError } from './errors.js';
import { DEFAULTS, FakeNetwork, INVOICE, MemoryStorage, manifest } from './fixtures.testutil.js';
import { CAPABILITIES, MAX_NETWORK_HOSTS, validateManifest, type Capability } from './manifest.js';
import {
  MAX_BATCH_SIZE,
  MAX_DELAY_SECONDS,
  isWeaker,
  tighten,
  validateSettings,
  type PrivacySettings,
} from './privacy.js';
import {
  PluginRegistry,
  applyPrivacySelection,
  type PluginModule,
  type PrivacyOptionInput,
} from './registry.js';
import {
  MAX_STORAGE_KEYS,
  MAX_STORAGE_VALUE,
  createContext,
} from './sandbox.js';
import { ShapeError, readArray, readInt, readShape, readString, textRe } from './validate.js';

const HOST_POOL = ['a.example.com', 'b.example.com', 'c.example.org', 'd.example.net'] as const;
const VALID_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DNS_HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
function hasForbiddenTextChar(value: string): boolean {
  for (const ch of value) {
    const c = ch.codePointAt(0)!;
    if (
      c <= 0x1f ||
      (c >= 0x7f && c <= 0x9f) ||
      c === 0x061c ||
      (c >= 0x200b && c <= 0x200f) ||
      (c >= 0x2028 && c <= 0x202e) ||
      (c >= 0x2060 && c <= 0x2069) ||
      c === 0xfeff ||
      (c >= 0xd800 && c <= 0xdfff)
    ) {
      return true;
    }
  }
  return false;
}

function hasAsciiControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}
const clock = () => 1_767_225_600_000;

const labelArb = fc.stringMatching(/^[a-z][a-z0-9-]{0,6}$/);
const pluginIdArb = fc
  .array(labelArb, { minLength: 2, maxLength: 4 })
  .map((parts) => parts.join('.'));
const versionArb = fc
  .tuple(
    fc.integer({ min: 0, max: 50 }),
    fc.integer({ min: 0, max: 50 }),
    fc.integer({ min: 0, max: 50 }),
    fc.option(fc.constantFrom('alpha', 'alpha.0', 'rc.1', '0a', '01', 'beta-2', ''), { nil: undefined }),
  )
  .map(([maj, min, pat, pre]) => (pre === undefined ? `${maj}.${min}.${pat}` : `${maj}.${min}.${pat}-${pre}`));
const settingsArb = fc.record<PrivacySettings>({
  delaySeconds: fc.integer({ min: 0, max: MAX_DELAY_SECONDS }),
  relay: fc.boolean(),
  batchSize: fc.integer({ min: 1, max: MAX_BATCH_SIZE }),
});
const restrictionsArb = fc.record(
  {
    minDelaySeconds: fc.integer({ min: 0, max: MAX_DELAY_SECONDS }),
    relayRequired: fc.constant(true as const),
    minBatchSize: fc.integer({ min: 1, max: MAX_BATCH_SIZE }),
  },
  { requiredKeys: [] },
);

const hostileValueArb = fc.oneof(
  fc.anything({ maxDepth: 2 }),
  fc.constantFrom(
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -0,
    -1,
    1.5,
    '__proto__',
    'constructor',
    'toString',
    'hasOwnProperty',
    'evil\u202eexe',
    'alm\u061cbidi',
    'line\u2028sep',
    'lone\ud800surr',
    'null\u0000byte',
    ' leading-space',
    'x'.repeat(200),
  ),
);

describe('plugin-api deterministic fuzz suite (>= 12,000 cases)', () => {
  it('fuzzes validateManifest for canonicalization, immutability, idempotence, and safe errors (2,500 runs)', () => {
    const validishManifestArb = fc.record({
      apiVersion: fc.oneof(fc.constant(1), fc.constant(2), fc.constant(-0), hostileValueArb),
      id: fc.oneof(pluginIdArb, hostileValueArb),
      name: fc.oneof(fc.constantFrom('Privacy Tool', 'Relay 🔒', 'Delay 1h'), fc.string({ maxLength: 80 })),
      version: fc.oneof(versionArb, fc.string({ maxLength: 32 })),
      capabilities: fc.oneof(
        fc.uniqueArray(fc.constantFrom(...CAPABILITIES), { minLength: 1, maxLength: CAPABILITIES.length }),
        fc.array(fc.oneof(fc.constantFrom(...CAPABILITIES), fc.string({ maxLength: 20 })), { maxLength: 6 }),
      ),
      permissions: fc.record({
        network: fc.oneof(
          fc.uniqueArray(fc.constantFrom(...HOST_POOL), { maxLength: MAX_NETWORK_HOSTS }),
          fc.array(fc.oneof(fc.constantFrom(...HOST_POOL), fc.string({ maxLength: 30 })), { maxLength: 10 }),
        ),
        storage: fc.oneof(fc.boolean(), hostileValueArb),
        downgrade: fc.oneof(fc.boolean(), hostileValueArb),
      }),
    });

    fc.assert(
      fc.property(
        fc.oneof(validishManifestArb, hostileValueArb),
        fc.option(fc.string({ maxLength: 90 }), { nil: undefined }),
        (candidate, extraKey) => {
          const input =
            extraKey !== undefined &&
            typeof candidate === 'object' &&
            candidate !== null &&
            !Array.isArray(candidate)
              ? { ...candidate, [extraKey]: 'injected' }
              : candidate;
          try {
            const m = validateManifest(input);
            expect(Object.isFrozen(m)).toBe(true);
            expect(Object.isFrozen(m.capabilities)).toBe(true);
            expect(Object.isFrozen(m.permissions)).toBe(true);
            expect(Object.isFrozen(m.permissions.network)).toBe(true);
            expect(m.apiVersion).toBe(1);
            expect(m.capabilities.length).toBeGreaterThanOrEqual(1);
            expect(m.capabilities.length).toBeLessThanOrEqual(CAPABILITIES.length);
            expect([...m.capabilities].sort()).toEqual(m.capabilities);
            expect(new Set(m.capabilities).size).toBe(m.capabilities.length);
            expect(m.capabilities.every((c) => (CAPABILITIES as readonly string[]).includes(c))).toBe(true);
            expect(m.permissions.network.length).toBeLessThanOrEqual(MAX_NETWORK_HOSTS);
            expect([...m.permissions.network].sort()).toEqual(m.permissions.network);
            expect(new Set(m.permissions.network).size).toBe(m.permissions.network.length);
            expect(m.permissions.network.every((h) => DNS_HOST_RE.test(h))).toBe(true);
            expect(hasForbiddenTextChar(m.name)).toBe(false);
            // Idempotence: re-validating a canonical manifest yields identical output.
            expect(validateManifest(m)).toEqual(m);
            // Snapshot isolation: mutating original input cannot mutate canonical output.
            if (typeof input === 'object' && input !== null && 'name' in input) {
              (input as { name: string }).name = 'MUTATED';
              expect(m.name).not.toBe('MUTATED');
            }
          } catch (e) {
            expect(e).toBeInstanceOf(PluginError);
            const pe = e as PluginError;
            expect(pe.code).toBe('MANIFEST');
            expect(pe.message.startsWith('invalid plugin manifest')).toBe(true);
            expect(pe.message.length).toBeLessThan(160);
            expect(hasForbiddenTextChar(pe.message)).toBe(false);
          }
        },
      ),
      { numRuns: 2500, seed: 0x50410001 },
    );
  });

  it('fuzzes validate.ts helpers for strict shape, array, int, and textRe invariants (2,000 runs)', () => {
    const safeText = textRe(64);
    fc.assert(
      fc.property(hostileValueArb, fc.integer({ min: 0, max: 100 }), (v, max) => {
        try {
          const s = readShape(v, ['a'], ['b'], 'root');
          expect(Object.getPrototypeOf(s)).toBeNull();
          expect(Object.hasOwn(s, 'a')).toBe(true);
          expect(Object.getOwnPropertySymbols(s)).toHaveLength(0);
          for (const k of Object.getOwnPropertyNames(s)) {
            expect(k === 'a' || k === 'b').toBe(true);
          }
        } catch (e) {
          expect(e).toBeInstanceOf(ShapeError);
        }

        try {
          const a = readArray(v, Math.min(max, 16), 'arr');
          expect(Array.isArray(a)).toBe(true);
          expect(a.length).toBeLessThanOrEqual(Math.min(max, 16));
          for (let i = 0; i < a.length; i++) {
            expect(Object.hasOwn(a, i)).toBe(true);
          }
        } catch (e) {
          expect(e).toBeInstanceOf(ShapeError);
        }

        try {
          const n = readInt(v, 0, 100, 'n');
          expect(Number.isSafeInteger(n)).toBe(true);
          expect(n).toBeGreaterThanOrEqual(0);
          expect(n).toBeLessThanOrEqual(100);
          expect(Object.is(n, -0)).toBe(false);
        } catch (e) {
          expect(e).toBeInstanceOf(ShapeError);
          expect(
            typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || v > 100,
          ).toBe(true);
        }

        try {
          const str = readString(v, safeText, 's');
          expect(typeof str).toBe('string');
          expect(str.length).toBeGreaterThanOrEqual(1);
          expect(/^\s/u.test(str)).toBe(false);
          expect(hasForbiddenTextChar(str)).toBe(false);
        } catch (e) {
          expect(e).toBeInstanceOf(ShapeError);
        }
      }),
      { numRuns: 2000, seed: 0x50410002 },
    );
  });

  it('fuzzes privacy.ts algebraic invariants and fail-closed hostile inputs (2,500 runs)', () => {
    fc.assert(
      fc.property(settingsArb, restrictionsArb, restrictionsArb, (base, r1, r2) => {
        const t1 = tighten(base, r1);
        expect(Object.isFrozen(t1)).toBe(true);
        expect(isWeaker('delay', t1.delaySeconds, base)).toBe(false);
        expect(isWeaker('relay', t1.relay, base)).toBe(false);
        expect(isWeaker('batching', t1.batchSize, base)).toBe(false);
        expect(tighten(t1, r1)).toEqual(t1);
        expect(tighten(tighten(base, r1), r2)).toEqual(tighten(tighten(base, r2), r1));
        expect(validateSettings(t1)).toEqual(t1);
      }),
      { numRuns: 1000, seed: 0x50410003 },
    );

    fc.assert(
      fc.property(
        hostileValueArb,
        hostileValueArb,
        fc.oneof(fc.constantFrom('delay', 'relay', 'batching', '__proto__', 'constructor', 'x'), fc.string()),
        (baseOrVal, restr, kind) => {
          try {
            const out = tighten(baseOrVal as PrivacySettings, restr as Record<string, unknown>);
            expect(Object.isFrozen(out)).toBe(true);
            expect(Number.isSafeInteger(out.delaySeconds)).toBe(true);
            expect(typeof out.relay).toBe('boolean');
            expect(Number.isSafeInteger(out.batchSize)).toBe(true);
          } catch (e) {
            expect(e).toBeInstanceOf(PluginError);
            expect((e as PluginError).code).toBe('CONFIG');
          }

          const weaker = isWeaker(kind as never, baseOrVal as never, DEFAULTS);
          expect(typeof weaker).toBe('boolean');
          if (kind !== 'delay' && kind !== 'relay' && kind !== 'batching') {
            expect(weaker).toBe(true);
          } else if (kind === 'relay' && typeof baseOrVal !== 'boolean') {
            expect(weaker).toBe(true);
          } else if (
            (kind === 'delay' || kind === 'batching') &&
            (typeof baseOrVal !== 'number' || !Number.isFinite(baseOrVal))
          ) {
            expect(weaker).toBe(true);
          }
        },
      ),
      { numRuns: 1500, seed: 0x50410003 },
    );
  });

  it('fuzzes sandbox.ts URL allowlist enforcement (1,200 runs)', async () => {
    const allowed = ['api.example.com'] as const;
    const allowedSet = new Set<string>(allowed);
    const urlArb = fc.oneof(
      fc
        .tuple(
          fc.constantFrom('https://', 'http://', 'ftp://', 'javascript:', 'data:'),
          fc.constantFrom('', 'user@', 'user:pass@', ':@'),
          fc.constantFrom(
            'api.example.com',
            'API.EXAMPLE.COM',
            'api.example.com.',
            'sub.api.example.com',
            'api.example.com.evil.com',
            '127.0.0.1',
            '[::1]',
          ),
          fc.constantFrom('', ':443', ':8443', ':80'),
          fc.constantFrom('/', '/v1/rates', '/a\tb', '/a\nb', '/\\@evil.com/', '/' + 'é'.repeat(800)),
        )
        .map(([scheme, auth, host, port, path]) => `${scheme}${auth}${host}${port}${path}`),
      fc.string({ maxLength: 100 }),
    );

    await fc.assert(
      fc.asyncProperty(urlArb, async (rawUrl) => {
        const net = new FakeNetwork();
        const h = createContext('org.example.net', { network: allowed, storage: false }, { network: net }, clock);
        try {
          const res = await h.context.network!.fetch(rawUrl);
          expect(Object.isFrozen(res)).toBe(true);
          expect(net.calls).toHaveLength(1);
          const sent = net.calls[0]!.url;
          const u = new URL(sent);
          expect(u.protocol).toBe('https:');
          expect(u.username).toBe('');
          expect(u.password).toBe('');
          expect(u.port).toBe('');
          expect(u.href.length).toBeLessThanOrEqual(2048);
          expect(allowedSet.has(u.hostname)).toBe(true);
          expect(hasAsciiControl(rawUrl)).toBe(false);
        } catch (e) {
          expect(e).toBeInstanceOf(PluginError);
          expect((e as PluginError).code).toBe('PERMISSION');
          expect(net.calls).toHaveLength(0);
        }
      }),
      { numRuns: 1200, seed: 0x50410004 },
    );
  });

  it('fuzzes sandbox.ts storage/index/quota/namespace/revocation sequences (1,300 runs)', async () => {
    const keyArb = fc.oneof(
      fc.stringMatching(/^[a-z0-9][a-z0-9_-]{0,8}$/),
      fc.constantFrom(
        '../other/x',
        '~index',
        '__proto__',
        'constructor',
        'hasOwnProperty',
        'toString',
        'UP',
        '',
        'a/b',
        'x'.repeat(65),
      ),
    );
    const valArb = fc.oneof(
      fc.string({ maxLength: 32 }),
      fc.constantFrom(
        'v'.repeat(MAX_STORAGE_VALUE + 1),
        new Uint8Array([1, 2, 3]),
        123n,
        { circular: true },
        null,
        undefined,
      ),
    );
    const opArb = fc.oneof(
      fc.record({ op: fc.constant('set' as const), target: fc.constantFrom(0, 1), k: keyArb, v: valArb }),
      fc.record({ op: fc.constant('get' as const), target: fc.constantFrom(0, 1), k: keyArb }),
      fc.record({ op: fc.constant('del' as const), target: fc.constantFrom(0, 1), k: keyArb }),
      fc.record({ op: fc.constant('revoke' as const), target: fc.constantFrom(0, 1) }),
    );

    const idA = 'org.example.alpha';
    const idB = 'org.example.beta';
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 20 }), async (ops) => {
        const store = new MemoryStorage();
        const handles = [
          createContext(idA, { network: [], storage: true }, { storage: store }, clock),
          createContext(idB, { network: [], storage: true }, { storage: store }, clock),
        ];
        const revoked = [false, false];

        const snapshotNs = (id: string): [string, string][] =>
          [...store.data.entries()].filter(([k]) => k.startsWith(`plugin/${id}/`)).sort();

        for (const step of ops) {
          const otherId = step.target === 0 ? idB : idA;
          const otherBefore = snapshotNs(otherId);
          const selfId = step.target === 0 ? idA : idB;
          const selfBefore = snapshotNs(selfId);
          const storage = handles[step.target]!.context.storage!;

          if (step.op === 'revoke') {
            handles[step.target]!.revoke();
            revoked[step.target] = true;
            continue;
          }

          let err: unknown;
          try {
            if (step.op === 'set') await storage.set(step.k, step.v as string);
            else if (step.op === 'get') await storage.get(step.k);
            else await storage.delete(step.k);
          } catch (e) {
            err = e;
          }

          if (revoked[step.target]) {
            expect(err).toBeInstanceOf(PluginError);
            expect((err as PluginError).code).toBe('PERMISSION');
            expect((err as PluginError).path).toBe('revoked');
            expect(snapshotNs(selfId)).toEqual(selfBefore);
          } else if (err !== undefined) {
            expect(err).toBeInstanceOf(PluginError);
          }

          // Strict namespace isolation: operations on target never touch the other plugin.
          expect(snapshotNs(otherId)).toEqual(otherBefore);

          // Index & quota invariant for target namespace.
          const idxRaw = store.data.get(`plugin/${selfId}/~index`);
          if (idxRaw !== undefined) {
            const parsed = JSON.parse(idxRaw) as unknown[];
            expect(Array.isArray(parsed)).toBe(true);
            expect(parsed.length).toBeLessThanOrEqual(MAX_STORAGE_KEYS);
            expect(new Set(parsed).size).toBe(parsed.length);
            for (const entry of parsed) {
              expect(typeof entry).toBe('string');
              expect(VALID_KEY_RE.test(entry as string)).toBe(true);
            }
            const idxSet = new Set(parsed as string[]);
            for (const fullKey of store.data.keys()) {
              const prefix = `plugin/${selfId}/`;
              if (fullKey.startsWith(prefix) && fullKey !== `${prefix}~index`) {
                expect(idxSet.has(fullKey.slice(prefix.length))).toBe(true);
              }
            }
          }
        }
      }),
      { numRuns: 1300, seed: 0x50410004 },
    );
  });

  it('fuzzes PluginRegistry permission intersection, order independence, and applyPrivacySelection (2,500 runs)', async () => {
    const optArb = fc.record({
      id: fc.stringMatching(/^[a-z0-9][a-z0-9_-]{0,5}$/),
      kind: fc.constantFrom('delay' as const, 'relay' as const, 'batching' as const, 'bad' as never),
      label: fc.constantFrom('Option A', 'Fast path', 'Strong'),
      value: fc.oneof(
        fc.integer({ min: -1, max: MAX_DELAY_SECONDS + 1 }),
        fc.boolean(),
        fc.constantFrom(Number.NaN, 'x'),
      ),
      downgrade: fc.option(fc.oneof(fc.boolean(), fc.constant('yes')), { nil: undefined }),
      downgradeReason: fc.option(fc.constantFrom('User asked', '', '\u202ebad'), { nil: undefined }),
    });
    const specArb = fc.record({
      suffix: fc.stringMatching(/^[a-z][a-z0-9]{0,5}$/),
      reqNet: fc.uniqueArray(fc.constantFrom(...HOST_POOL), { maxLength: 3 }),
      reqStorage: fc.boolean(),
      reqDowngrade: fc.boolean(),
      grantNet: fc.uniqueArray(fc.constantFrom(...HOST_POOL), { maxLength: 3 }),
      grantStorage: fc.boolean(),
      grantDowngrade: fc.boolean(),
      caps: fc.uniqueArray(fc.constantFrom('privacy:delay', 'privacy:relay', 'privacy:batching') as fc.Arbitrary<Capability>, {
        minLength: 1,
        maxLength: 3,
      }),
      restrictions: restrictionsArb,
      options: fc.array(optArb, { maxLength: 4 }),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(specArb, { minLength: 1, maxLength: 4, selector: (s) => s.suffix }),
        settingsArb,
        async (specs, defaults) => {
          const build = (order: typeof specs): { reg: PluginRegistry; modules: PluginModule[] } => {
            const r = new PluginRegistry({ defaults, hookTimeoutMs: 50, clock });
            const modules: PluginModule[] = [];
            for (const s of order) {
              const allowedKinds = new Set(s.caps.map((c) => c.slice('privacy:'.length)));
              const filtRestr: Record<string, unknown> = {};
              if (allowedKinds.has('delay') && s.restrictions.minDelaySeconds !== undefined) {
                filtRestr.minDelaySeconds = s.restrictions.minDelaySeconds;
              }
              if (allowedKinds.has('relay') && s.restrictions.relayRequired !== undefined) {
                filtRestr.relayRequired = s.restrictions.relayRequired;
              }
              if (allowedKinds.has('batching') && s.restrictions.minBatchSize !== undefined) {
                filtRestr.minBatchSize = s.restrictions.minBatchSize;
              }
              const opts: PrivacyOptionInput[] = s.options.map((o) => {
                const obj: Record<string, unknown> = {
                  id: o.id,
                  kind: o.kind,
                  label: o.label,
                  value: o.value,
                };
                if (o.downgrade !== undefined) obj.downgrade = o.downgrade;
                if (o.downgradeReason !== undefined) obj.downgradeReason = o.downgradeReason;
                return obj as unknown as PrivacyOptionInput;
              });
              const mod: PluginModule = {
                manifest: manifest({
                  id: `org.example.${s.suffix}`,
                  capabilities: s.caps,
                  permissions: { network: s.reqNet, storage: s.reqStorage, downgrade: s.reqDowngrade },
                }),
                hooks: {
                  privacyOptions: () => ({ restrictions: filtRestr, options: opts }),
                },
              };
              const info = r.register(mod, {
                network: s.grantNet,
                storage: s.grantStorage,
                downgrade: s.grantDowngrade,
              });
              // Intersection invariant.
              const gNetSet = new Set(s.grantNet);
              expect(info.granted.network).toEqual(
                [...s.reqNet].sort().filter((h) => gNetSet.has(h)),
              );
              expect(info.granted.storage).toBe(s.reqStorage && s.grantStorage);
              expect(info.granted.downgrade).toBe(s.reqDowngrade && s.grantDowngrade);
              modules.push(mod);
            }
            r.seal();
            return { reg: r, modules };
          };

          const fwd = build(specs);
          const rev = build([...specs].reverse());
          const e1 = await fwd.reg.evaluateInvoice(INVOICE);
          const e2 = await rev.reg.evaluateInvoice(INVOICE);

          // Order independence.
          expect(e2).toEqual(e1);
          // Monotonic tightening relative to defaults.
          expect(isWeaker('delay', e1.effective.delaySeconds, defaults)).toBe(false);
          expect(isWeaker('relay', e1.effective.relay, defaults)).toBe(false);
          expect(isWeaker('batching', e1.effective.batchSize, defaults)).toBe(false);

          // Every accepted downgrade must come from a plugin granted downgrade permission.
          const infoById = new Map(fwd.reg.list().map((p) => [p.manifest.id, p]));
          for (const d of e1.downgrades) {
            expect(d.downgrade).toBe(true);
            expect(infoById.get(d.pluginId)?.granted.downgrade).toBe(true);
            // Unacknowledged downgrade must throw SELECTION.
            expect(() =>
              applyPrivacySelection(e1, { optionKeys: [d.key], acknowledgedDowngrades: [] }),
            ).toThrow(PluginError);
            // Acknowledged downgrade applies cleanly and is reported.
            const applied = applyPrivacySelection(e1, {
              optionKeys: [d.key],
              acknowledgedDowngrades: [d.key],
            });
            expect(applied.appliedDowngrades).toEqual([d.key]);
          }

          // Non-downgrade options never weaken effective settings.
          for (const o of e1.options.filter((x) => !x.downgrade)) {
            const applied = applyPrivacySelection(e1, { optionKeys: [o.key], acknowledgedDowngrades: [] });
            expect(applied.appliedDowngrades).toEqual([]);
            expect(isWeaker('delay', applied.settings.delaySeconds, e1.effective)).toBe(false);
            expect(isWeaker('relay', applied.settings.relay, e1.effective)).toBe(false);
            expect(isWeaker('batching', applied.settings.batchSize, e1.effective)).toBe(false);
          }
        },
      ),
      { numRuns: 2500, seed: 0x50410005 },
    );
  });
});
