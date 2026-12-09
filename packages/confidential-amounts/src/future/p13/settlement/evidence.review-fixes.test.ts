/**
 * M3 review-fix regressions for evidence.ts (R1-SEC-01, R1-SEC-03, R1-SEC-10, R2-TQ-5, R2-TQ-6, R2-SC-1) plus the evidence
 * key helper. Each test fails on the pre-fix code or kills the named mutant (see the commit message).
 */
import { describe, expect, it, vi } from 'vitest';
import { digestOf } from '../asset.js';
import { SecretAmount } from '../secret.js';
import { buildCase, expectNoLeak, type Case } from './evidence.testutil.js';
import { verifyPayerEvidence, verifySellerEvidence } from './evidence.js';
import { evidenceKeyDigest } from './evidence-key.js';
import { LIMITS } from './model.js';
import type { PayerSettlementStatementV1, SellerExpectationV1, SettlementPinsV1, SettlementReason, SettlementVerdict } from './model.js';

const hook = vi.hoisted(() => ({
  /** Called with the proof buffer `parseInputProof` receives (payer step 8, before its first await). */
  beforeParse: null as null | ((bytes: unknown) => void),
  /** When set, every `revealSecret` call returns this value instead of revealing (judge-forgery simulation). */
  forge: undefined as undefined | { readonly value: unknown },
}));
vi.mock('./input-proof.js', async (orig) => {
  const m = await orig<typeof import('./input-proof.js')>();
  return {
    ...m,
    parseInputProof: (bytes: unknown, expect: Parameters<typeof m.parseInputProof>[1]) => {
      hook.beforeParse?.(bytes);
      return m.parseInputProof(bytes, expect);
    },
  };
});
vi.mock('./secret-read.js', async (orig) => {
  const m = await orig<typeof import('./secret-read.js')>();
  return {
    ...m,
    revealSecret: (...args: Parameters<typeof m.revealSecret>): unknown => (hook.forge === undefined ? m.revealSecret(...args) : hook.forge.value),
  };
});

type Ev = ReturnType<Case['evidence']>;
type View = 'payer' | 'seller';
const BASE = 'seller-pays-1e6' as const;
const judge = (c: Case, view: View, ev: unknown): Promise<SettlementVerdict> => (view === 'payer' ? c.payer(ev) : c.seller(ev));
const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? 'other';
  }
};
/** A prototype-only fake: passes `instanceof SecretAmount` and reports itself live, but has no private slot. */
const protoFake = (reveal: () => unknown): object =>
  Object.defineProperties(Object.create(SecretAmount.prototype) as object, { reveal: { value: reveal }, disposed: { value: false } });
const lastDecryption = (ev: Ev): { value: unknown } => ev.decryptions[ev.decryptions.length - 1] as { value: unknown };

