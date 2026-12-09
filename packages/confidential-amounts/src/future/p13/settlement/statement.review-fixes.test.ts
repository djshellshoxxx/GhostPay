/**
 * M3 fix round (W-S): R1-SEC-08 (fee enforceability gate), R1-SEC-12 (bounded reads before copying), R1-SEC-13
 * (lock-time input-proof parse, distinct rng draws) and the R2-SC-3 reachability note for the statement JSON bound.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalize } from '@ghostpay/invoice-schema';
import { toResult } from '../errors.js';
import { seededBytes } from '../fixtures.testutil.js';
import { SecretAmount } from '../secret.js';
import { MAX_UINT256 } from '../units.js';
import { ct1Payment, ct1Pins, hexBytes } from './ct1-fixture.testutil.js';
import { protocolFixedTerms, sampleFeeTerms } from './fee-terms.js';
import { parseInputProof } from './input-proof.js';
import { LIMITS, type FeeTermsV1 } from './model.js';
import {
  buildSellerExpectation,
  checkCalldataBinding,
  decodePayerStatement,
  decodeSellerExpectation,
  lockPayerStatement,
  type LockPayerStatementInput,
} from './statement.js';

const codeOf = (fn: () => unknown): string => {
  const r = toResult(fn);
  return r.ok ? 'ok' : r.code;
};
const p = ct1Payment('seller-pays-1e6');
const deadline = BigInt(p.deadline);
const sha = (n: string): string => `sha256:${n.repeat(64)}`;
const kec = (n: string): string => `keccak256:${n.repeat(64)}`;
const sampled = (ratePpm: number): FeeTermsV1 => ({ ...protocolFixedTerms('seller_pays'), ratePpm, rateSource: 'sampled' });

function lockInput(over: Partial<LockPayerStatementInput> = {}, calls?: number[]): LockPayerStatementInput {
  const inner = seededBytes(5);
  return {
    invoiceDigest: kec('1'),
    invoiceExpiresAt: Number(deadline) + 1,
    feePolicy: 'seller_pays',
    assetDigest: sha('2'),
    planDigest: sha('3'),
    disclosureDigest: sha('4'),
    recordId: '00112233445566778899aabbccddeeff',
    pins: ct1Pins(0),
    payer: p.payer,
    stealth: p.stealth,
    amountHandle: p.amountHandle,
    inputProof: hexBytes(p.inputProof),
    amount: SecretAmount.from(BigInt(p.gross)),
    feeTerms: protocolFixedTerms('seller_pays'),
    deadline,
    maxBufferWei: BigInt(p.maxBufferWei),
    ephemeralPubKey: p.ephemeralPubKey,
    viewTag: p.viewTag,
    sessionEpoch: 3,
    nowSec: Number(deadline) - 100,
    rng: (n: number) => {
      calls?.push(n);
      return inner(n);
    },
    ...over,
  };
}

describe('R1-SEC-08: fee terms the protocol cannot enforce are refused at every statement boundary', () => {
  const RATES = [900, 2499, 2500, 2501, 3199];
  it('lockPayerStatement refuses sampled terms (including 2500) before any rng draw', () => {
    for (const r of RATES) {
      const calls: number[] = [];
      expect(codeOf(() => lockPayerStatement(lockInput({ feeTerms: sampled(r) }, calls))), String(r)).toBe('P13_FEE_UNSUPPORTED');
      expect(calls).toEqual([]);
    }
  });
  it('decodePayerStatement refuses a stored statement whose fee terms are sampled', () => {
    const { statement } = lockPayerStatement(lockInput());
    const stored = JSON.parse(canonicalize(statement)) as Record<string, unknown>;
    expect(codeOf(() => decodePayerStatement(stored))).toBe('ok');
    for (const r of RATES) {
      expect(codeOf(() => decodePayerStatement({ ...stored, feeTerms: sampled(r) })), String(r)).toBe('P13_FEE_UNSUPPORTED');
    }
  });
  it('buildSellerExpectation and decodeSellerExpectation refuse sampled terms', () => {
    const input = {
      pins: ct1Pins(0),
      invoiceDigest: kec('1'),
      stealth: p.stealth,
      ephemeralPubKey: p.ephemeralPubKey,
      viewTag: p.viewTag,
      feeTerms: protocolFixedTerms('seller_pays'),
    };
    const { expectation } = buildSellerExpectation(input);
    const stored = JSON.parse(canonicalize(expectation)) as Record<string, unknown>;
    expect(codeOf(() => decodeSellerExpectation(stored))).toBe('ok');
    for (const r of RATES) {
      expect(codeOf(() => buildSellerExpectation({ ...input, feeTerms: sampled(r) })), String(r)).toBe('P13_FEE_UNSUPPORTED');
      expect(codeOf(() => decodeSellerExpectation({ ...stored, feeTerms: sampled(r) })), String(r)).toBe('P13_FEE_UNSUPPORTED');
    }
  });
  it('sampled terms stay usable by the fee-terms model functions', () => {
    const t = sampleFeeTerms(SecretAmount.from(1_000_000n), 'seller_pays', seededBytes(3));
    expect(t.rateSource).toBe('sampled');
    expect(codeOf(() => lockPayerStatement(lockInput({ feeTerms: t })))).toBe('P13_FEE_UNSUPPORTED');
  });
});

/**
 * Counts `new Uint8Array(<typed array longer than max>)` copies made while `fn` runs, by swapping the global
 * constructor for a recording proxy. Arrays under test must be allocated before the swap.
 */
