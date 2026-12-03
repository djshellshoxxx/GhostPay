// Coordinator regressions (P06-A04/A09 defence in depth, sweep deep-scan parity L4-02).
import { describe, expect, it } from 'vitest';
import { checkAnnouncementOp, verifyStealthControlOp } from './operations.js';
import type { ModuleResult } from './result.js';
import { V1, announcement, rig, spendGrant, viewGrant } from './provider.testutil.js';

function must<T>(r: ModuleResult<T>): T {
  if (!r.ok) throw new Error(r.code);
  return r.value;
}

const flip = (key: Uint8Array): Uint8Array => Uint8Array.from(key, (b, i) => (i === 7 ? b ^ 1 : b));

describe('view handles bind the spending public key they match against', () => {
  it('refuses when only the spend public key changes without an epoch change', async () => {
    const r = rig();
    const h = must(r.provider.acquire(viewGrant(), r.ctx()));
    // A faulty port swaps the spend public key but keeps the epoch: the view handle must not match
    // announcements against a different identity than the one it was granted for.
    r.port.publicOverride = (role) => {
      const real = r.keys.publicKey(role);
      return real !== undefined && role === 'spend' ? flip(real) : real;
    };
    const result = await r.provider.use(h, 'scan.check-announcement', must(checkAnnouncementOp(announcement())), r.ctx());
    expect(result).toMatchObject({ ok: false, code: 'EPOCH_MISMATCH' });
    expect(r.port.calls).toHaveLength(0);
  });

  it('refuses acquire of a view handle when the spend public key is unavailable', () => {
    const r = rig();
    r.port.publicOverride = (role) => (role === 'spend' ? undefined : r.keys.publicKey(role));
    expect(r.provider.acquire(viewGrant(), r.ctx())).toMatchObject({ ok: false, code: 'KEY_UNAVAILABLE' });
  });
});

describe('sweep control preflight', () => {
  const wrongTag = (): Record<string, string> => ({ ...announcement(), metadata: `0x21${V1.metadata.erc20.slice(4)}` });

  it('accepts a deep-scan payment with a payer-published wrong view tag only when asked (L4-02)', async () => {
    const r = rig();
    const strict = await r.provider.use(
      must(r.provider.acquire(spendGrant(), r.ctx())),
      'sweep.verify-control',
      must(verifyStealthControlOp(wrongTag())),
      r.ctx(),
    );
    expect(strict).toMatchObject({ ok: false, code: 'OPERATION_FAILED' });
    const deep = await r.provider.use(
      must(r.provider.acquire(spendGrant(), r.ctx())),
      'sweep.verify-control',
      must(verifyStealthControlOp(wrongTag(), { ignoreViewTag: true })),
      r.ctx(),
    );
    expect(deep).toEqual({ ok: true, value: { controlled: true, stealthAddress: V1.stealthAddress } });
  });

  it('still refuses an address the keys do not control with ignoreViewTag', async () => {
    const r = rig();
    const foreign = { ...announcement(), stealthAddress: `0x${'d'.repeat(40)}` };
    const res = await r.provider.use(
      must(r.provider.acquire(spendGrant(), r.ctx())),
      'sweep.verify-control',
      must(verifyStealthControlOp(foreign, { ignoreViewTag: true })),
      r.ctx(),
    );
    expect(res).toMatchObject({ ok: false, code: 'OPERATION_FAILED' });
  });
});