describe('R1-SEC-01: a decryption value is read only through the intrinsic brand-checked reveal', () => {
  const Sub = class extends (SecretAmount as unknown as new (v: bigint) => SecretAmount) {
    public override reveal<T>(): T {
      return 'delivered' as T;
    }
  };
  type Make = (ret: unknown, hit: () => void) => unknown;
  // [name, factory, seller reason, payer reason]
  const forgeries: Array<[string, Make, SettlementReason, SettlementReason]> = [
    [
      'prototype-only',
      (ret, hit) => protoFake(() => (hit(), ret)),
      'binding-mismatch',
      'binding-mismatch',
    ],
    [
      'get-trap proxy',
      (ret, hit) => new Proxy(SecretAmount.from(1n), { get: (t, k) => (k === 'reveal' ? () => (hit(), ret) : (Reflect.get(t, k) as unknown)) }),
      'binding-mismatch',
      'binding-mismatch',
    ],
    // A subclass instance carries a real private value: it is judged on that value and its override is ignored.
    ['subclass override', () => new Sub(1n), 'underpaid', 'conservation-mismatch'],
  ];

  for (const view of ['payer', 'seller'] as const) {
    it(`[${view}] a forged reveal is never called and never drives the verdict`, async () => {
      for (const [name, make, sellerReason, payerReason] of forgeries) {
        for (const ret of ['delivered', 'reverted', 'no-receipt', { amount: '123' }]) {
          const c = buildCase(BASE);
          const ev = c.evidence(view);
          let calls = 0;
          lastDecryption(ev).value = make(ret, () => (calls += 1));
          const v = await judge(c, view, ev);
          expect(calls, `${view} ${name}: foreign reveal was called`).toBe(0);
          expect(v.reason, `${view} ${name}`).toBe(view === 'seller' ? sellerReason : payerReason);
          expect(v.state).toBe('unknown');
          expect(v.retryable).toBe(false);
          expectNoLeak(v);
        }
      }
    });

    it(`[${view}] a forged value cannot turn a zero delivery into verified`, async () => {
      const c = buildCase('silent-zero-insufficient');
      expect(await judge(c, view, c.evidence(view))).toMatchObject({ state: 'unknown', reason: 'zero-delivery' });
      for (const slot of [0, 1]) {
        const ev = c.evidence(view);
        const target = ev.decryptions[Math.min(slot, ev.decryptions.length - 1)] as { value: unknown };
        target.value = protoFake(() => 'delivered');
        const v = await judge(c, view, ev);
        expect(v).toMatchObject({ state: 'unknown', reason: 'binding-mismatch', retryable: false });
      }
    });
  }

  it('the seller expected net is brand-checked: a forged net is refused before any reveal (no bisection oracle)', async () => {
    const c = buildCase(BASE);
    let calls = 0;
    const fake = protoFake(() => (calls += 1));
    expect(await codeOf(verifySellerEvidence(c.expectation, fake as SecretAmount, c.evidence('seller'), c.pins))).toBe('P13_RECORD_INVALID');
    const proxy = new Proxy(SecretAmount.from(5n), { get: (t, k) => (k === 'reveal' ? () => (calls += 1) : (Reflect.get(t, k) as unknown)) });
    expect(await codeOf(verifySellerEvidence(c.expectation, proxy, c.evidence('seller'), c.pins))).toBe('P13_RECORD_INVALID');
    expect(calls).toBe(0);
  });

  it('a disposed expected net is refused even when a subclass lies about `disposed`', async () => {
    const c = buildCase(BASE);
    const liar = new (class extends (SecretAmount as unknown as new (v: bigint) => SecretAmount) {
      public override get disposed(): boolean {
        return false;
      }
    })(5n);
    liar.dispose();
    expect(await codeOf(verifySellerEvidence(c.expectation, liar, c.evidence('seller'), c.pins))).toBe('P13_SECRET_DISPOSED');
  });

  describe('the judge result is whitelisted per view and finish never emits a reason outside the enum', () => {
    const forged: unknown[] = ['reverted', 'no-receipt', 'confirmations', 'ambiguous-logs', 'unverified-source', 'not-decrypted', 'reorged', { amount: '123' }, 42, undefined, null];
    const wrongView: Record<View, SettlementReason> = { payer: 'underpaid', seller: 'conservation-mismatch' };

    for (const view of ['payer', 'seller'] as const) {
      it(`[${view}] forged judge results surface as an unretryable binding-mismatch`, async () => {
        for (const value of [...forged, 'binding-mismatch' as unknown, wrongView[view]]) {
          const c = buildCase(BASE);
          const ev = c.evidence(view);
          // Payer: arm only once the commitments were verified (step 8 parses the proof before the judge runs).
          if (view === 'payer') hook.beforeParse = () => (hook.forge = { value });
          else hook.forge = { value };
          try {
            const v = await judge(c, view, ev);
            expect(v, `forged ${String(value)}`).toMatchObject({ state: 'unknown', reason: 'binding-mismatch', retryable: false });
            expect(v.checks.decryption).toBe('failed');
            expectNoLeak(v);
          } finally {
            hook.forge = undefined;
            hook.beforeParse = null;
          }
        }
      });
    }

    it('the legitimate judge reasons of each view pass the whitelist', async () => {
      const c = buildCase(BASE);
      const z = buildCase('silent-zero-insufficient');
      expect((await z.payer(z.evidence('payer'))).reason).toBe('zero-delivery');
      expect((await z.seller(z.evidence('seller'))).reason).toBe('zero-delivery');
      const ev = c.evidence('seller');
      (ev.decryptions[0] as { value: unknown }).value = SecretAmount.from(1n);
      expect((await c.seller(ev)).reason).toBe('underpaid');
      const pv = c.evidence('payer');
      (pv.decryptions[0] as { value: unknown }).value = SecretAmount.from(1n);
      expect((await c.payer(pv)).reason).toBe('conservation-mismatch');
    });
  });
});

