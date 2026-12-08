import { describe, expect, it } from 'vitest';
import { DURABLE_REGISTRY_KEY_PREFIX, DurableReceiptIssuanceRegistry } from './durableRegistry.js';
import { reserveStealthKeyExport, type ReceiptIssuanceRegistry } from './exportGuard.js';
import { createStealthReceipt } from './statements/stealthReceipt.js';
import { FaultStore, type Fault } from './testutil/faultStore.testutil.js';
import { makeStealthFixture } from './testutil/stealth.testutil.js';
import { SelectiveDisclosureError, type HexString } from './types.js';

const A: HexString = '0x1111111111111111111111111111111111111111';
const B: HexString = '0x2222222222222222222222222222222222222222';
const codeOf = async (p: () => unknown): Promise<string> => {
  try {
    await p();
  } catch (e) {
    if (e instanceof SelectiveDisclosureError) return e.code;
    throw e;
  }
  return 'none';
};
const reg = (s: FaultStore, ns = 'acct-1'): DurableReceiptIssuanceRegistry =>
  new DurableReceiptIssuanceRegistry(s, ns);

describe('DurableReceiptIssuanceRegistry persistence', () => {
  it('keeps marks across a reload (new instance over the same store)', async () => {
    const s = new FaultStore();
    expect(await reg(s).markIssued(A)).toBe('recorded');
    expect(await reg(s).markExported(B)).toBe('recorded');
    expect(await reg(s).markExported(A)).toBe('already-issued');
    expect(await reg(s).markIssued(B)).toBe('already-exported');
    expect(await reg(s).markIssued(A)).toBe('recorded'); // idempotent
    expect(await reg(s).markExported(B)).toBe('recorded');
  });

  it('closes the export-then-receipt direction after a reload (the ephemeral registry forgets it)', async () => {
    const f = makeStealthFixture('p12-durable');
    const s = new FaultStore();
    await reserveStealthKeyExport(reg(s), { stealthAddress: f.stealthAddress });
    const afterReload = reg(s);
    expect(await codeOf(() => createStealthReceipt({ ...f.input, registry: afterReload }))).toBe(
      'RECEIPT_BLOCKED',
    );
  });

  it('closes the receipt-then-export direction after a reload', async () => {
    const f = makeStealthFixture('p12-durable2');
    const s = new FaultStore();
    expect(typeof (await createStealthReceipt({ ...f.input, registry: reg(s) }))).toBe('string');
    expect(await codeOf(() => reserveStealthKeyExport(reg(s), { stealthAddress: f.stealthAddress }))).toBe(
      'EXPORT_BLOCKED',
    );
  });

  it('treats checksummed and lowercase spellings as one address', async () => {
    const s = new FaultStore();
    await reg(s).markIssued('0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD');
    expect(await reg(s).markExported('0xabcdefabcdefabcdefabcdefabcdefabcdefabcd')).toBe('already-issued');
  });
});

describe('DurableReceiptIssuanceRegistry isolation and privacy', () => {
  it('isolates accounts by namespace', async () => {
    const s = new FaultStore();
    await reg(s, 'acct-1').markIssued(A);
    expect(await reg(s, 'acct-2').markExported(A)).toBe('recorded');
    expect(await reg(s, 'acct-1').markExported(A)).toBe('already-issued');
  });

  it('does not let namespace/address boundaries collide', () => {
    const r1 = reg(new FaultStore(), 'a');
    const r2 = reg(new FaultStore(), 'aa');
    expect(r1.storageKey(A)).not.toBe(r2.storageKey(A));
  });

  it('writes no address, namespace or kind-bearing key; values are fixed labels', async () => {
    const s = new FaultStore();
    await reg(s, 'acct-secret-name').markIssued(A);
    const [[key, value]] = [...s.data.entries()] as [[string, string]];
    expect(key.startsWith(DURABLE_REGISTRY_KEY_PREFIX)).toBe(true);
    expect(key).toMatch(/^[a-z0-9/-]+$/);
    expect(key.toLowerCase()).not.toContain(A.slice(2));
    expect(key).not.toContain('acct-secret-name');
    expect(value).toBe('v1:issued');
  });

  it('binds the namespace at construction: a later account switch cannot redirect an in-flight call', async () => {
    const s = new FaultStore();
    let account = 'acct-1';
    const r = new DurableReceiptIssuanceRegistry(s, account);
    s.yields = () => 3;
    const p = r.markIssued(A);
    account = 'acct-2';
    expect(await p).toBe('recorded');
    expect(await reg(s, account).markExported(A)).toBe('recorded');
    expect(await reg(s, 'acct-1').markExported(A)).toBe('already-issued');
  });
});