function copiesLongerThan(max: number, fn: () => void): number {
  const Real = globalThis.Uint8Array;
  let copies = 0;
  const spy = new Proxy(Real, {
    construct(target, args, newTarget): object {
      const a = args[0] as unknown;
      if (a instanceof Real && Reflect.get(Object.getPrototypeOf(Real.prototype) as object, 'length', a) > max) copies++;
      return Reflect.construct(target, args, newTarget === spy ? target : newTarget) as object;
    },
  });
  vi.stubGlobal('Uint8Array', spy);
  try {
    fn();
  } finally {
    vi.unstubAllGlobals();
  }
  return copies;
}

/** Reports a short `length` through an own getter while holding `real` bytes. */
class LyingLength extends Uint8Array {
  override get length(): number {
    return 3;
  }
}
class LyingHuge extends Uint8Array {
  override get length(): number {
    return 2 ** 30;
  }
}

describe('R1-SEC-12: oversize byte inputs are refused before they are copied', () => {
  const over = LIMITS.inputProofBytes + 1;
  const validProof = hexBytes(p.inputProof);
  const ex = { chainId: 31337, amountHandle: p.amountHandle };
  const { statement } = lockPayerStatement(lockInput());
  const tx = (): Record<string, unknown> => {
    const { nonce: _n, ...rest } = p.tx;
    void _n;
    const out: Record<string, unknown> = { ...rest };
    return structuredClone(out);
  };

  it('parseInputProof: an oversize array is refused with no copy', () => {
    const big = new Uint8Array(1 << 20);
    let code = '';
    expect(copiesLongerThan(LIMITS.inputProofBytes, () => (code = codeOf(() => parseInputProof(big, ex))))).toBe(0);
    expect(code).toBe('P13_RECORD_INVALID');
  });
  it('parseInputProof: a subclass whose length getter lies small is still judged by its real length', () => {
    const liar = new LyingLength(over);
    let code = '';
    expect(copiesLongerThan(LIMITS.inputProofBytes, () => (code = codeOf(() => parseInputProof(liar, ex))))).toBe(0);
    expect(code).toBe('P13_RECORD_INVALID');
  });
  it('parseInputProof: a valid proof inside a subclass that lies huge is judged by its real length', () => {
    const liar = new LyingHuge(validProof.buffer.slice(0) as ArrayBuffer);
    expect(liar.length).toBe(2 ** 30);
    expect(parseInputProof(liar, ex).handles).toEqual([p.amountHandle]);
  });
  it('parseInputProof: a non-typed-array that merely inherits the prototype is refused, never a TypeError', () => {
    expect(codeOf(() => parseInputProof(Object.create(Uint8Array.prototype), ex))).toBe('P13_RECORD_INVALID');
  });
  it('checkCalldataBinding: an oversize proof is refused with no copy', () => {
    for (const bytes of [new Uint8Array(1 << 20), new LyingLength(over)]) {
      let code = '';
      expect(copiesLongerThan(LIMITS.inputProofBytes, () => (code = codeOf(() => checkCalldataBinding(statement, tx(), bytes))))).toBe(0);
      expect(code).toBe('P13_RECORD_INVALID');
    }
    expect(codeOf(() => checkCalldataBinding(statement, tx(), Object.create(Uint8Array.prototype) as Uint8Array))).toBe('P13_RECORD_INVALID');
    expect(codeOf(() => checkCalldataBinding(statement, tx(), validProof))).toBe('ok');
  });
  it('lockPayerStatement: an oversize proof is refused with no copy and no rng call', () => {
    for (const bytes of [new Uint8Array(1 << 20), new LyingLength(over), Object.create(Uint8Array.prototype) as Uint8Array]) {
      const calls: number[] = [];
      let code = '';
      expect(copiesLongerThan(LIMITS.inputProofBytes, () => (code = codeOf(() => lockPayerStatement(lockInput({ inputProof: bytes }, calls)))))).toBe(0);
      expect(code).toBe('P13_RECORD_INVALID');
      expect(calls).toEqual([]);
    }
  });
});

