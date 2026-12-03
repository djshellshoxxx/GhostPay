import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkAnnouncement, parseCompressedPoint, secretScalarFromBytes } from '@ghostpay/core-crypto';
import { RECEIPT_DOMAIN, signInvoice, signReceipt, verifyInvoiceSignature, verifyReceipt } from '@ghostpay/invoice-schema';
import { createKeyRoleProvider } from './provider.js';
import { checkAnnouncementOp, signInvoiceOp, signReceiptOp, verifyStealthControlOp, type ScopedKeyOperation } from './operations.js';
import { LIMITS } from './roles.js';
import { REFUSAL_CODES, type ModuleResult } from './result.js';
import {
  SIGN, SIGNER_HEX, T0, V1, VIEW, allZero, announcement, boxed, fill, grant, invoice, receiptFields, rig, signGrant,
  spendGrant, spy, viewGrant,
} from './provider.testutil.js';

function must<T>(r: ModuleResult<T>): T {
  if (!r.ok) throw new Error(r.code);
  return r.value;
}
const viewOp = (): ScopedKeyOperation<unknown> => must(checkAnnouncementOp(announcement()));
const signOp = (): ScopedKeyOperation<unknown> => must(signInvoiceOp(invoice()));
const recOp = (): ScopedKeyOperation<unknown> => must(signReceiptOp(receiptFields()));
const spendOp = (): ScopedKeyOperation<unknown> => must(verifyStealthControlOp(announcement()));
const VIEW_P = 'scan.check-announcement';

afterEach(() => vi.unstubAllGlobals());

describe('A02 least privilege', () => {
  it('lends exactly the roles each operation class needs', async () => {
    const r = rig();
    const v = must(r.provider.acquire(viewGrant(), r.ctx()));
    const s = must(r.provider.acquire(signGrant(), r.ctx()));
    const p = must(r.provider.acquire(spendGrant(), r.ctx()));
    expect(await r.provider.use(v, VIEW_P, viewOp(), r.ctx())).toMatchObject({ ok: true });
    expect(await r.provider.use(s, 'invoice.sign', signOp(), r.ctx())).toMatchObject({ ok: true });
    expect(await r.provider.use(s, 'receipt.sign', recOp(), r.ctx())).toMatchObject({ ok: true });
    expect(await r.provider.use(p, 'sweep.verify-control', spendOp(), r.ctx())).toMatchObject({ ok: true });
    expect(r.port.calls).toEqual([['view'], ['invoice-sign'], ['invoice-sign'], ['spend', 'view']]);
    for (const set of r.port.lentSets.slice(0, 3)) expect(Object.keys(set)).toHaveLength(1);
  });

  it('refuses a wrong-role operation before any lend', async () => {
    const r = rig();
    const v = must(r.provider.acquire(viewGrant(), r.ctx()));
    expect(await r.provider.use(v, 'invoice.sign', signOp(), r.ctx())).toMatchObject({ ok: false, code: 'ROLE_MISMATCH' });
    expect(await r.provider.use(v, 'sweep.verify-control', spendOp(), r.ctx())).toMatchObject({ ok: false, code: 'ROLE_MISMATCH' });
    expect(r.port.calls).toHaveLength(0);
  });
});

describe('A04 key replacement', () => {
  it('invalidates old handles permanently', async () => {
    const r = rig();
    const h = must(r.provider.acquire(viewGrant(), r.ctx()));
    expect(r.keys.replace({ spendingSecret: fill(0x44), viewingSecret: VIEW, signingSecret: SIGN, profileScope: 'seller-main' })).toMatchObject({ ok: true });
    expect(await r.provider.use(h, VIEW_P, viewOp(), r.ctx())).toMatchObject({ ok: false, code: 'EPOCH_MISMATCH' });
    expect(await r.provider.use(h, VIEW_P, viewOp(), r.ctx())).toMatchObject({ ok: false, code: 'HANDLE_REVOKED' });
    expect(r.port.calls).toHaveLength(0);
  });

  it('withholds the value when keys are replaced during the operation', async () => {
    const r = rig();
    const h = must(r.provider.acquire(signGrant(), r.ctx()));
    r.port.onRun = () => {
      r.keys.replace({ spendingSecret: fill(0x44), viewingSecret: VIEW, signingSecret: SIGN, profileScope: 'seller-main' });
    };
    const res = await r.provider.use(h, 'invoice.sign', signOp(), r.ctx());
    // Post-run refusals are never retryable: keys changed, so the consumer must re-review.
    expect(res).toEqual({ ok: false, code: 'STALE_RESULT', retryable: false });
  });

  it('treats a changed public key without an epoch change as stale', async () => {
    const r = rig();
    const h = must(r.provider.acquire(viewGrant(), r.ctx()));
    let calls = 0;
    r.port.publicOverride = (role) => {
      const real = r.keys.publicKey(role);
      if (role === 'view') calls += 1;
      return real && role === 'view' && calls > 0 ? Uint8Array.from(real, (b, i) => (i === 5 ? b ^ 1 : b)) : real;
    };
    expect(await r.provider.use(h, VIEW_P, viewOp(), r.ctx())).toMatchObject({ ok: false, code: 'EPOCH_MISMATCH' });
    const r2 = rig();
    const h2 = must(r2.provider.acquire(viewGrant(), r2.ctx()));
    let n = 0;
    r2.port.onRun = () => {
      r2.port.publicOverride = (role) => {
        n += 1;
        return role === 'view' ? new Uint8Array(33).fill(2) : r2.keys.publicKey(role);
      };
    };
    expect(await r2.provider.use(h2, VIEW_P, viewOp(), r2.ctx())).toMatchObject({ ok: false, code: 'STALE_RESULT' });
    expect(n).toBeGreaterThan(0);
  });
});

