import { describe, expect, it } from 'vitest';
import {
  EphemeralTestReceiptIssuanceRegistry,
  normalizeStealthAddress,
  reserveStealthKeyExport,
  type ReceiptIssuanceRegistry,
} from './exportGuard.js';
import { createStealthReceipt } from './statements/stealthReceipt.js';
import { makeStealthFixture } from './testutil/stealth.testutil.js';
import { SelectiveDisclosureError, type HexString } from './types.js';

const f = makeStealthFixture('p12-guard');
const ADDR: HexString = '0x1111111111111111111111111111111111111111';
const MIXED = '0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD' as HexString;
const codeOf = async (p: () => unknown): Promise<string> => {
  try {
    await p();
  } catch (e) {
    if (e instanceof SelectiveDisclosureError) return e.code;
    throw e;
  }
  return 'none';
};
const withReg = (registry: unknown) => ({ ...f.input, registry: registry as ReceiptIssuanceRegistry });
const deferred = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};
const mkReg = (over: Partial<Record<keyof ReceiptIssuanceRegistry, unknown>>): ReceiptIssuanceRegistry =>
  ({
    markIssued: () => Promise.resolve('recorded'),
    markExported: () => Promise.resolve('recorded'),
    ...over,
  }) as unknown as ReceiptIssuanceRegistry;
/** Upper-cases the hex digits of a lowercase address (a valid-format, non-canonical spelling). */
const upper = (a: string): HexString => `0x${a.slice(2).toUpperCase()}`;

describe('normalizeStealthAddress', () => {
  it('lowercases checksummed or upper-case hex, rejects anything else', () => {
    expect(normalizeStealthAddress(MIXED)).toBe(MIXED.toLowerCase());
    expect(normalizeStealthAddress(ADDR)).toBe(ADDR);
    for (const bad of ['0x12', `${ADDR}00`, `0X${ADDR.slice(2)}`, ADDR.slice(2), ` ${ADDR}`, `0x${'g'.repeat(40)}`, 1, null, undefined, {}]) {
      expect(() => normalizeStealthAddress(bad)).toThrow(SelectiveDisclosureError);
    }
  });
});

describe('EphemeralTestReceiptIssuanceRegistry', () => {
  it('marks are mutually exclusive per address, idempotent per kind, case-insensitive', async () => {
    const r = new EphemeralTestReceiptIssuanceRegistry();
    expect(await r.markIssued(ADDR)).toBe('recorded');
    expect(await r.markIssued(ADDR)).toBe('recorded');
    expect(await r.markExported(ADDR)).toBe('already-issued');
    expect(await r.markExported(upper(ADDR))).toBe('already-issued');
    const B = '0x2222222222222222222222222222222222222222' as HexString;
    expect(await r.markExported(upper(B))).toBe('recorded');
    expect(await r.markExported(B)).toBe('recorded');
    expect(await r.markIssued(B)).toBe('already-exported');
  });
  it('fails closed at capacity (never evicts) but still answers known addresses', async () => {
    const r = new EphemeralTestReceiptIssuanceRegistry(2);
    const B = '0x2222222222222222222222222222222222222222' as HexString;
    await r.markIssued(ADDR);
    await r.markExported(B);
    expect(await codeOf(() => r.markIssued(MIXED))).toBe('REGISTRY_UNAVAILABLE');
    expect(await codeOf(() => r.markExported(MIXED))).toBe('REGISTRY_UNAVAILABLE');
    expect(await r.markIssued(ADDR)).toBe('recorded');
    expect(await r.markExported(ADDR)).toBe('already-issued');
    expect(await r.markIssued(B)).toBe('already-exported');
  });
  it('validates capacity and addresses', async () => {
    for (const c of [0, -1, 1.5, NaN, 1_000_001]) expect(() => new EphemeralTestReceiptIssuanceRegistry(c)).toThrow(SelectiveDisclosureError);
    const r = new EphemeralTestReceiptIssuanceRegistry();
    expect(await codeOf(() => r.markIssued('0x12'))).toBe('BAD_INPUT');
    expect(await codeOf(() => r.markExported(42 as never))).toBe('BAD_INPUT');
  });
});

