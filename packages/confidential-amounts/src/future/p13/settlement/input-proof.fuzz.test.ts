import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { P13Error } from '../errors.js';
import { ct1Fixture, ct1Payment, ct1Pins, deploymentIndexOf, hexBytes, type Ct1FixturePayment } from './ct1-fixture.testutil.js';
import { parseInputProof, verifyInputAttestation, type ParsedInputProof } from './input-proof.js';

// Fuzzing of the input proof boundary against the SPEC (section 4), with an independent in-test model of the layout
// rule (`modelAccepts`). Positives are the 7 real fhEVM-mock proofs (mock signer keys: code-path qualification only).
// Every fc.assert has an explicit seed.

const LABELS: Ct1FixturePayment['label'][] = [
  'seller-pays-1e6', 'payer-pays-net-1e6', 'fee-boundary-400', 'zero-fee-399', 'silent-zero-insufficient', 'second-payer', 'other-router-token',
];
const CHAIN = 31337;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HALF_N = N >> 1n;
const toHex = (b: Uint8Array): string => `0x${Buffer.from(b).toString('hex')}`;
const big = (b: Uint8Array, from: number, to: number): bigint => BigInt(toHex(b.slice(from, to)));
const labelArb = fc.constantFrom(...LABELS);

function fixtureOf(label: Ct1FixturePayment['label']): {
  readonly bytes: Uint8Array;
  readonly expect: { chainId: number; amountHandle: string };
  readonly ctx: { payer: string; router: string; chainId: number };
  readonly pins: ReturnType<typeof ct1Pins>;
} {
  const p = ct1Payment(label);
  const dep = ct1Fixture().deployments[deploymentIndexOf(label)] as { router: string };
  return {
    bytes: hexBytes(p.inputProof),
    expect: { chainId: CHAIN, amountHandle: p.amountHandle },
    ctx: { payer: p.payer.toLowerCase(), router: dep.router.toLowerCase(), chainId: CHAIN },
    pins: ct1Pins(deploymentIndexOf(label)),
  };
}

/** Independent model of spec section 4: does the layout rule accept `b` for `expect`? */
function modelAccepts(b: Uint8Array, expectHandle: string): boolean {
  if (b.length < 2 || b.length > 4096) return false;
  const h = b[0] as number;
  const s = b[1] as number;
  if (h !== 1 || s < 1 || s > 32) return false;
  if (b.length !== 2 + 32 * h + 65 * s + 1) return false;
  if (b[b.length - 1] !== 0) return false;
  const hd = b.slice(2, 34);
  if (hd[31] !== 0 || hd[30] !== 5 || big(hd, 22, 30) !== BigInt(CHAIN) || (hd[21] as number) >= h) return false;
  if (toHex(hd) !== expectHandle) return false;
  const seen = new Set<string>();
  for (let i = 0; i < s; i++) {
    const o = 34 + 65 * i;
    const v = b[o + 64] as number;
    const r = big(b, o, o + 32);
    const sv = big(b, o + 32, o + 64);
    if ((v !== 27 && v !== 28) || r <= 0n || r >= N || sv <= 0n || sv > HALF_N) return false;
    seen.add(toHex(b.slice(o, o + 65)));
  }
  return seen.size === s;
}

/** Decisive control, evaluated once per fixture: the unmutated real proof is parsed and attested `ok`. */
const controlMemo = new Map<string, Promise<'ok' | 'failed' | 'unpinned' | 'pin-stale'>>();
function control(label: Ct1FixturePayment['label']): Promise<'ok' | 'failed' | 'unpinned' | 'pin-stale'> {
  let p = controlMemo.get(label);
  if (p === undefined) {
    const fx = fixtureOf(label);
    p = verifyInputAttestation(parseInputProof(fx.bytes, fx.expect), fx.ctx, fx.pins);
    controlMemo.set(label, p);
  }
  return p;
}

function refusal(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
}
/** The only acceptable failure: P13Error, code P13_RECORD_INVALID, fixed message with no hex echo. */
function expectRefused(err: unknown): void {
  expect(err).toBeInstanceOf(P13Error);
  expect((err as P13Error).code).toBe('P13_RECORD_INVALID');
  expect((err as P13Error).message).not.toMatch(/0x|[0-9a-f]{12}/i);
}