describe('A05 lock and zeroization', () => {
  it('lock during an operation yields STALE_RESULT', async () => {
    const r = rig();
    const h = must(r.provider.acquire(viewGrant(), r.ctx()));
    r.port.onRun = () => {
      r.keys.lock();
      r.provider.revokeAll();
    };
    expect(await r.provider.use(h, VIEW_P, viewOp(), r.ctx())).toMatchObject({ ok: false, code: 'STALE_RESULT' });
    expect(r.provider.liveHandles()).toBe(0);
  });

  it('every lent temporary is zero after use, also when the operation throws', async () => {
    const r = rig();
    const s = must(r.provider.acquire(signGrant(), r.ctx()));
    const p = must(r.provider.acquire(spendGrant(), r.ctx()));
    await r.provider.use(s, 'invoice.sign', signOp(), r.ctx());
    const bad = must(signInvoiceOp(invoice(V1.spendingPublicKey.slice(2))));
    expect(await r.provider.use(s, 'invoice.sign', bad, r.ctx())).toMatchObject({ ok: false, code: 'OPERATION_FAILED' });
    await r.provider.use(p, 'sweep.verify-control', spendOp(), r.ctx());
    expect(r.port.lentSets).toHaveLength(3);
    for (const set of r.port.lentSets) for (const sc of Object.values(set)) expect(allZero(sc)).toBe(true);
  });

  it('revokeAll revokes every live handle', async () => {
    const r = rig();
    const a = must(r.provider.acquire(viewGrant(), r.ctx()));
    must(r.provider.acquire(signGrant(), r.ctx()));
    expect(r.provider.liveHandles()).toBe(2);
    r.provider.revokeAll();
    expect(r.provider.liveHandles()).toBe(0);
    expect(await r.provider.use(a, VIEW_P, viewOp(), r.ctx())).toMatchObject({ ok: false, code: 'HANDLE_REVOKED' });
  });
});

describe('A06 purpose, expiry and refusal shape', () => {
  it('denies purpose substitution', async () => {
    const r = rig();
    const h = must(r.provider.acquire(grant('invoice-sign', ['invoice.sign']), r.ctx()));
    expect(await r.provider.use(h, 'invoice.sign', recOp(), r.ctx())).toMatchObject({ ok: false, code: 'PURPOSE_DENIED' });
    expect(await r.provider.use(h, 'receipt.sign', recOp(), r.ctx())).toMatchObject({ ok: false, code: 'PURPOSE_DENIED' });
    expect(r.port.calls).toHaveLength(0);
  });

  it('refuses expired grants and expires handles on the injected clock', async () => {
    const r = rig();
    expect(r.provider.acquire(grant('view', [VIEW_P], T0), r.ctx())).toMatchObject({ ok: false, code: 'GRANT_EXPIRED' });
    const short = must(r.provider.acquire(grant('view', [VIEW_P], T0 + 1000), r.ctx({ deadlineMs: T0 + 10 ** 9 })));
    const long = must(r.provider.acquire(viewGrant(), r.ctx()));
    r.clock.t = T0 + 1000;
    expect(await r.provider.use(short, VIEW_P, viewOp(), r.ctx({ deadlineMs: T0 + 10 ** 9 }))).toMatchObject({ ok: false, code: 'HANDLE_EXPIRED' });
    r.clock.t = T0 + LIMITS.maxHandleTtlMs;
    expect(await r.provider.use(long, VIEW_P, viewOp(), r.ctx({ deadlineMs: T0 + 10 ** 9 }))).toMatchObject({ ok: false, code: 'HANDLE_EXPIRED' });
    expect(r.provider.liveHandles()).toBe(0);
  });

  it('refusals have exactly ok/code/retryable and no secrets', async () => {
    const r = rig();
    const h = must(r.provider.acquire(viewGrant(), r.ctx()));
    const refusals = [
      r.provider.acquire(null, r.ctx()),
      r.provider.acquire(grant('identity-sign' as never, ['x']), r.ctx()),
      await r.provider.use(h, 'invoice.sign', viewOp(), r.ctx()),
      await r.provider.use({} as never, VIEW_P, viewOp(), r.ctx()),
    ];
    for (const x of refusals) {
      expect(Object.keys(x).sort()).toEqual(['code', 'ok', 'retryable']);
      expect(REFUSAL_CODES).toContain((x as unknown as { code: never }).code);
      expect(JSON.stringify(x)).not.toMatch(/[0-9a-f]{64}/i);
    }
  });
});

