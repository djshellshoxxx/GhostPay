import { describe, expect, it } from 'vitest';
import { inspect } from 'node:util';
import { checkAnnouncementOp } from './operations.js';
import { announcement, rig, viewGrant } from './provider.testutil.js';

describe('handle objects', () => {
  const r = rig();
  const res = r.provider.acquire(viewGrant(), r.ctx());
  if (!res.ok) throw new Error('fixture');
  const handle = res.value;

  it('A03: refuses JSON serialization and structured cloning', () => {
    expect(() => JSON.stringify(handle)).toThrow(TypeError);
    expect(() => JSON.stringify({ nested: handle })).toThrow(TypeError);
    expect(() => structuredClone(handle)).toThrow();
  });

  it('A03: textual forms are fixed and contain no hex', () => {
    for (const text of [(handle as unknown as { toString(): string }).toString(), (handle as unknown as { [Symbol.toPrimitive](): string })[Symbol.toPrimitive](), inspect(handle), (handle as unknown as { toString(): string }).toString()]) {
      expect(text).toBe('[P06 key handle]');
      expect(text).not.toMatch(/[0-9a-f]{16}/);
    }
    // eslint-disable-next-line @typescript-eslint/no-base-to-string
    expect(String(handle)).toBe('[P06 key handle]');
    expect(Object.isFrozen(handle)).toBe(true);
  });

  it('A03: spread, Object.assign and forged objects are unknown handles', async () => {
    const op = checkAnnouncementOp(announcement());
    if (!op.ok) throw new Error('fixture');
    for (const fake of [{ ...handle }, Object.assign({}, handle), {}, null, 'handle', Object.create(handle)]) {
      expect(await r.provider.use(fake as never, 'scan.check-announcement', op.value, r.ctx())).toMatchObject({ ok: false, code: 'HANDLE_UNKNOWN' });
    }
    expect(r.provider.revoke({})).toBeUndefined();
  });
});