describe('input proof fuzz: parseInputProof never throws anything but a P13_RECORD_INVALID P13Error', () => {
  const FIX = fixtureOf('seller-pays-1e6');

  const SEED = 130401;
  it(`arbitrary bytes up to 5000 long (seed ${SEED})`, () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 5000 }), (bytes) => {
        const r = refusal(() => parseInputProof(bytes, FIX.expect));
        expect(r !== undefined).toBe(!modelAccepts(bytes, FIX.expect.amountHandle));
        if (r !== undefined) expectRefused(r);
      }),
      { seed: SEED, numRuns: 4000 },
    );
  });

  const SEED2 = 130402;
  it(`arbitrary bytes with a plausible header and exact length reach the deeper rules (seed ${SEED2})`, () => {
    const body = fc.integer({ min: 0, max: 34 }).chain((s) =>
      fc
        .tuple(fc.uint8Array({ minLength: 32, maxLength: 32 }), fc.uint8Array({ minLength: 65 * s, maxLength: 65 * s }), fc.constantFrom(0, 0, 0, 1, 255))
        .map(([hd, sigs, extra]) => Uint8Array.from([1, s, ...hd, ...sigs, extra])),
    );
    let deep = 0;
    fc.assert(
      fc.property(body, (bytes) => {
        const r = refusal(() => parseInputProof(bytes, FIX.expect));
        expect(r !== undefined).toBe(!modelAccepts(bytes, FIX.expect.amountHandle));
        if (r !== undefined) expectRefused(r);
        if (bytes[1] !== 0 && (bytes[1] as number) <= 32 && bytes[bytes.length - 1] === 0) deep++;
      }),
      { seed: SEED2, numRuns: 2000 },
    );
    expect(deep).toBeGreaterThan(100);
  });

  const SEED3 = 130403;
  it(`non-Uint8Array inputs and arbitrary expectations are refused the same way (seed ${SEED3})`, () => {
    const notBytes = fc.oneof(
      fc.anything(),
      fc.uint8Array({ maxLength: 120 }).map((b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)),
      fc.uint8Array({ maxLength: 120 }).map((b) => Array.from(b)),
      fc.uint8Array({ maxLength: 120 }).map((b) => new DataView(b.buffer, b.byteOffset, b.byteLength)),
      fc.uint8Array({ maxLength: 120 }).map((b) => new Uint16Array(b)),
      fc.uint8Array({ maxLength: 120 }).map((b) => toHex(b)),
    );
    fc.assert(
      fc.property(notBytes, fc.anything(), (bytes, expectArg) => {
        expectRefused(refusal(() => parseInputProof(bytes, FIX.expect)));
        expectRefused(refusal(() => parseInputProof(FIX.bytes.slice(), expectArg as { chainId: number; amountHandle: string })));
      }),
      { seed: SEED3, numRuns: 1500 },
    );
    // decisive control: the real proof passes with the same expectation
    expect(() => parseInputProof(FIX.bytes, FIX.expect)).not.toThrow();
    expect(() => parseInputProof(Buffer.from(FIX.bytes), FIX.expect)).not.toThrow();
  });

  const SEED4 = 130404;
  it(`well-formed random proofs parse to exactly their bytes; each single violation is refused (seed ${SEED4})`, () => {
    const sigArb = fc
      .tuple(fc.uint8Array({ minLength: 32, maxLength: 32 }), fc.uint8Array({ minLength: 32, maxLength: 32 }), fc.constantFrom(27, 28))
      .filter(([r, s]) => {
        const rv = BigInt(toHex(r));
        const sv = BigInt(toHex(s));
        return rv > 0n && rv < N && sv > 0n && sv <= HALF_N;
      })
      .map(([r, s, v]) => Uint8Array.from([...r, ...s, v]));
    const proofArb = fc.tuple(fc.uint8Array({ minLength: 21, maxLength: 21 }), fc.array(sigArb, { minLength: 1, maxLength: 32 })).map(([tail, sigs]) => {
      const handle = Uint8Array.from([...tail, 0, ...hexBytes(CHAIN.toString(16).padStart(16, '0')), 5, 0]);
      return { handle, sigs, bytes: Uint8Array.from([1, sigs.length, ...handle, ...sigs.flatMap((s) => [...s]), 0]) };
    });
    fc.assert(
      fc.property(proofArb, fc.nat(), fc.integer({ min: 1, max: 255 }), ({ handle, sigs, bytes }, posSeed, delta) => {
        const expectArg = { chainId: CHAIN, amountHandle: toHex(handle) };
        fc.pre(new Set(sigs.map(toHex)).size === sigs.length);
        const ok = parseInputProof(bytes, expectArg);
        expect(ok.handles).toEqual([toHex(handle)]);
        expect(ok.signatures).toEqual(sigs.map(toHex));
        expect(ok.extraData).toBe('0x00');
        const edit = (f: (b: Uint8Array) => void): Uint8Array => {
          const c = bytes.slice();
          f(c);
          return c;
        };
        const sigAt = 34 + 65 * (posSeed % sigs.length);
        const bad: Uint8Array[] = [
          edit((c) => (c[0] = 2)),
          edit((c) => (c[0] = 0)),
          edit((c) => (c[1] = 0)),
          edit((c) => (c[1] = 33)),
          edit((c) => (c[c.length - 1] = 1)),
          edit((c) => (c[sigAt + 64] = [0, 1, 26, 29, 255][posSeed % 5] as number)),
          edit((c) => c.fill(0, sigAt, sigAt + 32)), // r = 0
          edit((c) => c.set(hexBytes(N.toString(16)), sigAt)), // r = n
          edit((c) => c.fill(0, sigAt + 32, sigAt + 64)), // s = 0
          edit((c) => c.set(hexBytes((HALF_N + 1n).toString(16).padStart(64, '0')), sigAt + 32)), // high s
          Uint8Array.from([...bytes, 0]),
          bytes.slice(0, bytes.length - 1),
          Uint8Array.from([...bytes.slice(0, sigAt), ...bytes.slice(sigAt + 1)]),
          Uint8Array.from([...bytes.slice(0, sigAt), delta, ...bytes.slice(sigAt)]),
        ];
        for (const b of bad) {
          expect(modelAccepts(b, expectArg.amountHandle)).toBe(false);
          expectRefused(refusal(() => parseInputProof(b, expectArg)));
        }
        // R2-TQ-3: handle metadata edits are judged with the expected handle set to the MUTATED handle, so only the
        // version, type, chain and index checks (not the handle-equality check) can refuse them.
        const metaEdits: Uint8Array[] = [
          edit((c) => (c[2 + 31] = 1)),
          edit((c) => (c[2 + 30] = 4)),
          edit((c) => (c[2 + 21] = 1)),
          edit((c) => (c[2 + 29] = (c[2 + 29] as number) ^ delta)),
        ];
        for (const b of metaEdits) {
          const mutatedHandle = toHex(b.slice(2, 34));
          expect(modelAccepts(b, mutatedHandle)).toBe(false);
          const err = refusal(() => parseInputProof(b, { chainId: CHAIN, amountHandle: mutatedHandle }));
          expectRefused(err);
          expect((err as P13Error).message).toBe('invalid handle');
        }
        // wrong expectation about the same bytes
        expectRefused(refusal(() => parseInputProof(bytes, { chainId: CHAIN + 1, amountHandle: toHex(handle) })));
        const otherHandle = toHex(edit((c) => (c[2] = (c[2] as number) ^ delta)).slice(2, 34));
        expectRefused(refusal(() => parseInputProof(bytes, { chainId: CHAIN, amountHandle: otherHandle })));
        // two identical signatures are refused, two different ones are accepted (decisive control)
        const dup = Uint8Array.from([1, 2, ...handle, ...sigs[0]!, ...sigs[0]!, 0]);
        expectRefused(refusal(() => parseInputProof(dup, expectArg)));
      }),
      { seed: SEED4, numRuns: 400 },
    );
  });
});