describe('A07 no network', () => {
  it('checkAnnouncement via the provider never touches network primitives', async () => {
    const fetchSpy = vi.fn();
    const xhr = vi.fn();
    const ws = vi.fn();
    const beacon = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('XMLHttpRequest', xhr);
    vi.stubGlobal('WebSocket', ws);
    vi.stubGlobal('navigator', { sendBeacon: beacon });
    const r = rig();
    const h = must(r.provider.acquire(viewGrant(), r.ctx()));
    expect(await r.provider.use(h, VIEW_P, viewOp(), r.ctx())).toMatchObject({ ok: true });
    for (const f of [fetchSpy, xhr, ws, beacon]) expect(f).not.toHaveBeenCalled();
  });
});

describe('A11 reserved roles', () => {
  it.each(['identity-sign', 'device-auth', 'service-authorize'])('refuses grants for %s', (role) => {
    const r = rig();
    const res = r.provider.acquire({ version: 1, role, allowedPurposes: ['x'], expiresAt: String(T0 + 5000), profileScope: 'seller-main' }, r.ctx());
    expect(res).toMatchObject({ ok: false, code: 'ROLE_UNAVAILABLE' });
  });
});

describe('spend handles', () => {
  it('are single-use, even after failure, and clamp TTL to 60 seconds', async () => {
    const r = rig();
    const h = must(r.provider.acquire(spendGrant(), r.ctx()));
    expect(await r.provider.use(h, 'sweep.verify-control', spendOp(), r.ctx())).toMatchObject({ ok: true });
    expect(await r.provider.use(h, 'sweep.verify-control', spendOp(), r.ctx())).toMatchObject({ ok: false, code: 'HANDLE_CONSUMED' });
    const h2 = must(r.provider.acquire(spendGrant(), r.ctx()));
    const bad = must(verifyStealthControlOp({ ...announcement(), stealthAddress: `0x${'1'.repeat(40)}` }));
    expect(await r.provider.use(h2, 'sweep.verify-control', bad, r.ctx())).toMatchObject({ ok: false, code: 'OPERATION_FAILED' });
    expect(await r.provider.use(h2, 'sweep.verify-control', spendOp(), r.ctx())).toMatchObject({ ok: false, code: 'HANDLE_CONSUMED' });
    const h3 = must(r.provider.acquire(spendGrant(), r.ctx()));
    r.clock.t = T0 + 60_000;
    expect(await r.provider.use(h3, 'sweep.verify-control', spendOp(), r.ctx({ deadlineMs: T0 + 10 ** 9 }))).toMatchObject({ ok: false, code: 'HANDLE_EXPIRED' });
  });

  it('never return key bytes', async () => {
    const r = rig();
    const h = must(r.provider.acquire(spendGrant(), r.ctx()));
    const res = await r.provider.use(h, 'sweep.verify-control', spendOp(), r.ctx());
    expect(JSON.stringify(res)).not.toMatch(/[0-9a-f]{64}/i);
    expect(JSON.stringify(res)).not.toContain(Buffer.from(fill(0x11)).toString('hex'));
  });
});