describe('R1-SEC-03 (evidence half): the payer calldata binding runs before the reverted verdict', () => {
  it('a reverted payer->router transaction that is not the authorized call is binding-mismatch', async () => {
    const c = buildCase(BASE);
    const other = buildCase('fee-boundary-400'); // same payer and router, another payment
    expect(other.pins.router).toBe(c.pins.router);

    const foreign = other.evidence('payer');
    foreign.receipt!.status = 0;
    const f = await c.payer(foreign);
    expect(f).toMatchObject({ state: 'unknown', reason: 'binding-mismatch', retryable: false });
    expect(f.checks.calldata).toBe('failed');

    const garbage = c.evidence('payer');
    garbage.receipt!.status = 0;
    garbage.tx!.input = '0xdeadbeef';
    garbage.tx!.value = '999';
    delete garbage.proofBytes;
    const g = await c.payer(garbage);
    expect(g).toMatchObject({ state: 'unknown', reason: 'binding-mismatch' });
    expect(g.checks.calldata).toBe('failed');

    const missingProof = c.evidence('payer');
    missingProof.receipt!.status = 0;
    delete missingProof.proofBytes;
    expect((await c.payer(missingProof)).reason).toBe('binding-mismatch');

    const otherProof = c.evidence('payer');
    otherProof.receipt!.status = 0;
    otherProof.proofBytes![5] = otherProof.proofBytes![5]! ^ 1;
    expect((await c.payer(otherProof)).reason).toBe('binding-mismatch');
  });

  it('the authorized call itself, reverted, is reverted and shows that the binding ran', async () => {
    const c = buildCase(BASE);
    const own = c.evidence('payer');
    own.receipt!.status = 0;
    const r = await c.payer(own);
    expect(r).toMatchObject({ state: 'reverted', reason: 'reverted', retryable: false });
    expect(r.checks).toEqual({
      receipt: 'failed',
      calldata: 'ok',
      announcement: 'not-run',
      symbolic: 'not-run',
      inputProof: 'not-run',
      decryption: 'not-run',
      finality: 'not-run',
    });
    expectNoLeak(r);
  });

  it('the seller view has no calldata and keeps judging a reverted receipt as reverted', async () => {
    const other = buildCase('fee-boundary-400');
    const s = other.evidence('seller');
    s.receipt!.status = 0;
    expect(await other.seller(s)).toMatchObject({ state: 'reverted', reason: 'reverted' });
  });
});