describe('input proof fuzz: structured mutations of the 7 real fixture proofs', () => {
  type Kind = 'flip' | 'insert' | 'delete' | 'truncate' | 'append' | 'swap';
  const kindArb = fc.constantFrom<Kind>('flip', 'insert', 'delete', 'truncate', 'append', 'swap');

  function mutate(base: Uint8Array, kind: Kind, pos: number, pos2: number, byte: number, extra: Uint8Array): Uint8Array {
    const n = base.length;
    const i = pos % n;
    switch (kind) {
      case 'flip': {
        const c = base.slice();
        c[i] = (c[i] as number) ^ (1 + (byte % 255));
        return c;
      }
      case 'insert':
        return Uint8Array.from([...base.slice(0, i), byte, ...base.slice(i)]);
      case 'delete':
        return Uint8Array.from([...base.slice(0, i), ...base.slice(i + 1)]);
      case 'truncate':
        return base.slice(0, i);
      case 'append':
        return Uint8Array.from([...base, ...extra]);
      case 'swap': {
        // swap two bytes inside the signature region (bytes 34..98)
        const c = base.slice();
        const a = 34 + (pos % 65);
        const b = 34 + (pos2 % 65);
        const t = c[a] as number;
        c[a] = c[b] as number;
        c[b] = t;
        return c;
      }
    }
  }

  const SEED = 130411;
  it(`every mutation of a real proof is refused, accepted-but-not-attested, or an identical no-op (seed ${SEED})`, async () => {
    const stats = { noop: 0, refused: 0, parsedButUnattested: 0 };
    await fc.assert(
      fc.asyncProperty(labelArb, kindArb, fc.nat(), fc.nat(), fc.nat(255), fc.uint8Array({ minLength: 1, maxLength: 30 }), async (label, kind, pos, pos2, byte, extra) => {
        const fx = fixtureOf(label);
        // decisive control: the unmutated proof is accepted and attested
        const base = parseInputProof(fx.bytes, fx.expect);
        expect(await control(label)).toBe('ok');
        const m = mutate(fx.bytes, kind, pos, pos2, byte, extra);
        const same = Buffer.from(m).equals(Buffer.from(fx.bytes));
        const err = refusal(() => parseInputProof(m, fx.expect));
        expect(err !== undefined).toBe(!modelAccepts(m, fx.expect.amountHandle));
        if (same) {
          expect(err).toBeUndefined();
          expect(parseInputProof(m, fx.expect)).toEqual(base);
          stats.noop++;
          return;
        }
        if (err !== undefined) {
          expectRefused(err);
          stats.refused++;
          return;
        }
        // The layout rule cannot see a different (still well-formed) signature; the attestation must.
        const parsed = parseInputProof(m, fx.expect);
        expect(parsed).not.toEqual(base);
        expect(await verifyInputAttestation(parsed, fx.ctx, fx.pins)).not.toBe('ok');
        stats.parsedButUnattested++;
      }),
      { seed: SEED, numRuns: 1000 },
    );
    expect(stats.refused).toBeGreaterThan(300);
    expect(stats.parsedButUnattested).toBeGreaterThan(50);
    expect(stats.noop).toBeGreaterThan(0);
  });

  it('every single-byte flip of every real proof, exhaustively: refused or unattested, never a second accepted proof', async () => {
    for (const label of LABELS) {
      const fx = fixtureOf(label);
      const base = parseInputProof(fx.bytes, fx.expect);
      for (let i = 0; i < fx.bytes.length; i++) {
        const m = fx.bytes.slice();
        m[i] = (m[i] as number) ^ 0x01;
        const err = refusal(() => parseInputProof(m, fx.expect));
        expect(err !== undefined, `${label}@${i}`).toBe(!modelAccepts(m, fx.expect.amountHandle));
        if (err !== undefined) {
          expectRefused(err);
          continue;
        }
        expect(i, `${label}@${i} parsed but is outside the signature`).toBeGreaterThanOrEqual(34);
        expect(i).toBeLessThan(99);
        expect(await verifyInputAttestation(parseInputProof(m, fx.expect), fx.ctx, fx.pins)).not.toBe('ok');
        expect(base.signatures[0]).not.toBe(parseInputProof(m, fx.expect).signatures[0]);
      }
    }
  });
});

