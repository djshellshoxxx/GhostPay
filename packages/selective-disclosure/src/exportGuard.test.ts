import { describe, expect, it } from 'vitest';
import {
  MemoryReceiptIssuanceRegistry,
  assertStealthKeyExportAllowed,
  type ReceiptIssuanceRegistry,
} from './exportGuard.js';
import { createStealthReceipt } from './statements/stealthReceipt.js';
import { makeStealthFixture } from './testutil/stealth.testutil.js';
import { SelectiveDisclosureError, type HexString } from './types.js';

const f = makeStealthFixture('p12-guard');
const ADDR: HexString = '0x1111111111111111111111111111111111111111';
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
const deferred = () => {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe('MemoryReceiptIssuanceRegistry', () => {
  it('records and reports per (address, chain)', async () => {
    const r = new MemoryReceiptIssuanceRegistry();
    expect(await r.hasIssued(ADDR, 1)).toBe(false);
    await r.recordIssued(ADDR, 1);
    await r.recordIssued(ADDR, 1); // idempotent
    expect(await r.hasIssued(ADDR, 1)).toBe(true);
    expect(await r.hasIssued(ADDR, 2)).toBe(false);
    expect(await r.hasIssued('0x2222222222222222222222222222222222222222', 1)).toBe(false);
  });
  it('fails closed at capacity (never evicts) but still accepts known keys', async () => {
    const r = new MemoryReceiptIssuanceRegistry(2);
    await r.recordIssued(ADDR, 1);
    await r.recordIssued(ADDR, 2);
    expect(await codeOf(() => r.recordIssued(ADDR, 3))).toBe('REGISTRY_UNAVAILABLE');
    await r.recordIssued(ADDR, 1);
    expect(await r.hasIssued(ADDR, 1)).toBe(true);
    expect(await r.hasIssued(ADDR, 3)).toBe(false);
  });
  it('validates capacity and keys', async () => {
    for (const c of [0, -1, 1.5, NaN, 1_000_001]) expect(() => new MemoryReceiptIssuanceRegistry(c)).toThrow(SelectiveDisclosureError);
    const r = new MemoryReceiptIssuanceRegistry();
    expect(await codeOf(() => r.recordIssued('0x12', 1))).toBe('BAD_INPUT');
    expect(await codeOf(() => r.recordIssued('0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD', 1))).toBe('BAD_INPUT');
    expect(await codeOf(() => r.hasIssued(ADDR, 0))).toBe('BAD_INPUT');
    expect(await codeOf(() => r.hasIssued(ADDR, 1.5))).toBe('BAD_INPUT');
  });
});

describe('assertStealthKeyExportAllowed', () => {
  it('allows when nothing was issued, blocks after createStealthReceipt', async () => {
    const reg = new MemoryReceiptIssuanceRegistry();
    const t = { stealthAddress: f.stealthAddress, chainId: f.chainId };
    await expect(assertStealthKeyExportAllowed(reg, t)).resolves.toBeUndefined();
    await createStealthReceipt({ ...f.input, registry: reg });
    expect(await codeOf(() => assertStealthKeyExportAllowed(reg, t))).toBe('EXPORT_BLOCKED');
    // another chain id is a different payment
    await expect(assertStealthKeyExportAllowed(reg, { ...t, chainId: f.chainId + 1 })).resolves.toBeUndefined();
  });
  it('fails closed when the registry throws, rejects or answers a non-boolean', async () => {
    const t = { stealthAddress: ADDR, chainId: 1 };
    const mk = (hasIssued: unknown): ReceiptIssuanceRegistry =>
      ({ recordIssued: () => Promise.resolve(), hasIssued }) as unknown as ReceiptIssuanceRegistry;
    expect(await codeOf(() => assertStealthKeyExportAllowed(mk(() => { throw new Error('boom'); }), t))).toBe('REGISTRY_UNAVAILABLE');
    expect(await codeOf(() => assertStealthKeyExportAllowed(mk(() => Promise.reject(new Error('down'))), t))).toBe('REGISTRY_UNAVAILABLE');
    for (const v of [undefined, null, 'false', 0, 1, {}]) {
      expect(await codeOf(() => assertStealthKeyExportAllowed(mk(() => Promise.resolve(v)), t))).toBe('REGISTRY_UNAVAILABLE');
    }
    expect(await codeOf(() => assertStealthKeyExportAllowed(mk(() => Promise.resolve(true)), t))).toBe('EXPORT_BLOCKED');
    expect(await codeOf(() => assertStealthKeyExportAllowed(mk(() => Promise.resolve(false)), t))).toBe('none');
  });
  it('rejects malformed targets before consulting the registry', async () => {
    let calls = 0;
    const reg = { recordIssued: () => Promise.resolve(), hasIssued: () => { calls++; return Promise.resolve(false); } };
    for (const t of [{ stealthAddress: '0x12', chainId: 1 }, { stealthAddress: ADDR, chainId: 0 }, null, undefined]) {
      expect(await codeOf(() => assertStealthKeyExportAllowed(reg, t as never))).toBe('BAD_INPUT');
    }
    expect(calls).toBe(0);
  });
});

describe('createStealthReceipt L2 gating and ordering', () => {
  it('requires acknowledgeSpendKeyExposureRisk === true (literal) and records nothing otherwise', async () => {
    const reg = new MemoryReceiptIssuanceRegistry();
    for (const v of [undefined, false, 'true', 1, null]) {
      const input = { ...f.input, registry: reg, acknowledgeSpendKeyExposureRisk: v } as never;
      expect(await codeOf(() => createStealthReceipt(input))).toBe('BAD_INPUT');
    }
    const rest: Record<string, unknown> = { ...f.input, registry: reg };
    delete rest['acknowledgeSpendKeyExposureRisk'];
    expect(await codeOf(() => createStealthReceipt(rest as never))).toBe('BAD_INPUT');
    expect(await reg.hasIssued(f.stealthAddress, f.chainId)).toBe(false);
  });
  it('requires a registry object with recordIssued', async () => {
    for (const r of [undefined, null, {}, { recordIssued: 1 }, 'x']) {
      expect(await codeOf(() => createStealthReceipt(withReg(r)))).toBe('BAD_INPUT');
    }
  });
  it('records the issuance (address, chain) and returns the envelope', async () => {
    const calls: [string, number][] = [];
    const reg: ReceiptIssuanceRegistry = {
      recordIssued: (a, c) => { calls.push([a, c]); return Promise.resolve(); },
      hasIssued: () => Promise.resolve(false),
    };
    const text = await createStealthReceipt(withReg(reg));
    expect(calls).toEqual([[f.stealthAddress, f.chainId]]);
    expect(JSON.parse(text)).toMatchObject({ body: { facts: { stealthAddress: f.stealthAddress } } });
  });
  it('does not resolve before recordIssued resolves (record happens BEFORE the envelope is returned)', async () => {
    const d = deferred();
    const events: string[] = [];
    const reg: ReceiptIssuanceRegistry = {
      recordIssued: () => { events.push('record-called'); return d.promise.then(() => { events.push('record-done'); }); },
      hasIssued: () => Promise.resolve(false),
    };
    const p = createStealthReceipt(withReg(reg)).then((t) => { events.push('envelope'); return t; });
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual(['record-called']);
    d.resolve();
    expect(typeof (await p)).toBe('string');
    expect(events).toEqual(['record-called', 'record-done', 'envelope']);
  });
  it('a failing record means no envelope: REGISTRY_UNAVAILABLE for reject, sync throw and full registry', async () => {
    const regs: unknown[] = [
      { recordIssued: () => Promise.reject(new Error('disk full')) },
      { recordIssued: () => { throw new Error('sync'); } },
    ];
    for (const r of regs) {
      let out: unknown = 'unset';
      const code = await codeOf(async () => { out = await createStealthReceipt(withReg(r)); });
      expect(code).toBe('REGISTRY_UNAVAILABLE');
      expect(out).toBe('unset');
    }
    const full = new MemoryReceiptIssuanceRegistry(1);
    await full.recordIssued(ADDR, 1);
    expect(await codeOf(() => createStealthReceipt(withReg(full)))).toBe('REGISTRY_UNAVAILABLE');
    expect(await full.hasIssued(f.stealthAddress, f.chainId)).toBe(false);
  });
  it('a failed validation records nothing', async () => {
    const reg = new MemoryReceiptIssuanceRegistry();
    expect(await codeOf(() => createStealthReceipt({ ...f.input, registry: reg, chainId: 0 }))).toBe('BAD_INPUT');
    expect(await codeOf(() => createStealthReceipt({ ...f.input, registry: reg, viewingSecret: f.input.stealthSecret }))).toBe('BAD_SECRET');
    expect(await reg.hasIssued(f.stealthAddress, f.chainId)).toBe(false);
  });
});