describe('DurableReceiptIssuanceRegistry atomicity and recovery', () => {
  it('concurrent opposite marks: exactly one wins, from separate instances (two tabs)', async () => {
    for (let y = 0; y < 6; y += 1) {
      const s = new FaultStore();
      let n = 0;
      s.yields = () => (n++ * 7 + y) % 4;
      const [i, e] = await Promise.allSettled([reg(s).markIssued(A), reg(s).markExported(A)]);
      const issued = i.status === 'fulfilled' && i.value === 'recorded';
      const exported = e.status === 'fulfilled' && e.value === 'recorded';
      expect(issued && exported).toBe(false);
      expect(issued || exported).toBe(true);
    }
  });

  it('recovers after a lost acknowledgement: retry is idempotent and the opposite kind stays refused', async () => {
    const s = new FaultStore();
    s.faults = ['none', 'throw-after']; // get ok, CAS commits but rejects
    expect(await codeOf(() => reg(s).markIssued(A))).toBe('REGISTRY_UNAVAILABLE');
    expect(s.data.size).toBe(1);
    expect(await reg(s).markIssued(A)).toBe('recorded');
    expect(await reg(s).markExported(A)).toBe('already-issued');
  });

  it('interrupted write before commit leaves nothing and either kind can still be recorded', async () => {
    const s = new FaultStore();
    s.faults = ['none', 'throw-before'];
    expect(await codeOf(() => reg(s).markIssued(A))).toBe('REGISTRY_UNAVAILABLE');
    expect(s.data.size).toBe(0);
    expect(await reg(s).markExported(A)).toBe('recorded');
  });

  it('quota exhaustion or store failure on every call fails closed and stores nothing', async () => {
    const s = new FaultStore();
    s.faults = Array<Fault>(20).fill('throw-before');
    expect(await codeOf(() => reg(s).markIssued(A))).toBe('REGISTRY_UNAVAILABLE');
    expect(await codeOf(() => reg(s).markExported(A))).toBe('REGISTRY_UNAVAILABLE');
    expect(s.data.size).toBe(0);
  });

  it('a store that acknowledges a write it dropped is not trusted', async () => {
    const s = new FaultStore();
    s.faults = ['none', 'drop-write'];
    expect(await codeOf(() => reg(s).markIssued(A))).toBe('REGISTRY_UNAVAILABLE');
    expect(s.data.size).toBe(0);
  });

  it('a non-boolean CAS answer fails closed', async () => {
    const s = new FaultStore();
    s.faults = ['none', 'bad-cas-type'];
    expect(await codeOf(() => reg(s).markIssued(A))).toBe('REGISTRY_UNAVAILABLE');
  });

  it('never overwrites a corrupt, wrong-version or foreign-type record', async () => {
    for (const bad of ['', 'v2:issued', 'v1:ISSUED', 'v1:issued ', 'garbage', '\u0000', 'x'.repeat(10_000)]) {
      const s = new FaultStore();
      const r = reg(s);
      s.data.set(r.storageKey(A), bad);
      expect(await codeOf(() => r.markIssued(A))).toBe('REGISTRY_UNAVAILABLE');
      expect(await codeOf(() => r.markExported(A))).toBe('REGISTRY_UNAVAILABLE');
      expect(s.data.get(r.storageKey(A))).toBe(bad);
    }
  });

  it('a transient garbage read fails closed without writing', async () => {
    const s = new FaultStore();
    s.faults = ['garbage-read'];
    expect(await codeOf(() => reg(s).markIssued(A))).toBe('REGISTRY_UNAVAILABLE');
    expect(s.data.size).toBe(0);
  });

  it('a lost CAS race against an interrupted earlier attempt re-reads and decides', async () => {
    const s = new FaultStore();
    const r = reg(s);
    const racing = {
      get: (k: string) => s.get(k),
      compareAndSwap: (k: string, e: string | null, n: string) => {
        s.data.set(k, 'v1:exported'); // another tab commits between read and swap
        return s.compareAndSwap(k, e, n);
      },
    };
    const racer = new DurableReceiptIssuanceRegistry(racing, 'acct-1');
    expect(await racer.markIssued(A)).toBe('already-exported');
    expect(await r.markExported(A)).toBe('recorded');
  });

  it('gives up after bounded retries when the store always reports a lost race with no record', async () => {
    let calls = 0;
    const evil = {
      get: () => Promise.resolve(null),
      compareAndSwap: () => {
        calls += 1;
        return Promise.resolve(false);
      },
    };
    expect(await codeOf(() => new DurableReceiptIssuanceRegistry(evil, 'n').markIssued(A))).toBe(
      'REGISTRY_UNAVAILABLE',
    );
    expect(calls).toBeLessThanOrEqual(4);
  });
});

describe('DurableReceiptIssuanceRegistry input validation', () => {
  it('rejects bad constructor arguments', () => {
    const s = new FaultStore();
    const bad: unknown[][] = [
      [null, 'n'],
      [{}, 'n'],
      [{ get: () => 1 }, 'n'],
      [s, ''],
      [s, 'x'.repeat(257)],
      [s, 5],
      [s, undefined],
    ];
    for (const [store, ns] of bad) {
      expect(() => new DurableReceiptIssuanceRegistry(store as FaultStore, ns as string)).toThrow(
        SelectiveDisclosureError,
      );
    }
    expect(() => new DurableReceiptIssuanceRegistry(s, 'x'.repeat(256))).not.toThrow();
  });

  it('rejects malformed addresses before touching the store', async () => {
    const s = new FaultStore();
    for (const bad of [
      undefined,
      null,
      5,
      {},
      '',
      '0x',
      `0x${'1'.repeat(39)}`,
      `0x${'1'.repeat(41)}`,
      `0x${'g'.repeat(40)}`,
      `1${'1'.repeat(40)}`,
      'A'.repeat(10_000),
    ]) {
      expect(await codeOf(() => reg(s).markIssued(bad as HexString))).toBe('BAD_INPUT');
      expect(await codeOf(() => reg(s).markExported(bad as HexString))).toBe('BAD_INPUT');
    }
    expect(s.calls).toBe(0);
  });

  it('is usable as a ReceiptIssuanceRegistry', () => {
    const r: ReceiptIssuanceRegistry = reg(new FaultStore());
    expect(typeof r.markIssued).toBe('function');
  });
});