describe('input proof fuzz: verifyInputAttestation on random signatures', () => {
  const sigHexArb = fc
    .tuple(fc.uint8Array({ minLength: 32, maxLength: 32 }), fc.uint8Array({ minLength: 32, maxLength: 32 }), fc.constantFrom(27, 28))
    .map(([r, s, v]) => {
      const sc = s.slice();
      sc[0] = (sc[0] as number) & 0x7f; // keep s well below n/2
      return toHex(Uint8Array.from([...r, ...sc, v]));
    });

  const SEED = 130421;
  it(`random 65-byte low-s signatures under the real fixture domain never attest (seed ${SEED})`, async () => {
    await fc.assert(
      fc.asyncProperty(labelArb, fc.array(sigHexArb, { minLength: 1, maxLength: 32 }), fc.boolean(), async (label, sigs, withReal) => {
        const fx = fixtureOf(label);
        const real = parseInputProof(fx.bytes, fx.expect);
        expect(await control(label)).toBe('ok'); // decisive control
        const distinct = [...new Set(sigs)];
        const signatures = withReal ? [...real.signatures, ...distinct].slice(0, 32) : distinct;
        const parsed: ParsedInputProof = { handles: real.handles, signatures, extraData: '0x00' };
        const res = await verifyInputAttestation(parsed, fx.ctx, fx.pins);
        // withReal: every signature must recover to a pinned signer, so random companions still fail it
        expect(res).toBe('failed');
      }),
      { seed: SEED, numRuns: 250 },
    );
  });

  const SEED2 = 130422;
  it(`the real signature attests only for its own payer, router, chain and handle (seed ${SEED2})`, async () => {
    const addrArb = fc.uint8Array({ minLength: 20, maxLength: 20 }).map(toHex);
    await fc.assert(
      fc.asyncProperty(labelArb, addrArb, addrArb, fc.integer({ min: 1, max: 2 ** 40 }), fc.uint8Array({ minLength: 21, maxLength: 21 }), async (label, payer, router, chain, tail) => {
        const fx = fixtureOf(label);
        const real = parseInputProof(fx.bytes, fx.expect);
        expect(await control(label)).toBe('ok');
        fc.pre(payer !== fx.ctx.payer && router !== fx.ctx.router && chain !== CHAIN);
        expect(await verifyInputAttestation(real, { ...fx.ctx, payer }, fx.pins)).toBe('failed');
        expect(await verifyInputAttestation(real, { ...fx.ctx, router }, fx.pins)).toBe('failed');
        expect(await verifyInputAttestation(real, { ...fx.ctx, chainId: chain }, fx.pins)).toBe('failed');
        const otherHandle = toHex(Uint8Array.from([...tail, 0, ...hexBytes(CHAIN.toString(16).padStart(16, '0')), 5, 0]));
        fc.pre(otherHandle !== real.handles[0]);
        expect(await verifyInputAttestation({ ...real, handles: [otherHandle] }, fx.ctx, fx.pins)).toBe('failed');
      }),
      { seed: SEED2, numRuns: 120 },
    );
  });
});

