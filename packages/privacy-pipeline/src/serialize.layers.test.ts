import { describe, expect, it } from 'vitest';
import { createRun } from './executor.js';
import { fullCtx, pipe, step } from './fixtures.testutil.js';
import { sanitizePipeline, sanitizeRun, serializeRun } from './serialize.js';
import type { PipelineLayers, Purpose } from './types.js';

const defaults: PipelineLayers = {
  transport: {},
  rpcMode: 'single',
  scanMode: 'range',
  verification: 'address-free',
  isolation: 'per-step',
};
const modes = ['rpcMode', 'scanMode', 'verification', 'isolation'] as const;
const purposes: readonly Purpose[] = [
  'rpc',
  'scan',
  'read-address',
  'relayer',
  'sponsor',
  'pool-relayer',
  'decrypt-relayer',
  'payjoin-directory',
];
const profiles = [
  'direct',
  'tor-browser',
  'tor-socks',
  'onion',
  'i2p-outproxy',
  'nym-mixfetch',
  'nym-socks5',
  'ohttp',
] as const;
const invalid: readonly unknown[] = ['future-policy', '', null, 0, false, {}, []];
const pipeline = () => pipe('payer', [step('src.wallet'), step('pay.submit')]);

describe('privacy-layer import refusal', () => {
  it.each(modes)('refuses an unsupported or malformed %s instead of choosing a default', (field) => {
    for (const value of invalid) {
      const raw = { ...pipeline(), layers: { ...defaults, [field]: value } };
      const before = JSON.stringify(raw);
      expect(sanitizePipeline(raw)).toBeNull();
      expect(JSON.stringify(raw)).toBe(before);
    }
  });

  it.each(purposes)('refuses invalid %s transport even when that purpose is unused', (purpose) => {
    for (const value of invalid) {
      const raw = { ...pipeline(), layers: { ...defaults, transport: { [purpose]: value } } };
      expect(sanitizePipeline(raw)).toBeNull();
    }
  });

  it.each([null, 0, false, 'invalid', []])('refuses malformed layers: %j', (layers) => {
    expect(sanitizePipeline({ ...pipeline(), layers })).toBeNull();
  });

  it.each([null, 0, false, 'invalid', []])('refuses malformed transport: %j', (transport) => {
    expect(sanitizePipeline({ ...pipeline(), layers: { ...defaults, transport } })).toBeNull();
  });

  it('refuses an unknown transport purpose rather than losing its requested route', () => {
    expect(
      sanitizePipeline({
        ...pipeline(),
        layers: { ...defaults, transport: { 'future-purpose': 'tor-socks' } },
      }),
    ).toBeNull();
  });

  it('refuses the entire import when a valid route is mixed with an invalid one', () => {
    const raw = {
      ...pipeline(),
      layers: { ...defaults, transport: { rpc: 'tor-socks', relayer: 'future-route' } },
    };
    const before = JSON.stringify(raw);
    expect(sanitizePipeline(raw)).toBeNull();
    expect(JSON.stringify(raw)).toBe(before);
  });

  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty'])(
    'refuses a parsed %s transport key without touching any prototype',
    (key) => {
      const raw: unknown = JSON.parse(`{"layers":{"transport":{${JSON.stringify(key)}:"tor-socks"}}}`);
      const layers = (raw as { layers: unknown }).layers;
      expect(sanitizePipeline({ ...pipeline(), layers })).toBeNull();
      expect(Object.prototype).not.toHaveProperty('tor-socks');
      expect(Object.getPrototypeOf({})).toBe(Object.prototype);
    },
  );
});

describe('privacy-layer v1 compatibility', () => {
  it('preserves defaults when layers are omitted', () => {
    const raw: Record<string, unknown> = { ...pipeline() };
    delete raw['layers'];
    expect(sanitizePipeline(raw)?.layers).toEqual(defaults);
  });

  it.each([undefined, {}, { transport: {} }, { rpcMode: undefined }, { transport: { rpc: undefined } }])(
    'preserves omitted and undefined optional values: %j',
    (layers) => {
      expect(sanitizePipeline({ ...pipeline(), layers })?.layers).toEqual(defaults);
    },
  );

  it.each([
    ['rpcMode', 'single'],
    ['rpcMode', 'quorum'],
    ['rpcMode', 'own-node'],
    ['rpcMode', 'light-client'],
    ['scanMode', 'range'],
    ['scanMode', 'indexer-tor'],
    ['scanMode', 'pir2'],
    ['scanMode', 'light-client'],
    ['verification', 'address-free'],
    ['verification', 'direct'],
    ['isolation', 'per-step'],
    ['isolation', 'per-purpose'],
  ])('preserves recognized %s=%s without qualifying its availability', (field, value) => {
    const layers = { ...defaults, [field]: value };
    expect(sanitizePipeline({ ...pipeline(), layers })?.layers).toEqual(layers);
  });

  it.each(purposes)('preserves every recognized route for %s', (purpose) => {
    for (const profile of profiles) {
      const layers = { ...defaults, transport: { [purpose]: profile } };
      expect(sanitizePipeline({ ...pipeline(), layers })?.layers).toEqual(layers);
    }
  });

  it('still strips unrelated metadata without mutating the import', () => {
    const raw = {
      ...pipeline(),
      extra: 'untrusted metadata',
      layers: { ...defaults, uiNote: 'not a privacy control' },
    };
    const before = JSON.stringify(raw);
    const out = sanitizePipeline(raw);
    expect(out?.layers).toEqual(defaults);
    expect(out).not.toHaveProperty('extra');
    expect(out?.layers).not.toHaveProperty('uiNote');
    expect(JSON.stringify(raw)).toBe(before);
  });
});