describe('R1-SEC-13: lock-time input proof parse and distinct randomness', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('a proof that does not parse is refused before any rng draw', () => {
    const good = hexBytes(p.inputProof);
    const mut = (f: (b: Uint8Array) => void): Uint8Array => {
      const b = new Uint8Array(good);
      f(b);
      return b;
    };
    const cases: [string, Uint8Array][] = [
      ['garbage 9,9,9', new Uint8Array([9, 9, 9])],
      ['zero handles', mut((b) => (b[0] = 0))],
      ['bad extra data', mut((b) => (b[b.length - 1] = 1))],
      ['v byte', mut((b) => (b[2 + 32 + 64] = 26))],
      ['truncated', good.slice(0, good.length - 1)],
    ];
    for (const [name, inputProof] of cases) {
      const calls: number[] = [];
      expect(codeOf(() => lockPayerStatement(lockInput({ inputProof }, calls))), name).toBe('P13_RECORD_INVALID');
      expect(calls, name).toEqual([]);
    }
  });
  it('a well-formed proof for another handle is refused before any rng draw', () => {
    const other = ct1Payment('second-payer');
    const calls: number[] = [];
    expect(codeOf(() => lockPayerStatement(lockInput({ inputProof: hexBytes(other.inputProof) }, calls)))).toBe('P13_RECORD_INVALID');
    expect(calls).toEqual([]);
  });
  it('the four draws (nonce and three blindings) must be pairwise distinct', () => {
    const draws = [seededBytes(1)(32), seededBytes(2)(32), seededBytes(3)(32), seededBytes(4)(32)];
    const run = (pick: readonly number[]): string => {
      let k = 0;
      const rng = (): Uint8Array => new Uint8Array(draws[pick[k++] as number] as Uint8Array);
      return codeOf(() => lockPayerStatement(lockInput({ rng })));
    };
    expect(run([0, 1, 2, 3])).toBe('ok');
    for (let a = 0; a < 4; a++) {
      for (let b = a + 1; b < 4; b++) {
        const pick = [0, 1, 2, 3];
        pick[b] = a;
        expect(run(pick), `draw ${String(b)} repeats draw ${String(a)}`).toBe('P13_INTERNAL');
      }
    }
    expect(codeOf(() => lockPayerStatement(lockInput({ rng: (n: number) => new Uint8Array(n).fill(7) })))).toBe('P13_INTERNAL');
  });
});

describe('R2-SC-3: the statement JSON bound is defense in depth only', () => {
  it('the largest statement every field regex admits is far below LIMITS.statementJsonBytes', () => {
    const { statement } = lockPayerStatement(lockInput());
    const huge = MAX_UINT256.toString(10);
    const max = {
      ...JSON.parse(canonicalize(statement)),
      deadline: huge,
      maxBufferWei: huge,
      value: huge,
      sessionEpoch: Number.MAX_SAFE_INTEGER,
      lockedAt: Number.MAX_SAFE_INTEGER,
    } as Record<string, unknown>;
    const size = canonicalize(max).length;
    expect(size).toBeGreaterThan(1500);
    expect(size).toBeLessThan(LIMITS.statementJsonBytes / 8);
    expect(codeOf(() => decodePayerStatement(max))).toBe('ok');
  });
});
