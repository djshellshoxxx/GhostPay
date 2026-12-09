/**
 * M3 fix round 2 (W-S2): every caller byte input is read through the intrinsic Uint8Array helpers. A re-prototyped
 * BigInt64Array (whose copy would throw a raw TypeError) or Float64Array (whose copy silently succeeds and could carry
 * a valid proof) must give the documented P13 code at every entry point, and consume no randomness.
 */
import { describe, expect, it } from 'vitest';
import { toResult } from '../errors.js';
import { seededBytes } from '../fixtures.testutil.js';
import { SecretAmount } from '../secret.js';
import { ct1Payment, ct1Pins, hexBytes } from './ct1-fixture.testutil.js';
import { protocolFixedTerms } from './fee-terms.js';
import { parseInputProof } from './input-proof.js';
import {
  amountCommitment,
  checkCalldataBinding,
  decodeAuthorizedAmounts,
  lockPayerStatement,
  verifyCommitments,
  type LockPayerStatementInput,
} from './statement.js';

const codeOf = (fn: () => unknown): string => {
  const r = toResult(fn);
  return r.ok ? 'ok' : r.code;
};
/** Raw (non-P13) throws would surface here as the error name. */
const rawOf = (fn: () => unknown): string => {
  try {
    fn();
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? `raw:${(e as Error).name}`;
  }
};
const p = ct1Payment('seller-pays-1e6');
const validProof = hexBytes(p.inputProof);
const reprotoed = (a: BigInt64Array | Float64Array): Uint8Array => Object.setPrototypeOf(a, Uint8Array.prototype) as Uint8Array;
/** Fakes of a 32-byte (or proof-sized) Uint8Array; the Float64Array one carries the real byte values. */
const fakes = (bytes: Uint8Array): Uint8Array[] => [
  reprotoed(new BigInt64Array(bytes.length)),
  reprotoed(Float64Array.from(bytes)),
  reprotoed(new Float64Array(bytes.length)),
];

function lockInput(over: Partial<LockPayerStatementInput>, calls: number[]): LockPayerStatementInput {
  const inner = seededBytes(21);
  return {
    invoiceDigest: `keccak256:${'11'.repeat(32)}`,
    invoiceExpiresAt: Number(p.deadline) + 10,
    feePolicy: 'seller_pays',
    assetDigest: `sha256:${'22'.repeat(32)}`,
    planDigest: `sha256:${'33'.repeat(32)}`,
    disclosureDigest: `sha256:${'44'.repeat(32)}`,
    recordId: 'ab'.repeat(16),
    pins: ct1Pins(0),
    payer: p.payer,
    stealth: p.stealth,
    amountHandle: p.amountHandle,
    inputProof: validProof,
    amount: SecretAmount.from(BigInt(p.gross)),
    feeTerms: protocolFixedTerms('seller_pays'),
    deadline: BigInt(p.deadline),
    maxBufferWei: BigInt(p.maxBufferWei),
    ephemeralPubKey: p.ephemeralPubKey,
    viewTag: p.viewTag,
    sessionEpoch: 1,
    nowSec: 1_700_000_000,
    rng: (n: number) => {
      calls.push(n);
      return inner(n);
    },
    ...over,
  };
}
const locked = lockPayerStatement(lockInput({}, []));
const tx = (): Record<string, unknown> => {
  const rest = { ...(p.tx as unknown as Record<string, unknown>) };
  delete rest['nonce'];
  return rest;
};
const ex = { chainId: 31337, amountHandle: p.amountHandle };

describe('re-prototyped typed arrays give P13 codes, never a raw TypeError', () => {
  it('control: the genuine proof is accepted everywhere', () => {
    expect(codeOf(() => parseInputProof(validProof, ex))).toBe('ok');
    expect(codeOf(() => checkCalldataBinding(locked.statement, tx(), validProof))).toBe('ok');
    expect(codeOf(() => lockPayerStatement(lockInput({}, [])))).toBe('ok');
  });
  it('parseInputProof', () => {
    for (const fake of fakes(validProof)) expect(rawOf(() => parseInputProof(fake, ex))).toBe('P13_RECORD_INVALID');
  });
  it('checkCalldataBinding', () => {
    for (const fake of fakes(validProof)) {
      expect(rawOf(() => checkCalldataBinding(locked.statement, tx(), fake))).toBe('P13_RECORD_INVALID');
    }
  });
  it('lockPayerStatement input proof, with zero rng calls', () => {
    for (const fake of fakes(validProof)) {
      const calls: number[] = [];
      expect(rawOf(() => lockPayerStatement(lockInput({ inputProof: fake }, calls)))).toBe('P13_RECORD_INVALID');
      expect(calls).toEqual([]);
    }
  });
  it('decodeAuthorizedAmounts / verifyCommitments openings', () => {
    for (const k of ['gross', 'net', 'fee'] as const) {
      for (const fake of fakes(locked.amounts.openings[k])) {
        const amounts = { ...locked.amounts, openings: { ...locked.amounts.openings, [k]: fake } };
        expect(rawOf(() => decodeAuthorizedAmounts(amounts))).toBe('P13_RECORD_INVALID');
        expect(rawOf(() => verifyCommitments(locked.statement, amounts))).toBe('P13_RECORD_INVALID');
      }
    }
  });
  it('amountCommitment blinding', () => {
    for (const fake of fakes(new Uint8Array(32))) {
      expect(rawOf(() => amountCommitment('gross', locked.amounts.gross, fake))).toBe('P13_INTERNAL');
    }
  });
  it('rng draws (nonce and each blinding)', () => {
    for (let at = 0; at < 4; at++) {
      for (const make of fakes(new Uint8Array(32)).map((f) => () => f)) {
        const inner = seededBytes(3);
        let n = 0;
        const rng = (len: number): Uint8Array => (n++ === at ? make() : inner(len));
        expect(rawOf(() => lockPayerStatement(lockInput({ rng }, [])))).toBe('P13_INTERNAL');
      }
    }
  });
  it('a Float64Array rng draw carrying distinct non-zero bytes is still refused', () => {
    const inner = seededBytes(9);
    const rng = (n: number): Uint8Array => reprotoed(Float64Array.from(inner(n)));
    expect(rawOf(() => lockPayerStatement(lockInput({ rng }, [])))).toBe('P13_INTERNAL');
  });
});

describe('rng draws are non-zero and pairwise distinct', () => {
  const draw = (fill: number | null, at: number[]): ((n: number) => Uint8Array) => {
    const inner = seededBytes(4);
    let n = 0;
    return (len) => {
      const out = inner(len);
      return at.includes(n++) && fill !== null ? new Uint8Array(len).fill(fill) : out;
    };
  };
  it('refuses a zero nonce or a zero blinding (each of the four draws)', () => {
    for (let at = 0; at < 4; at++) {
      expect(rawOf(() => lockPayerStatement(lockInput({ rng: draw(0, [at]) }, [])))).toBe('P13_INTERNAL');
    }
  });
  it('control: any single non-zero constant draw still locks', () => {
    expect(rawOf(() => lockPayerStatement(lockInput({ rng: draw(7, [1]) }, [])))).toBe('ok');
  });
  it('refuses every pair of repeated draws', () => {
    for (let a = 0; a < 4; a++) {
      for (let b = a + 1; b < 4; b++) {
        expect(rawOf(() => lockPayerStatement(lockInput({ rng: draw(9, [a, b]) }, [])))).toBe('P13_INTERNAL');
      }
    }
  });
});
