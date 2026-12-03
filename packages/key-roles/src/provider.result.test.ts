import { SecretBox } from '@ghostpay/secret-box';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@ghostpay/invoice-schema', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@ghostpay/invoice-schema')>();
  return { ...orig, signInvoice: vi.fn(orig.signInvoice) };
});

import * as schema from '@ghostpay/invoice-schema';
import { signInvoiceOp } from './operations.js';
import { invoice, rig, signGrant } from './provider.testutil.js';

const nest = (d: number): unknown => (d === 0 ? 'leaf' : { a: nest(d - 1) });
const withAccessor = (): unknown => Object.defineProperty({}, 'x', { get: () => 1, enumerable: true });

async function runWith(value: unknown): Promise<unknown> {
  vi.mocked(schema.signInvoice).mockImplementationOnce(() => value as never);
  const r = rig();
  const op = signInvoiceOp(invoice());
  const h = r.provider.acquire(signGrant(), r.ctx());
  if (!op.ok || !h.ok) throw new Error('fixture');
  return r.provider.use(h.value, 'invoice.sign', op.value, r.ctx());
}

describe('result must be plain data', () => {
  it.each([
    ['typed array', new Uint8Array(32)],
    ['SecretBox', SecretBox.copyOf(new Uint8Array(32).fill(1))],
    ['function', () => 1],
    ['thenable', { then: () => undefined }],
    ['promise', Promise.resolve(1)],
    ['NaN', { n: Number.NaN }],
    ['bigint', 1n],
    ['symbol key', { [Symbol('k')]: 1 }],
    ['class instance', new (class Foo { x = 1; })()],
    ['accessor', withAccessor()],
    ['depth 9', nest(9)],
    ['array accessor', Object.defineProperty([], '0', { get: () => 1, enumerable: true })],
    ['array subclass', new (class A extends Array {})()],
    ['non-enumerable', Object.defineProperty({}, 'x', { value: 1, enumerable: false })],
    ['too many nodes', Array.from({ length: 10_001 }, () => 1)],
    ['undefined', undefined],
  ])('refuses %s with SECRET_IN_RESULT', async (_n, value) => {
    expect(await runWith(value)).toEqual({ ok: false, code: 'SECRET_IN_RESULT', retryable: false });
  });

  it('accepts nested plain data (depth 8), null-prototype objects and arrays, and freezes the copy', async () => {
    const value = { list: [1, 'a', true, null, { k: [] }], nested: nest(7), bare: Object.assign(Object.create(null) as object, { z: 1 }) };
    const res = (await runWith(value)) as { ok: true; value: typeof value };
    expect(res.ok).toBe(true);
    expect(res.value).toEqual(value);
    expect(res.value).not.toBe(value);
    expect(Object.isFrozen(res.value)).toBe(true);
    expect(Object.isFrozen(res.value.list)).toBe(true);
  });
});