describe('reserveStealthKeyExport', () => {
  it('reserves when nothing was issued; blocks after createStealthReceipt on every chain and spelling', async () => {
    const reg = new EphemeralTestReceiptIssuanceRegistry();
    await createStealthReceipt({ ...f.input, registry: reg });
    expect(await codeOf(() => reserveStealthKeyExport(reg, { stealthAddress: f.stealthAddress }))).toBe('EXPORT_BLOCKED');
    expect(await codeOf(() => reserveStealthKeyExport(reg, { stealthAddress: upper(f.stealthAddress) }))).toBe('EXPORT_BLOCKED');
    // The same q controls the same address on every EVM chain: a chain id in the target must not unlock it.
    const withChain = { stealthAddress: f.stealthAddress, chainId: f.chainId + 1 };
    expect(await codeOf(() => reserveStealthKeyExport(reg, withChain))).toBe('EXPORT_BLOCKED');
    await expect(reserveStealthKeyExport(new EphemeralTestReceiptIssuanceRegistry(), { stealthAddress: f.stealthAddress })).resolves.toBeUndefined();
  });
  it('reverse order: an export first makes createStealthReceipt refuse (no envelope), on any chain', async () => {
    const reg = new EphemeralTestReceiptIssuanceRegistry();
    await reserveStealthKeyExport(reg, { stealthAddress: upper(f.stealthAddress) });
    await reserveStealthKeyExport(reg, { stealthAddress: f.stealthAddress }); // idempotent
    for (const chainId of [f.chainId, f.chainId + 1]) {
      let out: unknown = 'unset';
      expect(await codeOf(async () => { out = await createStealthReceipt({ ...f.input, chainId, registry: reg }); })).toBe('RECEIPT_BLOCKED');
      expect(out).toBe('unset');
    }
  });
  it('race: concurrent receipt and export never both succeed; the one started first wins', async () => {
    for (const exportFirst of [false, true]) {
      const reg = new EphemeralTestReceiptIssuanceRegistry();
      const startReceipt = () => createStealthReceipt({ ...f.input, registry: reg }).then(() => 'receipt' as const);
      const startExport = () => reserveStealthKeyExport(reg, { stealthAddress: f.stealthAddress }).then(() => 'export' as const);
      // Thunks are invoked in this order, so the first one reaches the registry first; neither is awaited before both start.
      const ops = exportFirst ? [startExport(), startReceipt()] : [startReceipt(), startExport()];
      const settled = await Promise.allSettled(ops);
      const ok = settled.filter((s): s is PromiseFulfilledResult<'receipt' | 'export'> => s.status === 'fulfilled');
      expect(ok.map((s) => s.value)).toEqual([exportFirst ? 'export' : 'receipt']);
      const failed = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
      expect(failed?.reason).toBeInstanceOf(SelectiveDisclosureError);
      expect((failed?.reason as SelectiveDisclosureError).code).toBe(exportFirst ? 'RECEIPT_BLOCKED' : 'EXPORT_BLOCKED');
    }
  });
  it('fails closed when the registry throws, rejects or answers anything else', async () => {
    const t = { stealthAddress: ADDR };
    const mk = (markExported: unknown) => mkReg({ markExported });
    expect(await codeOf(() => reserveStealthKeyExport(mk(() => { throw new Error('boom'); }), t))).toBe('REGISTRY_UNAVAILABLE');
    expect(await codeOf(() => reserveStealthKeyExport(mk(() => Promise.reject(new Error('down'))), t))).toBe('REGISTRY_UNAVAILABLE');
    expect(await codeOf(() => reserveStealthKeyExport(mk(undefined), t))).toBe('REGISTRY_UNAVAILABLE');
    expect(await codeOf(() => reserveStealthKeyExport(null as never, t))).toBe('REGISTRY_UNAVAILABLE');
    for (const v of [undefined, null, true, false, 'already-exported', 'RECORDED', 0, {}]) {
      expect(await codeOf(() => reserveStealthKeyExport(mk(() => Promise.resolve(v)), t))).toBe('REGISTRY_UNAVAILABLE');
    }
    expect(await codeOf(() => reserveStealthKeyExport(mk(() => Promise.resolve('already-issued')), t))).toBe('EXPORT_BLOCKED');
    expect(await codeOf(() => reserveStealthKeyExport(mk(() => Promise.resolve('recorded')), t))).toBe('none');
  });
  it('passes the lowercase address and rejects malformed targets before consulting the registry', async () => {
    const seen: string[] = [];
    const reg = mkReg({ markExported: (a: string) => { seen.push(a); return Promise.resolve('recorded'); } });
    await reserveStealthKeyExport(reg, { stealthAddress: MIXED });
    expect(seen).toEqual([MIXED.toLowerCase()]);
    for (const t of [{ stealthAddress: '0x12' }, { stealthAddress: 7 }, {}, null, undefined]) {
      expect(await codeOf(() => reserveStealthKeyExport(reg, t as never))).toBe('BAD_INPUT');
    }
    expect(seen).toHaveLength(1);
  });
  it('returns a fixed error for an unreadable export target without consulting the registry', async () => {
    let calls = 0;
    const registry = mkReg({ markExported: () => { calls += 1; return Promise.resolve('recorded'); } });
    const target = {
      get stealthAddress(): HexString { throw new Error('private target diagnostic'); },
    };
    await expect(reserveStealthKeyExport(registry, target)).rejects.toMatchObject({
      name: 'SelectiveDisclosureError',
      code: 'BAD_INPUT',
      message: 'Selective disclosure operation failed (BAD_INPUT).',
    });
    expect(calls).toBe(0);
  });
});