describe('vector parity and domain separation', () => {
  it('provider results equal direct calls for scheme1-001 and the invoice/receipt signers', async () => {
    const r = rig();
    const v = must(r.provider.acquire(viewGrant(), r.ctx()));
    const s = must(r.provider.acquire(signGrant(), r.ctx()));
    const directCheck = checkAnnouncement(announcement(), secretScalarFromBytes(VIEW), parseCompressedPoint(Uint8Array.from(Buffer.from(V1.spendingPublicKey.slice(2), 'hex'))));
    expect(await r.provider.use(v, VIEW_P, viewOp(), r.ctx())).toEqual({ ok: true, value: directCheck });
    const inv = invoice();
    const signed = await r.provider.use(s, 'invoice.sign', must(signInvoiceOp(inv)), r.ctx());
    expect(signed).toEqual({ ok: true, value: signInvoice(inv, SIGN) });
    const rec = await r.provider.use(s, 'receipt.sign', recOp(), r.ctx());
    expect(rec).toEqual({ ok: true, value: signReceipt(receiptFields() as never, SIGN) });
    expect(must(signed as never as ModuleResult<never>)).toBeDefined();
    const sig = (signed as { value: { signature: string } }).value.signature;
    expect(verifyInvoiceSignature((signed as unknown as { value: never }).value)).toBe(true);
    const receipt = (rec as { value: Record<string, unknown> }).value;
    expect(verifyReceipt(receipt)).toBe(true);
    expect(verifyReceipt({ ...receipt, signature: sig })).toBe(false);
    expect(RECEIPT_DOMAIN).not.toBe('GhostPay.Invoice.v1\0');
    expect(SIGNER_HEX).toBe(receipt.signerPublicKey);
  });
});