describe('stored-run privacy-layer integrity', () => {
  it.each([
    { rpcMode: 'future-rpc' },
    { scanMode: 'future-scan' },
    { verification: 'future-verification' },
    { isolation: 'future-isolation' },
    { transport: { rpc: 'future-transport' } },
    { transport: { 'future-purpose': 'direct' } },
  ])('refuses invalid controls even when the original default hash would match: %j', (change) => {
    const raw = JSON.parse(serializeRun(createRun(pipeline(), fullCtx()))) as Record<string, unknown>;
    const plan = raw['pipeline'] as Record<string, unknown>;
    plan['layers'] = { ...defaults, ...change };
    const before = JSON.stringify(raw);
    expect(sanitizeRun(raw)).toBeNull();
    expect(sanitizeRun(before)).toBeNull();
    expect(JSON.stringify(raw)).toBe(before);
  });

  it('restores omitted v1 fields against the original hash without changing the input', () => {
    const original = serializeRun(createRun(pipeline(), fullCtx()));
    const raw = JSON.parse(original) as Record<string, unknown>;
    const plan = raw['pipeline'] as Record<string, unknown>;
    plan['layers'] = { transport: {} };
    const before = JSON.stringify(raw);
    const restored = sanitizeRun(raw);
    expect(restored).not.toBeNull();
    expect(serializeRun(restored!)).toBe(original);
    expect(JSON.stringify(raw)).toBe(before);
  });

  it('round trips strengthened known settings with the original plan hash', () => {
    const plan = pipe('payer', [step('src.wallet'), step('pay.submit')], {
      layers: { transport: { rpc: 'tor-socks' }, rpcMode: 'quorum', isolation: 'per-purpose' },
    });
    const context = fullCtx({ selfTests: new Set(purposes) });
    const original = serializeRun(createRun(plan, context));
    const restored = sanitizeRun(original);
    expect(restored).not.toBeNull();
    expect(restored?.pipeline.layers).toEqual(plan.layers);
    expect(serializeRun(restored!)).toBe(original);
  });
});

describe('privacy layers must be plain own data', () => {
  const withLayers = (layers: unknown) => ({ ...pipeline(), layers });

  it.each([
    ['Map transport', { transport: new Map([['rpc', 'tor-socks']]) }],
    ['Set transport', { transport: new Set(['rpc']) }],
    ['Date transport', { transport: new Date(0) }],
    ['inherited transport route', { transport: Object.create({ rpc: 'tor-socks' }) as object }],
  ])('refuses a %s', (_name, layers) => {
    expect(sanitizePipeline(withLayers(layers))).toBeNull();
  });

  it.each([
    ['Map', new Map()],
    ['Date', new Date(0)],
    ['RegExp', /re/],
    ['object with an inherited transport', Object.create({ transport: { rpc: 'tor-socks' } }) as object],
  ])('refuses %s layers', (_name, layers) => {
    expect(sanitizePipeline(withLayers(layers))).toBeNull();
  });

  it('accepts null-prototype layers parsed field by field', () => {
    const layers = Object.assign(Object.create(null) as object, { verification: 'direct' });
    expect(sanitizePipeline(withLayers(layers))?.layers).toEqual({ ...defaults, verification: 'direct' });
  });

  it('ignores inherited mode values and keeps the documented defaults', () => {
    const proto = Object.prototype as Record<string, unknown>;
    try {
      proto['verification'] = 'direct';
      proto['rpcMode'] = 'quorum';
      expect(sanitizePipeline(withLayers({}))?.layers).toEqual(defaults);
    } finally {
      delete proto['verification'];
      delete proto['rpcMode'];
    }
  });
});