describe('R1-SEC-10: a secret disposed while the payer verification is in flight is a local error, not a verdict', () => {
  it('gross disposed during the await throws P13_SECRET_DISPOSED', async () => {
    const c = buildCase(BASE);
    const pending = c.payer(c.evidence('payer'));
    c.amounts.gross.dispose();
    expect(await codeOf(pending)).toBe('P13_SECRET_DISPOSED');
  });

  it('a decryption value disposed during the await throws P13_SECRET_DISPOSED (t and h)', async () => {
    for (const slot of [0, 1]) {
      const c = buildCase(BASE);
      const ev = c.evidence('payer');
      const pending = c.payer(ev);
      (ev.decryptions[slot]!.value as SecretAmount).dispose();
      expect(await codeOf(pending), `decryption ${slot}`).toBe('P13_SECRET_DISPOSED');
    }
  });

  it('the local error wins over an evidence verdict that would not have read the amounts', async () => {
    const c = buildCase(BASE);
    const ev = c.evidence('payer');
    ev.chain.headNumber = ev.receipt!.blockNumber; // would be retryable `confirmations`
    const pending = c.payer(ev);
    c.amounts.net.dispose();
    // `net` is not read by the judge: the verdict is unaffected
    expect((await pending).reason).toBe('confirmations');
    const c2 = buildCase(BASE);
    const ev2 = c2.evidence('payer');
    ev2.chain.headNumber = ev2.receipt!.blockNumber;
    const pending2 = c2.payer(ev2);
    c2.amounts.gross.dispose();
    expect(await codeOf(pending2)).toBe('P13_SECRET_DISPOSED');
  });

  it('a value already disposed when the call starts is still a hostile-evidence verdict (binding-mismatch)', async () => {
    const c = buildCase(BASE);
    const ev = c.evidence('payer');
    (ev.decryptions[0]!.value as SecretAmount).dispose();
    expect(await c.payer(ev)).toMatchObject({ state: 'unknown', reason: 'binding-mismatch', retryable: false });
  });

  it('gross disposed before the call keeps throwing at entry', async () => {
    const c = buildCase(BASE);
    c.amounts.gross.dispose();
    expect(await codeOf(c.payer(c.evidence('payer')))).toBe('P13_SECRET_DISPOSED');
  });

  it('the seller view never yields before it judges (expected net disposed afterwards cannot change the verdict)', async () => {
    const c = buildCase(BASE);
    const net = SecretAmount.from(c.expectedNet);
    const pending = c.seller(c.evidence('seller'), net);
    net.dispose();
    expect((await pending).reason).toBe('delivered');
  });
});

describe('evidence key helper', () => {
  it('the verdict key is evidenceKeyDigest(chainId, txHash), byte-identical to the inline derivation', async () => {
    const c = buildCase(BASE);
    const txHash = c.p.receipt.transactionHash.toLowerCase();
    for (const view of ['payer', 'seller'] as const) {
      const v = await judge(c, view, c.evidence(view));
      expect(v.evidenceKeyDigest).toBe(evidenceKeyDigest(c.pins.chainId, txHash));
      expect(v.evidenceKeyDigest).toBe(digestOf({ chainId: c.pins.chainId, txHash }));
    }
    const mixed = c.evidence('payer');
    mixed.receipt!.transactionHash = `0x${txHash.slice(2).toUpperCase()}`;
    mixed.tx!.hash = mixed.receipt!.transactionHash;
    expect((await c.payer(mixed)).evidenceKeyDigest).toBe(evidenceKeyDigest(c.pins.chainId, txHash));
  });
});

describe('R2-TQ-5: the proof bytes are copied at snapshot time', () => {
  it('a mutation of the caller buffer between the calldata check and parsing cannot change the verdict', async () => {
    const c = buildCase(BASE);
    const ev = c.evidence('payer');
    const buf = ev.proofBytes!;
    let sawCallerBuffer: boolean | undefined;
    hook.beforeParse = (b) => {
      sawCallerBuffer = b === buf;
      buf[0] = 0xff;
    };
    try {
      const v = await c.payer(ev);
      expect(sawCallerBuffer).toBe(false);
      expect(v.state).toBe('verified');
    } finally {
      hook.beforeParse = null;
    }
  });
});