describe('guards', () => {
  it('BUSY on re-entrant use and recovers afterwards', async () => {
    const r = rig();
    const a = must(r.provider.acquire(viewGrant(), r.ctx()));
    const b = must(r.provider.acquire(viewGrant(), r.ctx()));
    let inner: Promise<unknown> | undefined;
    r.port.onRun = () => {
      delete r.port.onRun;
      inner = r.provider.use(b, VIEW_P, viewOp(), r.ctx());
    };
    expect(await r.provider.use(a, VIEW_P, viewOp(), r.ctx())).toMatchObject({ ok: true });
    expect(await inner).toEqual({ ok: false, code: 'BUSY', retryable: true });
    expect(await r.provider.use(b, VIEW_P, viewOp(), r.ctx())).toMatchObject({ ok: true });
  });

  it('HANDLE_LIMIT at 128 and a revoke frees a slot', () => {
    const r = rig();
    const hs = Array.from({ length: LIMITS.maxLiveHandles }, () => must(r.provider.acquire(viewGrant(), r.ctx())));
    expect(r.provider.acquire(viewGrant(), r.ctx())).toMatchObject({ ok: false, code: 'HANDLE_LIMIT' });
    r.provider.revoke(hs[0]);
    r.provider.revoke(hs[0]);
    expect(r.provider.acquire(viewGrant(), r.ctx())).toMatchObject({ ok: true });
  });

  it('validates the operation context on acquire and use', async () => {
    const r = rig();
    const bad = [
      null, {}, r.ctx({ operationId: '' }), r.ctx({ operationId: 'x'.repeat(129) }), r.ctx({ sessionEpoch: -1 }),
      r.ctx({ sessionEpoch: 1.5 }), r.ctx({ signal: {} as AbortSignal }), r.ctx({ deadlineMs: Number.NaN }),
      new Proxy({}, { get() { throw new Error('x'); } }),
    ];
    for (const c of bad) expect(r.provider.acquire(viewGrant(), c as never)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    const ac = new AbortController();
    ac.abort();
    expect(r.provider.acquire(viewGrant(), r.ctx({ signal: ac.signal }))).toMatchObject({ ok: false, code: 'ABORTED' });
    expect(r.provider.acquire(viewGrant(), r.ctx({ deadlineMs: T0 - 1 }))).toMatchObject({ ok: false, code: 'DEADLINE' });
    const h = must(r.provider.acquire(viewGrant(), r.ctx()));
    expect(await r.provider.use(h, VIEW_P, viewOp(), null as never)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(await r.provider.use(h, VIEW_P, viewOp(), r.ctx({ signal: ac.signal }))).toMatchObject({ ok: false, code: 'ABORTED' });
    expect(await r.provider.use(h, VIEW_P, viewOp(), r.ctx({ deadlineMs: T0 - 1 }))).toMatchObject({ ok: false, code: 'DEADLINE' });
    expect(await r.provider.use(h, VIEW_P, viewOp(), r.ctx({ sessionEpoch: 99 }))).toMatchObject({ ok: false, code: 'EPOCH_MISMATCH' });
    expect(await r.provider.use(h, VIEW_P, viewOp(), r.ctx())).toMatchObject({ ok: false, code: 'HANDLE_REVOKED' });
  });

  it('refuses hostile grants, wrong profile and stale session epoch', () => {
    const r = rig();
    const proxy = new Proxy({}, { ownKeys() { throw new Error('x'); } });
    expect(r.provider.acquire(proxy, r.ctx())).toMatchObject({ ok: false, code: 'INVALID_GRANT' });
    expect(r.provider.acquire(grant('view', [VIEW_P], T0 + 5000, 'other'), r.ctx())).toMatchObject({ ok: false, code: 'PROFILE_MISMATCH' });
    expect(r.provider.acquire(viewGrant(), r.ctx({ sessionEpoch: 7 }))).toMatchObject({ ok: false, code: 'EPOCH_MISMATCH' });
  });

  it('maps port failures to KEY_UNAVAILABLE and unknown operations to OPERATION_UNKNOWN', async () => {
    const r = rig();
    r.port.hidePublic = true;
    expect(r.provider.acquire(viewGrant(), r.ctx())).toMatchObject({ ok: false, code: 'KEY_UNAVAILABLE' });
    r.port.hidePublic = false;
    const h = must(r.provider.acquire(viewGrant(), r.ctx()));
    r.port.failLend = true;
    expect(await r.provider.use(h, VIEW_P, viewOp(), r.ctx())).toMatchObject({ ok: false, code: 'KEY_UNAVAILABLE' });
    r.port.failLend = false;
    const forged = Object.freeze({ role: 'view', purpose: VIEW_P, kind: 'check-announcement' });
    expect(await r.provider.use(h, VIEW_P, forged as never, r.ctx())).toMatchObject({ ok: false, code: 'OPERATION_UNKNOWN' });
    expect(await r.provider.use(h, VIEW_P, null as never, r.ctx())).toMatchObject({ ok: false, code: 'OPERATION_UNKNOWN' });
    // The view handle is bound to the spend public key it was granted with; losing it is an identity change.
    r.port.publicOverride = (role) => (role === 'spend' ? undefined : r.keys.publicKey(role));
    expect(await r.provider.use(h, VIEW_P, viewOp(), r.ctx())).toMatchObject({ ok: false, code: 'EPOCH_MISMATCH' });
  });

  it('refuses a handle issued by another provider and aborts/deadline during the run', async () => {
    const r = rig();
    const other = createKeyRoleProvider({ port: spy(boxed()), now: () => T0 });
    const foreign = must(other.acquire(viewGrant(), r.ctx()));
    expect(await r.provider.use(foreign, VIEW_P, viewOp(), r.ctx())).toMatchObject({ ok: false, code: 'HANDLE_UNKNOWN' });
    const h = must(r.provider.acquire(viewGrant(), r.ctx()));
    const ac = new AbortController();
    r.port.onRun = () => ac.abort();
    expect(await r.provider.use(h, VIEW_P, viewOp(), r.ctx({ signal: ac.signal }))).toMatchObject({ ok: false, code: 'ABORTED' });
    r.port.onRun = () => {
      r.clock.t += 20_000;
    };
    // A deadline passing during the run is a post-run (stale) outcome, not a retryable pre-run DEADLINE.
    expect(await r.provider.use(h, VIEW_P, viewOp(), r.ctx())).toMatchObject({ ok: false, code: 'STALE_RESULT' });
  });

  it('uses Date.now when no clock is injected and publishes its capability descriptor', () => {
    const keys = boxed();
    const p = createKeyRoleProvider({ port: keys });
    const ctx = { operationId: 'x', sessionEpoch: keys.epoch(), signal: new AbortController().signal, deadlineMs: Date.now() + 10_000 };
    expect(p.acquire({ version: 1, role: 'view', allowedPurposes: [VIEW_P], expiresAt: String(Date.now() + 60_000), profileScope: 'seller-main' }, ctx)).toMatchObject({ ok: true });
    const cap = p.capability();
    expect(cap).toMatchObject({
      schema: 'ghostpay.capability/v1', moduleId: 'P06', implementationVersion: '0.1.0', evidence: 'fixture-only',
      chainsAndAssets: [], requires: [], optionalPorts: [], limits: LIMITS,
      reveals: ['public-key-fingerprints', 'announcement-match-result', 'invoice-signature', 'receipt-signature'],
    });
    expect(Object.isFrozen(cap)).toBe(true);
  });
});