describe('input proof fuzz: the caller buffer after parse', () => {
  const SEED = 130431;
  it(`mutating or refilling the caller buffer after parse never changes the result (seed ${SEED})`, () => {
    fc.assert(
      fc.property(labelArb, fc.uint8Array({ minLength: 100, maxLength: 100 }), fc.nat(99), (label, noise, at) => {
        const fx = fixtureOf(label);
        const buf = fx.bytes.slice();
        const parsed = parseInputProof(buf, fx.expect);
        const snapshot = JSON.stringify(parsed);
        buf.set(noise);
        buf[at] = 0xff;
        expect(JSON.stringify(parsed)).toBe(snapshot);
        expect(parseInputProof(fx.bytes, fx.expect)).toEqual(parsed);
        // a refused buffer stays refused after later edits, and a later edit cannot make the earlier call throw
        const err = refusal(() => parseInputProof(buf, fx.expect));
        expect(err !== undefined).toBe(!modelAccepts(buf, fx.expect.amountHandle));
        // the result is not backed by the caller's memory: even a view over a larger shared ArrayBuffer is copied
        const shared = new Uint8Array(new ArrayBuffer(300));
        shared.set(fx.bytes, 100);
        const view = shared.subarray(100, 200);
        const fromView = parseInputProof(view, fx.expect);
        shared.fill(0xaa);
        expect(fromView).toEqual(parseInputProof(fx.bytes, fx.expect));
      }),
      { seed: SEED, numRuns: 300 },
    );
  });

  const SEED2 = 130432;
  it(`a hostile Uint8Array subclass cannot make the parsed result differ from its real contents (seed ${SEED2})`, () => {
    class Hostile extends Uint8Array {
      public reads = 0;
      public override get length(): number {
        this.reads++;
        return this.reads % 2 === 0 ? 0 : 4096;
      }
    }
    fc.assert(
      fc.property(labelArb, (label) => {
        const fx = fixtureOf(label);
        const h = new Hostile(fx.bytes);
        // the subclass lies about `length`; typed-array copy reads internal slots, so the parse sees the real bytes
        const parsed = parseInputProof(h, fx.expect);
        expect(parsed).toEqual(parseInputProof(fx.bytes, fx.expect));
      }),
      { seed: SEED2, numRuns: 7 },
    );
  });
});