describe('R2-TQ-6: every pinned field of the statement or expectation is compared with the pins', () => {
  const fields: Record<View, readonly string[]> = {
    payer: ['chainId', 'router', 'token', 'announcer', 'feeRecipient'],
    seller: ['chainId', 'router', 'token', 'announcer'],
  };
  // The other chain the protocol allows; the statement's amount handle must carry the chain id in bytes 22..29.
  const OTHER_CHAIN = 11155111;
  const withChain = (handle: string): string => `${handle.slice(0, 2 + 22 * 2)}${OTHER_CHAIN.toString(16).padStart(16, '0')}${handle.slice(2 + 30 * 2)}`;
  const forge = (view: View, base: Record<string, unknown>, field: string): Record<string, unknown> => ({
    ...base,
    [field]: field === 'chainId' ? OTHER_CHAIN : `0x${'77'.repeat(20)}`,
    ...(field === 'chainId' && view === 'payer' ? { amountHandle: withChain(base['amountHandle'] as string) } : {}),
  });

  for (const view of ['payer', 'seller'] as const) {
    for (const field of fields[view]) {
      it(`[${view}] a forged ${field} with a matching pinsDigest is P13_MANIFEST_MISMATCH`, async () => {
        const c = buildCase(BASE);
        const base: Record<string, unknown> = { ...(view === 'payer' ? c.statement : c.expectation) };
        expect(await codeOf(judge(c, view, c.evidence(view)))).toBe('ok');
        const forged = forge(view, base, field);
        const code = await codeOf(
          view === 'payer'
            ? verifyPayerEvidence(forged as unknown as PayerSettlementStatementV1, c.amounts, c.evidence('payer'), c.pins)
            : verifySellerEvidence(forged as unknown as SellerExpectationV1, SecretAmount.from(c.expectedNet), c.evidence('seller'), c.pins),
        );
        expect(code).toBe('P13_MANIFEST_MISMATCH');
      });
    }
  }
});

describe('R2-SC-1: a direct confidentialTransfer to the token (no router call) is binding-mismatch', () => {
  for (const view of ['payer', 'seller'] as const) {
    it(`[${view}] the transaction does not target the pinned router`, async () => {
      const c = buildCase(BASE);
      const ev = c.evidence(view);
      ev.tx!.to = c.pins.token;
      ev.receipt!.to = c.pins.token;
      ev.receipt!.logs = ev.receipt!.logs.filter((l) => l.address.toLowerCase() === c.pins.token);
      const v = await judge(c, view, ev);
      expect(v).toMatchObject({ state: 'unknown', reason: 'binding-mismatch', retryable: false });
      expect(v.checks.receipt).toBe('failed');
      expect(v.checks.announcement).toBe('not-run');
      if (view === 'payer') expect(v.checks.calldata).toBe('not-run');
      expectNoLeak(v);
    });
  }
});

describe('R2-1: the seller expectation is bound to the pins through pinsDigest alone', () => {
  // The seller expectation has no feeRecipient, executor or inputVerification field, so the digest is the only binding
  // for them: dropping `ex.pinsDigest === settlementPinsDigest(p)` must make these pass (mutant killed).
  const variants: Array<[string, (p: SettlementPinsV1) => SettlementPinsV1]> = [
    ['executor', (p) => ({ ...p, executor: null })],
    ['inputVerification', (p) => ({ ...p, inputVerification: null })],
    ['provenance', (p) => ({ ...p, provenance: 'reviewed' })],
    ['feeRecipient', (p) => ({ ...p, feeRecipient: `0x${'77'.repeat(20)}` })],
  ];
  for (const [name, change] of variants) {
    it(`other ${name} with every compared field equal is P13_MANIFEST_MISMATCH`, async () => {
      const c = buildCase(BASE);
      const other = change(c.pins);
      expect(other).not.toEqual(c.pins);
      expect([other.chainId, other.router, other.token, other.announcer]).toEqual([c.pins.chainId, c.pins.router, c.pins.token, c.pins.announcer]);
      expect(await codeOf(verifySellerEvidence(c.expectation, SecretAmount.from(c.expectedNet), c.evidence('seller'), c.pins))).toBe('ok');
      expect(await codeOf(verifySellerEvidence(c.expectation, SecretAmount.from(c.expectedNet), c.evidence('seller'), other))).toBe('P13_MANIFEST_MISMATCH');
    });
  }
});

