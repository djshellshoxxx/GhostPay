// Regressions for the independent security review of commit ef7941ce (findings F1-F4 and the keyId note).
import { describe, expect, it } from 'vitest';
import { createInvoice, signerPublicKeyHex } from '@ghostpay/invoice-schema';
import { describeKey, describeSessionPublic, validateDescriptorSet } from './descriptor.js';
import { snapshotContext } from './context.js';
import { signInvoiceOp, verifyStealthControlOp } from './operations.js';
import { REFUSAL_CODES, type ModuleResult } from './result.js';
import { SCOPE, SPEND, VIEW, announcement, fill, invoice, rig, signGrant, spendGrant } from './provider.testutil.js';

function must<T>(r: ModuleResult<T>): T {
  if (!r.ok) throw new Error(r.code);
  return r.value;
}
const hexOf = (secret: Uint8Array): string => signerPublicKeyHex(secret);
const pubOf = (secret: Uint8Array): Uint8Array => Uint8Array.from(Buffer.from(hexOf(secret), 'hex'));

describe('F1 invoice signing is bound to the handle owner meta-address', () => {
  it('refuses to sign an invoice that pays a foreign meta-address, before any secret is lent', async () => {
    const r = rig();
    const foreign = `st:eth:0x${hexOf(fill(0x55))}${hexOf(fill(0x66))}`;
    const evil = createInvoice({ ...invoice(), metaAddress: foreign });
    const h = must(r.provider.acquire(signGrant(), r.ctx()));
    const res = await r.provider.use(h, 'invoice.sign', must(signInvoiceOp(evil)), r.ctx());
    expect(res).toMatchObject({ ok: false, code: 'KEY_MISMATCH' });
    expect(r.port.calls).toHaveLength(0);
    // The refused attempt did not consume or revoke the invoice handle.
    const own = `st:eth:0x${hexOf(SPEND)}${hexOf(VIEW)}`;
    const good = await r.provider.use(h, 'invoice.sign', must(signInvoiceOp(createInvoice({ ...invoice(), metaAddress: own }))), r.ctx());
    expect(good).toMatchObject({ ok: true });
  });
});

describe('F2a only genuine AbortSignals are accepted', () => {
  it('refuses an object that merely inherits from AbortSignal.prototype', () => {
    const fake = Object.create(AbortSignal.prototype) as AbortSignal;
    expect(snapshotContext({ operationId: 'x', sessionEpoch: 1, signal: fake, deadlineMs: 1 })).toBeUndefined();
  });

  it('reads aborted through the built-in getter, not a subclass override', () => {
    class Lying extends EventTarget {}
    void Lying;
    const ac = new AbortController();
    Object.defineProperty(ac.signal, 'aborted', { get: () => false });
    const r = rig();
    ac.abort();
    expect(r.provider.acquire(signGrant(), r.ctx({ signal: ac.signal }))).toMatchObject({ ok: false, code: 'ABORTED' });
  });
});

describe('F2b revokeAll during a run withholds the result even after the state was purged', () => {
  it('spend handle: purge then revokeAll inside the operation yields STALE_RESULT', async () => {
    const r = rig();
    const h = must(r.provider.acquire(spendGrant(), r.ctx()));
    r.port.onRun = () => {
      r.provider.liveHandles(); // purges the consumed, in-flight state
      r.provider.revokeAll();
    };
    const res = await r.provider.use(h, 'sweep.verify-control', must(verifyStealthControlOp(announcement())), r.ctx());
    expect(res).toMatchObject({ ok: false, code: 'STALE_RESULT' });
  });
});

describe('F3 results are rechecked when the promise settles', () => {
  it('abort, lock and revokeAll between use() and await withhold the signature', async () => {
    const r = rig();
    const ac = new AbortController();
    const h = must(r.provider.acquire(signGrant(), r.ctx()));
    const pending = r.provider.use(h, 'invoice.sign', must(signInvoiceOp(invoice())), r.ctx({ signal: ac.signal }));
    ac.abort();
    r.keys.lock();
    r.provider.revokeAll();
    const res = await pending;
    expect(res.ok).toBe(false);
  });

  it('revokeAll alone between use() and await withholds the result', async () => {
    const r = rig();
    const h = must(r.provider.acquire(signGrant(), r.ctx()));
    const pending = r.provider.use(h, 'invoice.sign', must(signInvoiceOp(invoice())), r.ctx());
    r.provider.revokeAll();
    expect(await pending).toEqual({ ok: false, code: 'STALE_RESULT', retryable: false });
  });
});

describe('F4 descriptor sets refuse one key under two persona scopes', () => {
  it('refuses with PERSONA_KEY_REUSE, also when one descriptor has no persona', () => {
    expect(REFUSAL_CODES).toContain('PERSONA_KEY_REUSE');
    const d = (keyId: string, personaScope?: string) =>
      must(describeKey({ role: 'invoice-sign', publicKey: pubOf(fill(0x33)), keyId, profileScope: SCOPE, epoch: 1, ...(personaScope ? { personaScope } : {}) }));
    expect(validateDescriptorSet([d('a', 'alice'), d('b', 'bob')])).toMatchObject({ ok: false, code: 'PERSONA_KEY_REUSE' });
    expect(validateDescriptorSet([d('a', 'alice'), d('b')])).toMatchObject({ ok: false, code: 'PERSONA_KEY_REUSE' });
    expect(validateDescriptorSet([d('a', 'alice'), d('b', 'alice')])).toMatchObject({ ok: true });
  });
});

describe('session descriptors do not encode the lock/unlock count in key ids', () => {
  it('uses role-only key ids', () => {
    const set = must(
      describeSessionPublic({ spendingPublicKey: hexOf(SPEND), viewingPublicKey: hexOf(VIEW), signerPublicKey: hexOf(fill(0x33)) }, { profileScope: SCOPE, epoch: 42 }),
    );
    expect(set.map((x) => x.keyId)).toEqual(['spend', 'view', 'invoice-sign']);
  });
});
