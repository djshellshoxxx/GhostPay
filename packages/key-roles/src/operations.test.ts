import { checkAnnouncement, parseCompressedPoint, secretScalarFromBytes } from '@ghostpay/core-crypto';
import { describe, expect, it } from 'vitest';
import {
  checkAnnouncementOp,
  signInvoiceOp,
  signReceiptOp,
  verifyStealthControlOp,
  type ScopedKeyOperation,
} from './operations.js';
import { announcement, invoice, receiptFields, rig, spendGrant, viewGrant, signGrant, VIEW, V1 } from './provider.testutil.js';

function must<T>(r: { ok: boolean } & ({ ok: true; value: T } | { ok: false; code: string })): T {
  if (!r.ok) throw new Error((r as { code: string }).code);
  return (r as { value: T }).value;
}

describe('closed operation set', () => {
  it('A11: factories create only spend/view/invoice-sign operations with frozen opaque descriptors', () => {
    const ops = [
      must(checkAnnouncementOp(announcement())),
      must(signInvoiceOp(invoice())),
      must(signReceiptOp(receiptFields())),
      must(verifyStealthControlOp(announcement())),
    ];
    expect(ops.map((o) => [o.role, o.purpose])).toEqual([
      ['view', 'scan.check-announcement'],
      ['invoice-sign', 'invoice.sign'],
      ['invoice-sign', 'receipt.sign'],
      ['spend', 'sweep.verify-control'],
    ]);
    for (const o of ops) {
      expect(Object.isFrozen(o)).toBe(true);
      expect(Object.keys(o).sort()).toEqual(['kind', 'purpose', 'role']);
      expect(['identity-sign', 'device-auth', 'service-authorize']).not.toContain(o.role);
    }
  });

  it('refuses malformed public inputs with INVALID_INPUT and never throws', () => {
    const bad = [null, 1, 'x', [], { ...announcement(), extra: 1 }, { ...announcement(), metadata: 5 }, { ...announcement(), schemeId: 1 }];
    for (const b of bad) {
      expect(checkAnnouncementOp(b)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
      expect(verifyStealthControlOp(b)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    }
    expect(checkAnnouncementOp({ ...announcement(), metadata: 'x'.repeat(5000) })).toMatchObject({ ok: false });
    expect(signInvoiceOp({ nope: true })).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(signReceiptOp(null)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(signReceiptOp({ ...receiptFields(), chainId: 0 })).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(signReceiptOp({ ...receiptFields(), signerPublicKey: 'x' })).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
  });

  it('snapshots public input at creation: later mutation cannot change what runs', async () => {
    const r = rig();
    const ann = announcement();
    const op = must(checkAnnouncementOp(ann));
    ann.stealthAddress = `0x${'0'.repeat(40)}`;
    ann.metadata = '0x00';
    const h = must(r.provider.acquire(viewGrant(), r.ctx()));
    const res = await r.provider.use(h, 'scan.check-announcement', op, r.ctx());
    expect(res).toMatchObject({ ok: true, value: { matches: true, stealthAddress: V1.stealthAddress } });
    const rec = receiptFields();
    const rop = must(signReceiptOp(rec));
    rec.chainId = 1;
    const sh = must(r.provider.acquire(signGrant(), r.ctx()));
    const out = await r.provider.use(sh, 'receipt.sign', rop, r.ctx());
    expect(out).toMatchObject({ ok: true, value: { chainId: 84532 } });
  });

  it('A01: scheme1-001 parity, optional schemeId and deep-scan option', async () => {
    const r = rig();
    const direct = checkAnnouncement(announcement(), secretScalarFromBytes(VIEW), parseCompressedPoint(Uint8Array.from(Buffer.from(V1.spendingPublicKey.slice(2), 'hex'))));
    const op = must(checkAnnouncementOp({ ...announcement(), schemeId: 1n }));
    const h = must(r.provider.acquire(viewGrant(), r.ctx()));
    expect(await r.provider.use(h, 'scan.check-announcement', op, r.ctx())).toEqual({ ok: true, value: direct });
    const wrongTag = { ...announcement(), metadata: `0x21${V1.metadata.erc20.slice(4)}` };
    const strict = must(checkAnnouncementOp(wrongTag));
    const deep = must(checkAnnouncementOp(wrongTag, { ignoreViewTag: true }));
    const h2 = must(r.provider.acquire(viewGrant(), r.ctx()));
    expect(await r.provider.use(h2, 'scan.check-announcement', strict, r.ctx())).toMatchObject({ ok: true, value: { matches: false } });
    expect(await r.provider.use(h2, 'scan.check-announcement', deep, r.ctx())).toMatchObject({
      ok: true,
      value: { matches: true, tagMatches: false },
    });
  });

  it('verify-control returns only public data and never key bytes', async () => {
    const r = rig();
    const op: ScopedKeyOperation<unknown> = must(verifyStealthControlOp(announcement()));
    const h = must(r.provider.acquire(spendGrant(), r.ctx()));
    const res = await r.provider.use(h, 'sweep.verify-control', op, r.ctx());
    expect(res).toEqual({ ok: true, value: { controlled: true, stealthAddress: V1.stealthAddress } });
    expect(JSON.stringify(res)).not.toMatch(/[0-9a-f]{64}/i);
    expect(JSON.stringify(res)).not.toContain('32074def70f96895');
  });
});