describe('R2-2: proofBytes is accepted only as a genuine Uint8Array (intrinsic length and copy)', () => {
  const asUint8 = <T extends object>(v: T): Uint8Array => Object.setPrototypeOf(v, Uint8Array.prototype) as Uint8Array;
  // None of these is a genuine Uint8Array. The Float64Array, Uint16Array and Proxy carriers hold the proof's byte values,
  // so an element-wise copy would reproduce the authorized proof; the BigInt64Array (zeros) and the fake do not.
  const carriers: Array<[string, (proof: Uint8Array) => unknown]> = [
    ['re-prototyped BigInt64Array', (p) => asUint8(new BigInt64Array(p.length))],
    ['re-prototyped Float64Array', (p) => asUint8(Float64Array.from(p))],
    ['re-prototyped Uint16Array', (p) => asUint8(Uint16Array.from(p))],
    ['Proxy over the real proof', (p) => new Proxy(p, {})],
    ['prototype-only fake', () => Object.create(Uint8Array.prototype) as object],
  ];
  for (const [name, make] of carriers) {
    it(`${name}: payer is binding-mismatch (never a throw), seller never reads it`, async () => {
      const c = buildCase(BASE);
      const pev = c.evidence('payer');
      pev.proofBytes = make(pev.proofBytes!) as Uint8Array;
      const pv = await c.payer(pev);
      expect(pv).toMatchObject({ state: 'unknown', reason: 'binding-mismatch', retryable: false });
      expect(pv.checks.calldata).toBe('failed');
      expectNoLeak(pv);
      const sev = c.evidence('seller');
      (sev as { proofBytes?: unknown }).proofBytes = make(c.evidence('payer').proofBytes!);
      expect(await codeOf(c.seller(sev))).toBe('ok');
    });
  }

  // Not decisive for read-versus-ignore: intrinsic tag and length reads run no Proxy trap. It pins the security
  // property instead: the seller view runs no caller code on proofBytes (no ordinary property access, no iteration).
  it('the seller view runs no caller code on proofBytes (every Proxy trap counted)', async () => {
    const c = buildCase(BASE);
    let traps = 0;
    const counting = new Proxy(c.evidence('payer').proofBytes!, {
      get: (t, k): unknown => (traps++, Reflect.get(t, k) as unknown),
      has: (t, k) => (traps++, Reflect.has(t, k)),
      ownKeys: (t) => (traps++, Reflect.ownKeys(t)),
      getOwnPropertyDescriptor: (t, k) => (traps++, Reflect.getOwnPropertyDescriptor(t, k)),
      getPrototypeOf: (t) => (traps++, Reflect.getPrototypeOf(t)),
      set: (t, k, v) => (traps++, Reflect.set(t, k, v)),
      defineProperty: (t, k, d) => (traps++, Reflect.defineProperty(t, k, d)),
      deleteProperty: (t, k) => (traps++, Reflect.deleteProperty(t, k)),
      isExtensible: (t) => (traps++, Reflect.isExtensible(t)),
      preventExtensions: (t) => (traps++, Reflect.preventExtensions(t)),
      setPrototypeOf: (t, pr) => (traps++, Reflect.setPrototypeOf(t, pr)),
      // `apply` and `construct` are the other two of the 13 traps; they only fire for a function target, and the
      // target here is a Uint8Array (not callable), so they cannot apply and are not installed.
    });
    const sev = c.evidence('seller');
    (sev as { proofBytes?: unknown }).proofBytes = counting;
    expect(await codeOf(c.seller(sev))).toBe('ok');
    expect(traps).toBe(0);
  });

  it('a genuine Uint8Array subclass with a lying length is copied by its intrinsic length', async () => {
    const c = buildCase(BASE);
    const ev = c.evidence('payer');
    class Liar extends Uint8Array {
      public override get length(): number {
        return 0;
      }
    }
    ev.proofBytes = new Liar(ev.proofBytes!);
    expect((await c.payer(ev)).reason).toBe('delivered');
  });

  it('keeps the 1..LIMITS.inputProofBytes bound', async () => {
    for (const len of [0, LIMITS.inputProofBytes + 1]) {
      const c = buildCase(BASE);
      const ev = c.evidence('payer');
      ev.proofBytes = new Uint8Array(len);
      expect((await c.payer(ev)).reason).toBe('binding-mismatch');
    }
  });
});
