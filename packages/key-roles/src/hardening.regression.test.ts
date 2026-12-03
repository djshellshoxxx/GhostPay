// Regressions for the independent bug hunt of commit ef7941ce (IDs H01-H20 and suspicions S1-S7 in the P06
// requirement matrix). Each test asserts the contract; all failed against ef7941ce or d41aa0da before the repair.
import { describe, expect, it } from 'vitest';
import { CURVE_ORDER } from '@ghostpay/core-crypto';
import { signerPublicKeyHex } from '@ghostpay/invoice-schema';
import { createBoxedKeyMaterial } from './boxedPort.js';
import { describeKey, serializeDescriptor, validateDescriptorSet, type KeyDescriptorV1 } from './descriptor.js';
import { snapshotRecord } from './grant.js';
import * as api from './index.js';
import { checkAnnouncementOp, signInvoiceOp, verifyStealthControlOp } from './operations.js';
import type { KeyMaterialPort } from './port.js';
import { createKeyRoleProvider } from './provider.js';
import { refuse, type ModuleResult, type RefusalCode } from './result.js';
import { SINGLE_USE_ROLES } from './roles.js';
import {
  SCOPE, SIGN, SPEND, T0, VIEW, announcement, invoice, rig, signGrant, spendGrant, viewGrant,
} from './provider.testutil.js';

const pubOf = (secret: Uint8Array): Uint8Array => Uint8Array.from(Buffer.from(signerPublicKeyHex(secret), 'hex'));

function must<T>(r: ModuleResult<T>): T {
  if (!r.ok) throw new Error(r.code);
  return r.value;
}
const throwing = (): never => {
  throw new Error('boom');
};
const hostile = (): object =>
  new Proxy({}, { get: throwing, getPrototypeOf: throwing, ownKeys: throwing, getOwnPropertyDescriptor: throwing, has: throwing });
const VIEW_P = 'scan.check-announcement';
const retryableOf = (code: RefusalCode): boolean => (refuse(code) as { retryable: boolean }).retryable;
const SPEND_P = 'sweep.verify-control';

/** A port whose lend is replaced; everything else delegates to the boxed reference port. */
function portWith(lend: KeyMaterialPort['lend']): { port: KeyMaterialPort; r: ReturnType<typeof rig> } {
  const r = rig();
  const inner = r.keys;
  return {
    r,
    port: { profileScope: inner.profileScope, epoch: () => inner.epoch(), publicKey: (x) => inner.publicKey(x), lend },
  };
}

describe('H01-H03 the injected clock fails closed', () => {
  it.each([NaN, Infinity, -1, 1.5, '1800000000000', 10n, undefined])('acquire refuses when now() returns %s', (bad) => {
    const r = rig();
    const p = createKeyRoleProvider({ port: r.port, now: () => bad as number });
    expect(p.acquire(spendGrant(), r.ctx())).toMatchObject({ ok: false, code: 'INTERNAL' });
  });

  it('use refuses when now() turns invalid after acquire, before any secret is lent', async () => {
    const r = rig();
    let c = T0;
    const p = createKeyRoleProvider({ port: r.port, now: () => c });
    const h = must(p.acquire(viewGrant(), r.ctx()));
    c = NaN;
    expect(await p.use(h, VIEW_P, must(checkAnnouncementOp(announcement())), r.ctx())).toMatchObject({ ok: false });
    expect(r.port.calls).toHaveLength(0);
  });

  it('a clock that throws refuses with INTERNAL', () => {
    const r = rig();
    const p = createKeyRoleProvider({ port: r.port, now: throwing });
    expect(p.acquire(viewGrant(), r.ctx())).toMatchObject({ ok: false, code: 'INTERNAL' });
  });
});

