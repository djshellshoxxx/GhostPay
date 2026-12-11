import { describe, expect, it } from 'vitest';
import {
  PoolCircuitError,
  SNARK_SCALAR_FIELD,
  toVerifierCalldata,
  type SnarkjsProof,
} from '../src/index.js';

const BN254_Q = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;

const validProof = (): SnarkjsProof => ({
  pi_a: ['1', '2', '1'],
  pi_b: [['3', '4'], ['5', '6'], ['1', '0']],
  pi_c: ['7', '8', '1'],
});

function errorCode(fn: () => unknown): string {
  try {
    fn();
    return 'NO_THROW';
  } catch (err) {
    if (err instanceof PoolCircuitError) return err.code;
    return `RAW:${err instanceof Error ? err.name : typeof err}`;
  }
}

describe('toVerifierCalldata hardening and field fuzz', () => {
  it('rejects coordinates >= BN254 base field, leading zeros, and non-canonical shapes as PoolCircuitError', () => {
    expect(errorCode(() => toVerifierCalldata({ ...validProof(), pi_a: [BN254_Q.toString(), '2', '1'] }, ['1'], 1))).toBe('NOT_FIELD');
    expect(errorCode(() => toVerifierCalldata({ ...validProof(), pi_b: [[BN254_Q.toString(), '4'], ['5', '6'], ['1', '0']] }, ['1'], 1))).toBe('NOT_FIELD');
    expect(errorCode(() => toVerifierCalldata({ ...validProof(), pi_c: ['7', (BN254_Q + 1n).toString(), '1'] }, ['1'], 1))).toBe('NOT_FIELD');

    for (const badCoord of ['01', '00', '+1', '-1', ' 1', '1 ']) {
      expect(errorCode(() => toVerifierCalldata({ ...validProof(), pi_a: [badCoord, '2', '1'] }, ['1'], 1))).toBe('BAD_PROOF_SHAPE');
    }
    expect(errorCode(() => toVerifierCalldata({ ...validProof(), pi_a: ['1', '2', '1'] }, ['01'], 1))).toBe('NOT_FIELD');

    // Non-object / array / string / sparse proof or publicSignals shapes must never throw raw TypeError.
    expect(errorCode(() => toVerifierCalldata(null as never, ['1'], 1))).toBe('BAD_PROOF_SHAPE');
    expect(errorCode(() => toVerifierCalldata([] as never, ['1'], 1))).toBe('BAD_PROOF_SHAPE');
    expect(errorCode(() => toVerifierCalldata(validProof(), '1234' as never, 4))).toBe('BAD_PROOF_SHAPE');
    // eslint-disable-next-line no-sparse-arrays
    expect(errorCode(() => toVerifierCalldata(validProof(), [, '1'] as unknown as string[], 2))).toBe('BAD_PROOF_SHAPE');
    // eslint-disable-next-line no-sparse-arrays
    expect(errorCode(() => toVerifierCalldata({ ...validProof(), pi_a: [, '2', '1'] as unknown as string[] }, ['1'], 1))).toBe('BAD_PROOF_SHAPE');
    expect(errorCode(() => toVerifierCalldata(validProof(), ['1'], -1))).toBe('BAD_PROOF_SHAPE');
    expect(errorCode(() => toVerifierCalldata({ ...validProof(), pi_b: [undefined as never, ['5', '6'], ['1', '0']] }, ['1'], 1))).toBe('BAD_PROOF_SHAPE');

    // Class instances, inherited prototype fields, accessors, and revoked proxies must fail as BAD_PROOF_SHAPE.
    expect(errorCode(() => toVerifierCalldata(new Map() as never, ['1'], 1))).toBe('BAD_PROOF_SHAPE');
    expect(errorCode(() => toVerifierCalldata(Object.assign(Object.create(validProof()) as object, {}) as never, ['1'], 1))).toBe('BAD_PROOF_SHAPE');
    const getterProof = validProof();
    Object.defineProperty(getterProof, 'pi_a', { enumerable: true, get() { throw new Error('boom'); } });
    expect(errorCode(() => toVerifierCalldata(getterProof, ['1'], 1))).toBe('BAD_PROOF_SHAPE');
    const getterSigs = ['1'];
    Object.defineProperty(getterSigs, '0', { enumerable: true, get() { return '1'; } });
    expect(errorCode(() => toVerifierCalldata(validProof(), getterSigs, 1))).toBe('BAD_PROOF_SHAPE');
    const rev = Proxy.revocable(validProof(), {});
    rev.revoke();
    expect(errorCode(() => toVerifierCalldata(rev.proxy, ['1'], 1))).toBe('BAD_PROOF_SHAPE');
  });

  it('accepts boundary < BN254 base field coords and < scalar field signals while rejecting >= bounds across 2,000 cases', () => {
    let s = 0x9e3779b9;
    const next = (): number => {
      s = (Math.imul(s ^ (s >>> 15), 0x85ebca6b) >>> 0);
      return s;
    };
    const next256 = (): bigint => {
      let acc = 0n;
      for (let w = 0; w < 8; w += 1) acc = (acc << 32n) | BigInt(next());
      return acc;
    };
    const c = toVerifierCalldata(
      {
        pi_a: ['0', (BN254_Q - 1n).toString(), '1'],
        pi_b: [['1', (BN254_Q - 1n).toString()], [(BN254_Q - 2n).toString(), '0'], ['1', '0']],
        pi_c: ['0', '1', '1'],
      },
      ['0', (SNARK_SCALAR_FIELD - 1n).toString()],
      2,
    );
    expect(c.pA).toEqual(['0', (BN254_Q - 1n).toString()]);
    for (let i = 0; i < 2_000; i++) {
      const r = next256();
      if (i % 4 === 0) {
        const bad = BN254_Q + (r % 10_000n);
        expect(errorCode(() => toVerifierCalldata({ ...validProof(), pi_a: [bad.toString(), '2', '1'] }, ['1'], 1))).toBe('NOT_FIELD');
      } else if (i % 4 === 1) {
        const zeroPad = `0${String(1 + (next() % 99))}`;
        expect(errorCode(() => toVerifierCalldata({ ...validProof(), pi_c: [zeroPad, '2', '1'] }, ['1'], 1))).toBe('BAD_PROOF_SHAPE');
      } else if (i % 4 === 2) {
        const sigOut = SNARK_SCALAR_FIELD + (r % 10_000n);
        expect(errorCode(() => toVerifierCalldata(validProof(), [sigOut.toString()], 1))).toBe('NOT_FIELD');
      } else {
        const qVal = (r % BN254_Q).toString();
        const fVal = (r % SNARK_SCALAR_FIELD).toString();
        const out = toVerifierCalldata({ ...validProof(), pi_a: [qVal, '2', '1'] }, [fVal], 1);
        expect(out.pA[0]).toBe(qVal);
        expect(out.pubSignals).toEqual([fVal]);
      }
    }
  });
});