describe('createStealthReceipt L2 gating and ordering', () => {
  it('requires acknowledgeSpendKeyExposureRisk === true (literal) and marks nothing otherwise', async () => {
    const reg = new EphemeralTestReceiptIssuanceRegistry();
    for (const v of [undefined, false, 'true', 1, null]) {
      const input = { ...f.input, registry: reg, acknowledgeSpendKeyExposureRisk: v } as never;
      expect(await codeOf(() => createStealthReceipt(input))).toBe('BAD_INPUT');
    }
    const rest: Record<string, unknown> = { ...f.input, registry: reg };
    delete rest['acknowledgeSpendKeyExposureRisk'];
    expect(await codeOf(() => createStealthReceipt(rest as never))).toBe('BAD_INPUT');
    expect(await reg.markExported(f.stealthAddress)).toBe('recorded');
  });
  it('requires a registry object with markIssued', async () => {
    for (const r of [undefined, null, {}, { markIssued: 1 }, { recordIssued: () => Promise.resolve() }, 'x']) {
      expect(await codeOf(() => createStealthReceipt(withReg(r)))).toBe('BAD_INPUT');
    }
  });
  it('returns a fixed error when looking up the issuance callback throws', async () => {
    const registry: ReceiptIssuanceRegistry = {
      get markIssued(): ReceiptIssuanceRegistry['markIssued'] { throw new Error('private registry diagnostic'); },
      markExported: () => Promise.resolve('recorded'),
    };
    await expect(createStealthReceipt(withReg(registry))).rejects.toMatchObject({
      name: 'SelectiveDisclosureError',
      code: 'REGISTRY_UNAVAILABLE',
      message: 'Selective disclosure operation failed (REGISTRY_UNAVAILABLE).',
    });
  });
  it('marks the lowercase stealth address (no chain) and returns the envelope', async () => {
    const calls: unknown[][] = [];
    const reg = mkReg({ markIssued: (...a: unknown[]) => { calls.push(a); return Promise.resolve('recorded'); } });
    const text = await createStealthReceipt(withReg(reg));
    expect(calls).toEqual([[f.stealthAddress]]);
    expect(f.stealthAddress).toBe(f.stealthAddress.toLowerCase());
    expect(JSON.parse(text)).toMatchObject({ body: { facts: { stealthAddress: f.stealthAddress } } });
  });
  it('does not resolve before markIssued resolves (mark happens BEFORE the envelope is returned)', async () => {
    const d = deferred<string>();
    const events: string[] = [];
    const reg = mkReg({
      markIssued: () => { events.push('mark-called'); return d.promise.then((v) => { events.push('mark-done'); return v; }); },
    });
    const p = createStealthReceipt(withReg(reg)).then((t) => { events.push('envelope'); return t; });
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual(['mark-called']);
    d.resolve('recorded');
    expect(typeof (await p)).toBe('string');
    expect(events).toEqual(['mark-called', 'mark-done', 'envelope']);
  });
  it('a failing or unexpected mark means no envelope', async () => {
    const cases: [unknown, string][] = [
      [() => Promise.reject(new Error('disk full')), 'REGISTRY_UNAVAILABLE'],
      [() => { throw new Error('sync'); }, 'REGISTRY_UNAVAILABLE'],
      [() => Promise.resolve(undefined), 'REGISTRY_UNAVAILABLE'],
      [() => Promise.resolve(true), 'REGISTRY_UNAVAILABLE'],
      [() => Promise.resolve('already-issued'), 'REGISTRY_UNAVAILABLE'],
      [() => Promise.resolve('already-exported'), 'RECEIPT_BLOCKED'],
    ];
    for (const [markIssued, code] of cases) {
      let out: unknown = 'unset';
      expect(await codeOf(async () => { out = await createStealthReceipt(withReg(mkReg({ markIssued }))); })).toBe(code);
      expect(out).toBe('unset');
    }
    const full = new EphemeralTestReceiptIssuanceRegistry(1);
    await full.markIssued(ADDR);
    expect(await codeOf(() => createStealthReceipt(withReg(full)))).toBe('REGISTRY_UNAVAILABLE');
    expect(await codeOf(() => full.markExported(f.stealthAddress))).toBe('REGISTRY_UNAVAILABLE');
  });
  it('a failed validation marks nothing', async () => {
    const reg = new EphemeralTestReceiptIssuanceRegistry();
    expect(await codeOf(() => createStealthReceipt({ ...f.input, registry: reg, chainId: 0 }))).toBe('BAD_INPUT');
    expect(await codeOf(() => createStealthReceipt({ ...f.input, registry: reg, viewingSecret: f.input.stealthSecret }))).toBe('BAD_SECRET');
    expect(await reg.markExported(f.stealthAddress)).toBe('recorded');
  });
});