describe('H04/H14 operation factories read hostile input once and never throw', () => {
  it('H04 hostile or revoked option proxies refuse with INVALID_INPUT', () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const bad of [hostile(), revoked.proxy, { ignoreViewTag: true, extra: 1 }, { ignoreViewTag: 'yes' }, 5]) {
      expect(checkAnnouncementOp(announcement(), bad as never)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
      expect(verifyStealthControlOp(announcement(), bad as never)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    }
    expect(checkAnnouncementOp(announcement(), {})).toMatchObject({ ok: true });
  });

  it('H14 an invoice getter is read at most once and its first value decides', () => {
    const inv = invoice() as unknown as Record<string, unknown>;
    const o = { ...inv };
    let n = 0;
    Object.defineProperty(o, 'fiat', {
      get() {
        n += 1;
        return { currency: 'USD', minorUnits: n === 1 ? 'BAD' : '99999' };
      },
      enumerable: true,
    });
    expect(signInvoiceOp(o)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(n).toBeLessThanOrEqual(1);
  });

  it('S6 malformed announcements refuse at creation, so a single-use spend handle is never burned', () => {
    const bad = [
      { ...announcement(), stealthAddress: '0x1234' },
      { ...announcement(), ephemeralPublicKey: `0x04${'1'.repeat(64)}` },
      { ...announcement(), ephemeralPublicKey: `0x02${'f'.repeat(64)}` },
      { ...announcement(), metadata: '0x' },
      { ...announcement(), metadata: '0x2' },
    ];
    for (const a of bad) {
      expect(verifyStealthControlOp(a)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
      expect(checkAnnouncementOp(a)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    }
  });
});

describe('H05 descriptor serialization validates first', () => {
  it('returns a refusal for invalid or hostile input instead of throwing', () => {
    for (const bad of [null, hostile(), { version: 1 }, 7]) {
      expect(serializeDescriptor(bad as never)).toMatchObject({ ok: false });
    }
    const d = must(describeKey({ role: 'view', publicKey: pubOf(VIEW), keyId: 'v', profileScope: SCOPE, epoch: 1 }));
    expect(serializeDescriptor(d)).toMatchObject({ ok: true });
  });
});

describe('H06/H10/H13 key-material port contract violations', () => {
  it('H06 a lend that never runs the operation but returns data is refused', async () => {
    const { port, r } = portWith((() => ({ controlled: true, stealthAddress: '0x00' })) as never);
    const p = createKeyRoleProvider({ port, now: () => r.clock.t });
    const res = await p.use(must(p.acquire(spendGrant(), r.ctx())), SPEND_P, must(verifyStealthControlOp(announcement())), r.ctx());
    expect(res).toMatchObject({ ok: false, code: 'KEY_UNAVAILABLE' });
  });

  it('H10 a lend that returns nothing reports a port failure, not SECRET_IN_RESULT', async () => {
    const { port, r } = portWith((() => undefined) as never);
    const p = createKeyRoleProvider({ port, now: () => r.clock.t });
    const res = await p.use(must(p.acquire(viewGrant(), r.ctx())), VIEW_P, must(checkAnnouncementOp(announcement())), r.ctx());
    expect(res).toMatchObject({ ok: false, code: 'KEY_UNAVAILABLE' });
  });

  it('H13 a lend that calls the operation twice runs it once and is refused', async () => {
    let runs = 0;
    const { port, r } = portWith(((roles, fn) => {
      const inner = r.keys;
      try {
        inner.lend(roles, (s) => {
          runs += 1;
          return fn(s);
        });
      } catch {
        // ignored on purpose: a hostile port swallowing errors
      }
      return inner.lend(roles, (s) => {
        runs += 1;
        return fn(s);
      });
    }));
    const p = createKeyRoleProvider({ port, now: () => r.clock.t });
    const res = await p.use(must(p.acquire(signGrant(), r.ctx())), 'invoice.sign', must(signInvoiceOp(invoice())), r.ctx());
    expect(res).toMatchObject({ ok: false, code: 'INTERNAL' });
    expect(runs).toBe(2); // the port called back twice; the provider's second callback refused before signing
  });

  it('a lend that substitutes its own result for the operation result is refused', async () => {
    const { port, r } = portWith(((roles, fn) => {
      r.keys.lend(roles, fn);
      return { matches: false };
    }) as KeyMaterialPort['lend']);
    const p = createKeyRoleProvider({ port, now: () => r.clock.t });
    const res = await p.use(must(p.acquire(viewGrant(), r.ctx())), VIEW_P, must(checkAnnouncementOp(announcement())), r.ctx());
    expect(res).toMatchObject({ ok: false, code: 'INTERNAL' });
  });
});

describe('H07-H09 public keys reported by the port', () => {
  it('H07 malformed public keys refuse with KEY_UNAVAILABLE', () => {
    for (const bad of [new Uint8Array(0), new Uint8Array(33), new Uint8Array(65).fill(4), 'abc', null]) {
      const r = rig();
      r.port.publicOverride = () => bad as never;
      expect(r.provider.acquire(viewGrant(), r.ctx())).toMatchObject({ ok: false, code: 'KEY_UNAVAILABLE' });
    }
  });

  it('H08 the same or negated key reported for two roles refuses with ROLE_KEY_REUSE', () => {
    const r = rig();
    const spend = must({ ok: true, value: r.keys.publicKey('spend') }) as Uint8Array;
    r.port.publicOverride = () => Uint8Array.from(spend);
    expect(r.provider.acquire(spendGrant(), r.ctx())).toMatchObject({ ok: false, code: 'ROLE_KEY_REUSE' });
    const negated = Uint8Array.from(spend);
    negated[0] = negated[0] === 2 ? 3 : 2;
    r.port.publicOverride = (role) => (role === 'view' ? negated : r.keys.publicKey(role));
    expect(r.provider.acquire(viewGrant(), r.ctx())).toMatchObject({ ok: false, code: 'ROLE_KEY_REUSE' });
  });

  it('H09 a throwing publicKey refuses with KEY_UNAVAILABLE on acquire', () => {
    const r = rig();
    r.port.publicOverride = throwing;
    expect(r.provider.acquire(viewGrant(), r.ctx())).toMatchObject({ ok: false, code: 'KEY_UNAVAILABLE' });
  });
});

describe('H11/H12/S1 shared tables and retry semantics', () => {
  it('H11 exported role tables are frozen', () => {
    expect(Object.isFrozen(SINGLE_USE_ROLES)).toBe(true);
  });

  it('S1 the scope RegExp is not exported', () => {
    expect('SCOPE_ID_RE' in api).toBe(false);
  });

  it('H12 refusals after keys, lock or authority changed are never retryable; only pre-run capacity/time ones are', () => {
    expect(retryableOf('STALE_RESULT')).toBe(false);
    expect(retryableOf('EPOCH_MISMATCH')).toBe(false);
    expect(retryableOf('KEY_UNAVAILABLE')).toBe(false);
    for (const code of ['BUSY', 'HANDLE_LIMIT', 'DEADLINE'] as const) expect(retryableOf(code)).toBe(true);
  });

  it('a deadline that passes during a spend operation is STALE_RESULT (not retryable), not DEADLINE', async () => {
    const r = rig();
    const h = must(r.provider.acquire(spendGrant(), r.ctx()));
    r.port.onRun = () => {
      r.clock.t += 20_000;
    };
    const res = await r.provider.use(h, SPEND_P, must(verifyStealthControlOp(announcement())), r.ctx({ deadlineMs: T0 + 10_000 }));
    expect(res).toEqual({ ok: false, code: 'STALE_RESULT', retryable: false });
  });
});

describe('H20 handle expiry is rechecked after the operation', () => {
  it('withholds the value when the handle expires during the run', async () => {
    const r = rig();
    const h = must(r.provider.acquire(spendGrant(), r.ctx({ deadlineMs: T0 + 1_000_000 })));
    r.port.onRun = () => {
      r.clock.t = T0 + 120_000;
    };
    const res = await r.provider.use(h, SPEND_P, must(verifyStealthControlOp(announcement())), r.ctx({ deadlineMs: T0 + 1_000_000 }));
    expect(res).toMatchObject({ ok: false, code: 'STALE_RESULT' });
  });
});

describe('S2/S4/S5/S7 input strictness', () => {
  it('S2 snapshotRecord refuses non-enumerable own properties', () => {
    const o = {};
    Object.defineProperty(o, 'a', { value: 1, enumerable: false });
    expect(snapshotRecord(o, ['a'])).toBeUndefined();
  });

  it('S5 the reference port refuses a key and its negation across roles (view = n - spend reveals spend)', () => {
    const neg = (CURVE_ORDER - BigInt(`0x${Buffer.from(SPEND).toString('hex')}`)).toString(16).padStart(64, '0');
    const negBytes = Uint8Array.from(Buffer.from(neg, 'hex'));
    expect(
      createBoxedKeyMaterial({ spendingSecret: SPEND, viewingSecret: negBytes, signingSecret: SIGN, profileScope: SCOPE }),
    ).toMatchObject({ ok: false, code: 'ROLE_KEY_REUSE' });
  });

  it('S5 descriptor sets refuse the same x-coordinate under two roles', () => {
    const spendPub = pubOf(SPEND);
    const negated = Uint8Array.from(spendPub);
    negated[0] = negated[0] === 2 ? 3 : 2;
    const a = must(describeKey({ role: 'spend', publicKey: spendPub, keyId: 's', profileScope: SCOPE, epoch: 1 }));
    const b = must(describeKey({ role: 'view', publicKey: negated, keyId: 'v', profileScope: SCOPE, epoch: 1 }));
    expect(validateDescriptorSet([a, b] as KeyDescriptorV1[])).toMatchObject({ ok: false, code: 'ROLE_KEY_REUSE' });
  });

  it('S7 results whose arrays carry extra properties are refused, not silently trimmed', async () => {
    const extra = Object.assign([1], { leak: 'x' });
    const { port, r } = portWith(((roles, fn) => r.keys.lend(roles, (s) => (fn(s), extra))) as KeyMaterialPort['lend']);
    const p = createKeyRoleProvider({ port, now: () => r.clock.t });
    const res = await p.use(must(p.acquire(viewGrant(), r.ctx())), VIEW_P, must(checkAnnouncementOp(announcement())), r.ctx());
    expect(res).toMatchObject({ ok: false });
  });
});
